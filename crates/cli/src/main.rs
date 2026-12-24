//! verbatim: transcribe and edit video and audio on this machine.
//!
//! info        what a media file holds (JSON)
//! transcribe  speech to text with Parakeet or Canary, every export format
//! segments    the transcript as numbered, timed segments (to choose cuts from)
//! plan        the cuts as a cut list (JSON), without touching the media
//! cut         write the media without the cut parts
//! concat      join media end to end, with a chapter for each
//! chapters    the chapters a file holds, as YouTube timestamps or JSON
//! split       one file per chapter, or at given times
//! frame       still images: thumbnails
//! loudness    measure the sound, or bring it to a target level
//! completions the shell completion script
//! export      a transcript (the CLI's or the site's JSON) to another format
//!
//! The CLI reads no natural language: an agent (see `verbatim skill`) turns
//! what someone asks, in any language, into these options.

mod asr;
mod media;
mod mel;
mod outputs;

use anyhow::{Context, Result, bail};
use clap::{Args, CommandFactory, Parser, Subcommand};
use serde_json::json;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use verbatim_edl::{
    CutList, Edit, ExportDoc, Format, Piece, Range, Span, Transcript, format_clock, parse_range,
    parse_seconds, resolve,
};

const SKILL: &str = include_str!("../../../skills/verbatim/SKILL.md");

#[derive(Parser)]
#[command(name = "verbatim", version, about = "Transcribe and edit video and audio on your machine", long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Command,
    /// No progress or notes on stderr.
    #[arg(long, short, global = true)]
    quiet: bool,
}

#[derive(Subcommand)]
enum Command {
    /// What a media file holds: duration, streams, codecs, size (JSON).
    Info { media: PathBuf },
    /// Transcribe a video or audio file (Parakeet, or Canary with --lang fr|de|es).
    Transcribe {
        /// Files or folders. Several files need -o DIR.
        #[arg(required = true, num_args = 1..)]
        media: Vec<PathBuf>,
        /// txt, txt-timed, srt, vtt, md, json, csv; comma-separated or repeated. Default: from -o's extension, else txt.
        #[arg(long, short)]
        format: Vec<String>,
        /// A file, or a directory for several formats. Default, or `-`: stdout.
        #[arg(long, short)]
        output: Option<PathBuf>,
        /// Transcribe again even when a cached transcript exists.
        #[arg(long)]
        no_cache: bool,
        #[command(flatten)]
        speech: SpeechArgs,
    },
    /// The transcript as numbered, timed segments: the numbers --segments takes.
    Segments {
        media: PathBuf,
        /// Only segments containing this text (case aside). Repeatable: any of them.
        #[arg(long, short)]
        grep: Vec<String>,
        /// Only segments starting at or after this time.
        #[arg(long)]
        from: Option<String>,
        /// Only segments starting before this time.
        #[arg(long)]
        to: Option<String>,
        /// Words with their times instead of segments.
        #[arg(long)]
        words: bool,
        /// JSON lines: {"n", "start", "end", "text"}, and "confidence" (0 to 1) when the model gives it.
        #[arg(long)]
        json: bool,
        /// Use this transcript instead of the cached one or a new one.
        #[arg(long)]
        transcript: Option<PathBuf>,
        #[command(flatten)]
        speech: SpeechArgs,
    },
    /// Turn a transcript JSON (from `verbatim transcribe -f json` or the site) into another format.
    Export {
        transcript: PathBuf,
        /// By default what the output's extension says, else srt.
        #[arg(long, short)]
        format: Option<String>,
        #[arg(long, short)]
        output: Option<PathBuf>,
    },
    /// Work out the cuts and print them as a cut list (JSON), without writing any media.
    Plan {
        media: PathBuf,
        #[command(flatten)]
        edit: EditArgs,
        /// Write the cut list here instead of stdout.
        #[arg(long, short)]
        output: Option<PathBuf>,
    },
    /// Write the media without the cut parts. The source is never modified.
    #[command(visible_alias = "edit")]
    Cut {
        media: PathBuf,
        #[command(flatten)]
        edit: EditArgs,
        /// The edited media; its extension picks the container (.mp4, .mov, .mkv, .m4a, .mp3, .wav…).
        #[arg(long, short)]
        output: PathBuf,
        /// Copy the streams instead of re-encoding: much faster, each cut snaps to the keyframe before it.
        #[arg(long)]
        fast: bool,
        #[command(flatten)]
        encode: EncodeArgs,
        /// Also write the result's transcript as subtitles next to it (.srt).
        #[arg(long)]
        subtitles: bool,
        /// Show the cuts and stop.
        #[arg(long)]
        dry_run: bool,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Join files end to end into one, with a chapter for each.
    Concat {
        /// Files or folders, in order. A folder's files come in natural order (2 before 10).
        #[arg(required = true, num_args = 1..)]
        media: Vec<PathBuf>,
        /// The joined media. The sources are never modified.
        #[arg(long, short)]
        output: PathBuf,
        /// A chapter title for each file, in order. Default: the file names.
        #[arg(long, short)]
        title: Vec<String>,
        /// Also write the chapters here as `0:00 Title` lines, the form a YouTube description takes.
        #[arg(long, value_name = "FILE")]
        chapters: Option<PathBuf>,
        /// Encode the files alike instead of copying them, for files that differ in codec, size or frame rate.
        #[arg(long)]
        reencode: bool,
        #[command(flatten)]
        encode: EncodeArgs,
        /// Also write the whole transcript as subtitles next to the result (.srt).
        #[arg(long)]
        subtitles: bool,
        #[command(flatten)]
        speech: SpeechArgs,
        /// Show the chapters and stop.
        #[arg(long)]
        dry_run: bool,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// The chapters a file holds, as `0:00 Title` lines or JSON.
    Chapters {
        media: PathBuf,
        /// Fail when YouTube would not accept them as chapters.
        #[arg(long)]
        check: bool,
        /// Print them as JSON.
        #[arg(long)]
        json: bool,
    },
    /// One file per chapter, or at given times. The source is never modified.
    Split {
        media: PathBuf,
        /// Cut here: times, comma-separated or repeated (1:30,4:00).
        #[arg(long, value_name = "TIMES")]
        at: Vec<String>,
        /// Cut at the file's chapters, named after them.
        #[arg(long)]
        by_chapters: bool,
        /// The folder for the pieces.
        #[arg(long, short)]
        output: PathBuf,
        /// Copy the streams instead of re-encoding: much faster, each cut snaps to the keyframe before it.
        #[arg(long)]
        fast: bool,
        #[command(flatten)]
        encode: EncodeArgs,
        /// Show the pieces and stop.
        #[arg(long)]
        dry_run: bool,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Still images of a video: thumbnails.
    Frame {
        media: PathBuf,
        /// Times, comma-separated or repeated (1:30,4:00).
        #[arg(long, value_name = "TIMES")]
        at: Vec<String>,
        /// One image a few seconds into each chapter.
        #[arg(long)]
        by_chapters: bool,
        /// An image file for one frame (.jpg, .png), a folder for several.
        #[arg(long, short)]
        output: PathBuf,
        /// Width in pixels, the height following. Default: the video's.
        #[arg(long)]
        width: Option<u32>,
    },
    /// Measure the sound's loudness, or with -o bring it to a target; the picture is copied.
    Loudness {
        media: PathBuf,
        /// Target in LUFS. YouTube plays at -14.
        #[arg(long, default_value_t = -14.0, allow_hyphen_values = true)]
        target: f64,
        /// Write the corrected media here.
        #[arg(long, short)]
        output: Option<PathBuf>,
        #[arg(long, default_value = "192k")]
        audio_bitrate: String,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Print the completion script for a shell.
    Completions { shell: clap_complete::Shell },
    /// The speech models: status, download, path, remove.
    Model {
        #[arg(value_parser = ["status", "download", "path", "remove"], default_value = "status")]
        action: String,
        /// Which model download, path and remove act on.
        #[arg(long, value_enum, default_value = "parakeet")]
        engine: ModelChoice,
    },
    /// Check ffmpeg and the speech models.
    Doctor,
    /// Print the agent skill (SKILL.md) that matches this version.
    Skill,
}

/// What to cut. Every option is repeatable or combinable; the cuts add up.
#[derive(Args, Clone, Default)]
struct EditArgs {
    /// A range to delete: START-END in times (15:39-15:43, 939-943, 1:02:03.5-1:05:00, start-0:30, 12:00-end).
    #[arg(long, short, value_name = "RANGE")]
    delete: Vec<String>,
    /// A range to keep; everything outside the kept ranges is deleted.
    #[arg(long, short, value_name = "RANGE")]
    keep: Vec<String>,
    /// Delete the first DURATION (30, 0:30, 90s, 5min).
    #[arg(long, value_name = "DURATION")]
    delete_first: Option<String>,
    /// Delete the last DURATION (5:42 = the last five minutes forty-two).
    #[arg(long, value_name = "DURATION")]
    delete_last: Option<String>,
    /// Keep only the first DURATION.
    #[arg(long, value_name = "DURATION")]
    keep_first: Option<String>,
    /// Keep only the last DURATION.
    #[arg(long, value_name = "DURATION")]
    keep_last: Option<String>,
    /// Delete transcript segments by number, as `verbatim segments` shows them: 12,15-18.
    #[arg(long, value_name = "LIST")]
    segments: Vec<String>,
    /// Keep only these transcript segments.
    #[arg(long, value_name = "LIST")]
    keep_segments: Vec<String>,
    /// Delete every place these words are said (whole words, case and punctuation aside).
    #[arg(long, value_name = "TEXT")]
    phrase: Vec<String>,
    /// Delete hesitations: the built-in list (euh, um, uh, äh, ehm…) or --filler-words.
    #[arg(long)]
    fillers: bool,
    /// The hesitations of the spoken language, comma-separated (replaces the built-in list; implies --fillers).
    #[arg(long, value_name = "WORDS")]
    filler_words: Option<String>,
    /// Delete every pause of at least SECONDS.
    #[arg(long, value_name = "SECONDS")]
    silences: Option<f64>,
    /// Seconds of each pause kept on both sides.
    #[arg(long, default_value_t = 0.15, value_name = "SECONDS")]
    pad: f64,
    /// A cut list from `verbatim plan` or the site. Repeatable.
    #[arg(long, value_name = "FILE")]
    cuts: Vec<PathBuf>,
    /// Grow every cut by SECONDS on both sides (negative shrinks it).
    #[arg(
        long,
        default_value_t = 0.0,
        allow_hyphen_values = true,
        value_name = "SECONDS"
    )]
    expand: f64,
    /// Join cuts separated by less than SECONDS.
    #[arg(long, default_value_t = 0.0, value_name = "SECONDS")]
    merge_gap: f64,
    /// Drop cuts shorter than SECONDS.
    #[arg(long, default_value_t = 0.0, value_name = "SECONDS")]
    min_cut: f64,
    /// Use this transcript instead of the cached one or a new one.
    #[arg(long, value_name = "FILE")]
    transcript: Option<PathBuf>,
    #[command(flatten)]
    speech: SpeechArgs,
}

impl EditArgs {
    /// Every file the edit reads.
    fn sources<'a>(&'a self, media: &'a Path) -> Vec<&'a Path> {
        std::iter::once(media)
            .chain(self.transcript.as_deref())
            .chain(self.cuts.iter().map(PathBuf::as_path))
            .collect()
    }
}

/// How a missing transcript is made.
#[derive(Args, Clone, Default)]
struct SpeechArgs {
    /// The spoken language (en, fr, de, es…). Parakeet guesses it, and can take accented speech for
    /// English; a language Canary knows (en, fr, de, es) is transcribed by Canary, told the language.
    #[arg(long, short = 'l', env = "VERBATIM_LANG")]
    lang: Option<String>,
    /// auto: Parakeet (English, other languages, detection), or Canary when --lang is fr, de or es.
    #[arg(long, value_enum, default_value = "auto")]
    engine: asr::EngineChoice,
}

/// How an exact cut is encoded (ignored with --fast).
#[derive(Args, Clone)]
struct EncodeArgs {
    #[arg(long, value_enum, default_value = "h264")]
    codec: media::VideoCodec,
    /// Constant quality, 0–51: lower is better and bigger.
    #[arg(long, default_value_t = 18, value_parser = clap::value_parser!(u8).range(0..=51))]
    crf: u8,
    /// Encoder speed: ultrafast, superfast, veryfast, faster, fast, medium, slow, slower, veryslow.
    #[arg(long, default_value = "medium")]
    preset: String,
    #[arg(long, default_value = "192k")]
    audio_bitrate: String,
    /// Leave the video out of the result.
    #[arg(long)]
    no_video: bool,
    /// Leave the audio out of the result.
    #[arg(long)]
    no_audio: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum ModelChoice {
    Parakeet,
    Canary,
}

fn note(quiet: bool, msg: impl AsRef<str>) {
    if !quiet {
        eprintln!("{}", msg.as_ref());
    }
}

/// What to check by ear: the segments the model was not sure of, where it may have written words
/// nobody said. They stay in the text.
fn unsure_note(t: &Transcript) -> Option<String> {
    let unsure: Vec<&Piece> = t.segments.iter().filter(|s| s.unsure()).collect();
    let (count, rest) = (unsure.len(), unsure.len().saturating_sub(5));
    let first: Vec<String> = unsure
        .iter()
        .take(5)
        .map(|s| {
            format!(
                "\n  {}  {}",
                format_clock(s.start, false),
                s.text.trim().replace('\n', " ")
            )
        })
        .collect();
    (count > 0).then(|| {
        format!(
            "The model was not sure of {count} segment{}, to check by ear:{}{}",
            if count == 1 { "" } else { "s" },
            first.concat(),
            if rest > 0 {
                format!("\n  and {rest} more (verbatim segments marks them)")
            } else {
                String::new()
            }
        )
    })
}

fn read_transcript(path: &Path) -> Result<ExportDoc> {
    let text =
        std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    // The site's and `-f json`'s documents, or a bare transcript.
    if let Ok(doc) = serde_json::from_str::<ExportDoc>(&text) {
        return Ok(doc);
    }
    let not_one = || format!("{} is not a transcript", path.display());
    let transcript: Transcript = serde_json::from_str(&text).with_context(not_one)?;
    // Every field of a transcript may be missing, so any object would pass for an empty one.
    let object: serde_json::Value = serde_json::from_str(&text)?;
    if ["text", "segments", "words"]
        .iter()
        .all(|k| object.get(k).is_none())
    {
        bail!(not_one());
    }
    Ok(ExportDoc {
        name: path
            .file_stem()
            .map_or_else(String::new, |s| s.to_string_lossy().into_owned()),
        engine: String::new(),
        transcript,
        summary: None,
        chapters: vec![],
    })
}

/// The transcript of `media`: given, cached, or made now (then cached).
fn transcript_for(
    media: &Path,
    given: Option<&Path>,
    no_cache: bool,
    speech: &SpeechArgs,
    quiet: bool,
) -> Result<Transcript> {
    if let Some(p) = given {
        return Ok(read_transcript(p)?.transcript);
    }
    let engine = asr::Engine::resolve(speech.engine, speech.lang.as_deref())?;
    let cache = asr::cache_path(media, &engine)?;
    if !no_cache && let Ok(text) = std::fs::read_to_string(&cache) {
        return Ok(serde_json::from_str(&text)?);
    }
    note(
        quiet,
        format!(
            "Transcribing {} with {}…",
            media.display(),
            engine.spec().label
        ),
    );
    let mut t = asr::transcribe(media::decode(media)?, &engine, quiet)?;
    // The container's length, not the audio's: a video may run past its sound.
    if let Ok(p) = media::probe(media) {
        t.duration = Some(t.duration.unwrap_or(0.0).max(p.duration));
    }
    std::fs::create_dir_all(cache.parent().expect("cache has a parent"))?;
    std::fs::write(&cache, serde_json::to_string(&t)?)?;
    Ok(t)
}

fn doc_for(media: &Path, transcript: Transcript) -> ExportDoc {
    ExportDoc {
        name: media
            .file_name()
            .map_or_else(String::new, |s| s.to_string_lossy().into_owned()),
        // Canary reports the language it was told; Parakeet reports none.
        engine: if transcript.language.is_some() {
            asr::CANARY.label
        } else {
            asr::PARAKEET.label
        }
        .into(),
        transcript,
        summary: None,
        chapters: vec![],
    }
}

/// The formats asked for, else what the output's extension says, else `fallback`.
fn formats(given: &[String], output: Option<&Path>, fallback: Format) -> Result<Vec<Format>> {
    let mut out = Vec::new();
    for f in given.iter().flat_map(|f| f.split(',')) {
        out.push(Format::parse(f.trim()).with_context(|| {
            format!("unknown format {f}: txt, txt-timed, srt, vtt, md, json, csv")
        })?);
    }
    if out.is_empty() {
        out.push(
            output
                .and_then(|o| o.extension())
                .and_then(|e| Format::parse(&e.to_string_lossy()))
                .unwrap_or(fallback),
        );
    }
    Ok(out)
}

fn export_name(stem: &str, format: Format) -> String {
    if format == Format::TxtTimed {
        format!("{stem}.timed.txt")
    } else {
        format!("{stem}.{}", format.ext())
    }
}

/// The file each format goes to: `output` itself, or named after `stem` in it. None for stdout.
fn export_paths(
    formats: &[Format],
    output: Option<&Path>,
    stem: &str,
) -> Option<Vec<(Format, PathBuf)>> {
    let o = output.filter(|o| *o != Path::new("-"))?;
    if let [one] = formats
        && !o.is_dir()
    {
        return Some(vec![(*one, o.to_path_buf())]);
    }
    Some(
        formats
            .iter()
            .map(|f| (*f, o.join(export_name(stem, *f))))
            .collect(),
    )
}

/// Refuse exports that would replace a file the command reads.
fn check_exports(paths: Option<&Vec<(Format, PathBuf)>>, sources: &[&Path]) -> Result<()> {
    // One at a time: a format asked for twice is written twice, to the same file.
    for (_, path) in paths.into_iter().flatten() {
        outputs::check(&[path], sources)?;
    }
    Ok(())
}

fn write_exports(
    doc: &ExportDoc,
    formats: &[Format],
    paths: Option<&Vec<(Format, PathBuf)>>,
    quiet: bool,
) -> Result<()> {
    let Some(paths) = paths else {
        for f in formats {
            print!("{}", verbatim_edl::render(doc, *f));
        }
        return Ok(());
    };
    for (f, path) in paths {
        if paths.len() > 1
            && let Some(dir) = path.parent()
        {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, verbatim_edl::render(doc, *f))
            .with_context(|| format!("writing {}", path.display()))?;
        note(quiet, format!("Wrote {}", path.display()));
    }
    Ok(())
}

/// `0:00 Title` per chapter. Times round down: a chapter never opens after its first second.
fn chapter_lines(chapters: &[media::Chapter]) -> String {
    chapters
        .iter()
        .map(|c| format!("{} {}\n", format_clock(c.start.floor(), false), c.title))
        .collect()
}

const MEDIA_EXTENSIONS: [&str; 13] = [
    "mp4", "mov", "mkv", "webm", "m4v", "avi", "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
];

/// Names compared as people read them: `2` before `10`, case aside.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let (mut i, mut j) = (0, 0);
    let run = |s: &[char], from: usize| s[from..].iter().take_while(|c| c.is_ascii_digit()).count();
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let (la, lb) = (run(&a, i), run(&b, j));
            let digits = |s: &[char]| -> String {
                let t: String = s.iter().collect();
                t.trim_start_matches('0').to_string()
            };
            let (x, y) = (digits(&a[i..i + la]), digits(&b[j..j + lb]));
            let order = x.len().cmp(&y.len()).then_with(|| x.cmp(&y));
            if order.is_ne() {
                return order;
            }
            i += la;
            j += lb;
            continue;
        }
        let order = a[i].to_lowercase().cmp(b[j].to_lowercase());
        if order.is_ne() {
            return order;
        }
        i += 1;
        j += 1;
    }
    (a.len() - i).cmp(&(b.len() - j))
}

struct Input {
    path: PathBuf,
    /// The folder it was found in, when the command was given a folder.
    group: Option<String>,
}

impl Input {
    fn stem(&self) -> String {
        self.path
            .file_stem()
            .map_or_else(String::new, |s| s.to_string_lossy().into_owned())
    }

    /// Unique across folders: `Folder - file`.
    fn output_stem(&self) -> String {
        self.in_group(self.stem())
    }

    /// The same with the file's extension, for files that differ only by it.
    fn output_name(&self) -> String {
        self.in_group(
            self.path
                .file_name()
                .map_or_else(String::new, |s| s.to_string_lossy().into_owned()),
        )
    }

    fn in_group(&self, name: String) -> String {
        match &self.group {
            Some(g) => format!("{g} - {name}"),
            None => name,
        }
    }

    fn title(&self) -> String {
        match &self.group {
            Some(g) => format!("{g} — {}", self.stem()),
            None => self.stem(),
        }
    }
}

/// What to name each input's exports, so that no two write the same file: `talk.wav` beside
/// `talk.mp4` keep their extension, and a name still taken is numbered. Case aside, as on macOS.
fn output_stems(inputs: &[Input], formats: &[Format]) -> Vec<String> {
    let files = |stem: &str| -> Vec<String> {
        formats
            .iter()
            .map(|f| export_name(stem, *f).to_lowercase())
            .collect()
    };
    let plain: Vec<Vec<String>> = inputs.iter().map(|i| files(&i.output_stem())).collect();
    let mut taken: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(inputs.len());
    for (i, input) in inputs.iter().enumerate() {
        let shared = plain
            .iter()
            .enumerate()
            .any(|(j, names)| j != i && names.iter().any(|n| plain[i].contains(n)));
        let base = if shared {
            input.output_name()
        } else {
            input.output_stem()
        };
        let mut stem = base.clone();
        let mut n = 2;
        while files(&stem).iter().any(|f| taken.contains(f)) {
            stem = format!("{base} ({n})");
            n += 1;
        }
        taken.extend(files(&stem));
        out.push(stem);
    }
    out
}

/// Each folder replaced by the media inside it, in natural order. Files stay as given.
fn expand_inputs(given: &[PathBuf]) -> Result<Vec<Input>> {
    let mut out = Vec::new();
    for path in given {
        if !path.is_dir() {
            out.push(Input {
                path: path.clone(),
                group: None,
            });
            continue;
        }
        let group = std::fs::canonicalize(path)?
            .file_name()
            .map(|n| n.to_string_lossy().into_owned());
        let mut files: Vec<PathBuf> = std::fs::read_dir(path)
            .with_context(|| format!("reading {}", path.display()))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.is_file()
                    && !p
                        .file_name()
                        .is_some_and(|n| n.to_string_lossy().starts_with('.'))
                    && p.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                        MEDIA_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str())
                    })
            })
            .collect();
        files.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
        if files.is_empty() {
            bail!("{} holds no audio or video file", path.display());
        }
        out.extend(files.into_iter().map(|path| Input {
            path,
            group: group.clone(),
        }));
    }
    Ok(out)
}

fn encode_of(a: &EncodeArgs) -> media::Encode {
    media::Encode {
        codec: a.codec,
        crf: a.crf,
        preset: a.preset.clone(),
        audio_bitrate: a.audio_bitrate.clone(),
        no_video: a.no_video,
        no_audio: a.no_audio,
    }
}

/// What YouTube would refuse in these chapters. It wants the first at 0:00, at least three, each 10 s or longer.
fn youtube_problems(chapters: &[media::Chapter]) -> Vec<String> {
    let mut out = Vec::new();
    if chapters.len() < 3 {
        out.push(format!(
            "YouTube needs at least 3 chapters: there are {}",
            chapters.len()
        ));
    }
    if chapters.first().is_some_and(|c| c.start.floor() != 0.0) {
        out.push("YouTube needs the first chapter at 0:00".to_string());
    }
    for c in chapters {
        if c.end - c.start < 10.0 {
            out.push(format!(
                "YouTube needs chapters of 10 s or more: \"{}\" lasts {:.1} s",
                c.title,
                c.end - c.start
            ));
        }
    }
    out
}

/// One transcript for media played one after the other, each at its start time.
fn joined_transcript(parts: &[(Transcript, f64)], duration: f64) -> Transcript {
    let shifted = |pieces: &[Piece], by: f64| -> Vec<Piece> {
        pieces
            .iter()
            .map(|p| Piece {
                start: p.start + by,
                end: p.end + by,
                ..p.clone()
            })
            .collect()
    };
    Transcript {
        text: parts
            .iter()
            .map(|(t, _)| t.text.as_str())
            .collect::<Vec<_>>()
            .join(" "),
        language: parts.first().and_then(|(t, _)| t.language.clone()),
        duration: Some(duration),
        segments: parts
            .iter()
            .flat_map(|(t, by)| shifted(&t.segments, *by))
            .collect(),
        words: parts
            .iter()
            .flat_map(|(t, by)| shifted(&t.words, *by))
            .collect(),
        word_timings: parts
            .first()
            .map_or_else(|| "none".to_string(), |(t, _)| t.word_timings.clone()),
    }
}

/// `1:30,4:00` given once or repeated → sorted seconds.
fn parse_times(lists: &[String]) -> Result<Vec<f64>> {
    let mut out = Vec::new();
    for item in lists
        .iter()
        .flat_map(|l| l.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push(parse_seconds(item).map_err(anyhow::Error::msg)?);
    }
    out.sort_by(f64::total_cmp);
    out.dedup();
    Ok(out)
}

/// A title as a file name: nothing a file system or a shell would trip on.
fn file_safe(title: &str) -> String {
    let clean: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    clean.trim().trim_matches('.').trim().to_string()
}

/// `12,15-18` → the 1-based numbers it lists.
fn segment_numbers(lists: &[String]) -> Result<Vec<usize>> {
    let mut out = Vec::new();
    for item in lists
        .iter()
        .flat_map(|l| l.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bad = || format!("{item:?} is not a segment number or range: write 12, 15-18");
        match item.split_once('-') {
            Some((a, b)) => {
                let (a, b): (usize, usize) = (
                    a.trim().parse().with_context(bad)?,
                    b.trim().parse().with_context(bad)?,
                );
                if a == 0 || b < a {
                    bail!(bad());
                }
                out.extend(a..=b);
            }
            None => {
                let n: usize = item.parse().with_context(bad)?;
                if n == 0 {
                    bail!(bad());
                }
                out.push(n);
            }
        }
    }
    Ok(out)
}

fn segment_ranges(t: &Transcript, numbers: &[usize]) -> Result<Vec<Range>> {
    numbers
        .iter()
        .map(|&n| {
            t.segments
                .get(n - 1)
                .map(|s| Range::new(s.start, s.end))
                .with_context(|| {
                    format!(
                        "there is no segment {n}: the transcript has {}",
                        t.segments.len()
                    )
                })
        })
        .collect()
}

struct Planned {
    cuts: CutList,
    transcript: Option<Transcript>,
}

fn plan(media: &Path, a: &EditArgs, duration: f64, quiet: bool) -> Result<Planned> {
    let mut edits: Vec<Edit> = Vec::new();
    for r in &a.delete {
        edits.push(Edit::delete(parse_range(r).map_err(anyhow::Error::msg)?));
    }
    for r in &a.keep {
        edits.push(Edit::keep(parse_range(r).map_err(anyhow::Error::msg)?));
    }
    let secs = |s: &Option<String>| {
        s.as_deref()
            .map(parse_seconds)
            .transpose()
            .map_err(anyhow::Error::msg)
    };
    if let Some(s) = secs(&a.delete_first)? {
        edits.push(Edit::delete(Span::First { seconds: s }));
    }
    if let Some(s) = secs(&a.delete_last)? {
        edits.push(Edit::delete(Span::Last { seconds: s }));
    }
    if let Some(s) = secs(&a.keep_first)? {
        edits.push(Edit::keep(Span::First { seconds: s }));
    }
    if let Some(s) = secs(&a.keep_last)? {
        edits.push(Edit::keep(Span::Last { seconds: s }));
    }
    let delete_segments = segment_numbers(&a.segments)?;
    let keep_segments = segment_numbers(&a.keep_segments)?;
    let mut ranges: Vec<Range> = Vec::new();
    for p in &a.cuts {
        let text =
            std::fs::read_to_string(p).with_context(|| format!("reading {}", p.display()))?;
        let list: CutList = serde_json::from_str(&text)
            .with_context(|| format!("{} is not a cut list", p.display()))?;
        ranges.extend(list.delete);
    }
    let filler_words: Option<Vec<String>> = a.filler_words.as_deref().map(|w| {
        w.split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    });
    let needs_transcript = a.fillers
        || filler_words.is_some()
        || a.silences.is_some()
        || !a.phrase.is_empty()
        || !delete_segments.is_empty()
        || !keep_segments.is_empty();
    let mut transcript = None;
    if needs_transcript {
        let t = transcript_for(media, a.transcript.as_deref(), false, &a.speech, quiet)?;
        if let Some(list) = &filler_words {
            ranges.extend(verbatim_edl::fillers_in(&t.words, list));
        } else if a.fillers {
            ranges.extend(verbatim_edl::fillers(&t.words, t.language.as_deref()));
        }
        if let Some(gap) = a.silences {
            ranges.extend(verbatim_edl::silences(&t.words, duration, gap, a.pad));
        }
        for p in &a.phrase {
            let found = verbatim_edl::find_text(&t.words, p);
            if found.is_empty() {
                note(quiet, format!("\"{p}\" is not in the transcript"));
            }
            ranges.extend(found);
        }
        ranges.extend(segment_ranges(&t, &delete_segments)?);
        if !keep_segments.is_empty() {
            let kept = verbatim_edl::merge(segment_ranges(&t, &keep_segments)?);
            ranges.extend(verbatim_edl::complement(&kept, duration));
        }
        transcript = Some(t);
    }
    ranges.extend(resolve(&edits, duration));
    // Shape the cuts: grow or shrink them, join close ones, drop tiny ones.
    if a.expand != 0.0 {
        ranges = ranges
            .into_iter()
            .map(|r| Range::new(r.start - a.expand, r.end + a.expand))
            .filter(|r| r.end > r.start)
            .collect();
    }
    let mut cuts = CutList::new(duration, ranges);
    if a.merge_gap > 0.0 {
        let grown: Vec<Range> = cuts
            .delete
            .iter()
            .map(|r| Range::new(r.start, r.end + a.merge_gap))
            .collect();
        let joined = verbatim_edl::merge(grown)
            .into_iter()
            .map(|r| Range::new(r.start, (r.end - a.merge_gap).max(r.start)))
            .collect();
        cuts = CutList::new(duration, joined);
    }
    if a.min_cut > 0.0 {
        cuts = CutList::new(
            duration,
            cuts.delete
                .into_iter()
                .filter(|r| r.len() >= a.min_cut)
                .collect(),
        );
    }
    cuts.source = media.file_name().map(|n| n.to_string_lossy().into_owned());
    Ok(Planned { cuts, transcript })
}

fn describe(cuts: &CutList) -> String {
    if cuts.delete.is_empty() {
        return "Nothing to cut.".into();
    }
    let mut s = String::new();
    let shown = 40;
    for r in cuts.delete.iter().take(shown) {
        s.push_str(&format!(
            "  cut {} → {}  ({:.1} s)\n",
            format_clock(r.start, true),
            format_clock(r.end, true),
            r.len()
        ));
    }
    if cuts.delete.len() > shown {
        s.push_str(&format!("  … and {} more\n", cuts.delete.len() - shown));
    }
    s.push_str(&format!(
        "{} cut(s), {} removed: {} → {}",
        cuts.delete.len(),
        format_clock(verbatim_edl::total(&cuts.delete), true),
        format_clock(cuts.duration, false),
        format_clock(cuts.output_duration(), false)
    ));
    s
}

fn shell_quote(s: &str) -> String {
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "._/-:".contains(c))
    {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

fn print_pieces(pieces: &[(usize, &Piece)], json: bool) -> Result<()> {
    for (n, p) in pieces {
        if json {
            let mut line = json!({ "n": n, "start": p.start, "end": p.end, "text": p.text });
            if let Some(c) = p.confidence {
                line["confidence"] = json!(c);
            }
            println!("{}", serde_json::to_string(&line)?);
        } else {
            println!(
                "{n:>4}  {} – {}  {}{}",
                format_clock(p.start, true),
                format_clock(p.end, true),
                p.text.trim(),
                if p.unsure() { "  (unsure)" } else { "" }
            );
        }
    }
    Ok(())
}

fn main() {
    if let Err(e) = run(Cli::parse()) {
        eprintln!("verbatim: {e:#}");
        std::process::exit(1);
    }
}

fn run(cli: Cli) -> Result<()> {
    let quiet = cli.quiet;
    match cli.command {
        Command::Info { media } => {
            let p = media::probe(&media)?;
            println!(
                "{}",
                serde_json::to_string_pretty(
                    &json!({ "file": media.display().to_string(), "duration": p.duration, "clock": format_clock(p.duration, true), "video": p.has_video, "audio": p.has_audio, "ffprobe": p.raw })
                )?
            );
            Ok(())
        }
        Command::Transcribe {
            media,
            format,
            output,
            no_cache,
            speech,
        } => {
            let inputs = expand_inputs(&media)?;
            let formats = formats(&format, output.as_deref(), Format::Txt)?;
            let output = output.filter(|o| o != Path::new("-"));
            if inputs.len() > 1 {
                match &output {
                    None => bail!("{} files to transcribe: give -o DIR", inputs.len()),
                    Some(o) if o.is_file() => {
                        bail!("{} files to transcribe: -o must be a folder", inputs.len())
                    }
                    Some(o) => std::fs::create_dir_all(o)?,
                }
            }
            let paths: Vec<_> = output_stems(&inputs, &formats)
                .iter()
                .map(|stem| export_paths(&formats, output.as_deref(), stem))
                .collect();
            let sources: Vec<&Path> = inputs.iter().map(|i| i.path.as_path()).collect();
            for p in &paths {
                check_exports(p.as_ref(), &sources)?;
            }
            for (input, p) in inputs.iter().zip(&paths) {
                let t = transcript_for(&input.path, None, no_cache, &speech, quiet)?;
                if let Some(warning) = unsure_note(&t) {
                    note(quiet, format!("{}: {warning}", input.path.display()));
                }
                write_exports(&doc_for(&input.path, t), &formats, p.as_ref(), quiet)?;
            }
            Ok(())
        }
        Command::Segments {
            media,
            grep,
            from,
            to,
            words,
            json,
            transcript,
            speech,
        } => {
            let t = transcript_for(&media, transcript.as_deref(), false, &speech, quiet)?;
            let bound = |s: &Option<String>| {
                s.as_deref()
                    .map(parse_seconds)
                    .transpose()
                    .map_err(anyhow::Error::msg)
            };
            let (from, to) = (
                bound(&from)?.unwrap_or(0.0),
                bound(&to)?.unwrap_or(f64::INFINITY),
            );
            let pieces = if words { &t.words } else { &t.segments };
            let shown: Vec<(usize, &Piece)> = pieces
                .iter()
                .enumerate()
                .map(|(i, p)| (i + 1, p))
                .filter(|(_, p)| p.start >= from && p.start < to)
                .filter(|(_, p)| {
                    grep.is_empty()
                        || grep
                            .iter()
                            .any(|g| p.text.to_lowercase().contains(&g.to_lowercase()))
                })
                .collect();
            print_pieces(&shown, json)
        }
        Command::Export {
            transcript,
            format,
            output,
        } => {
            let doc = read_transcript(&transcript)?;
            let formats = formats(format.as_slice(), output.as_deref(), Format::Srt)?;
            let stem = transcript
                .file_stem()
                .map_or_else(|| "transcript".into(), |s| s.to_string_lossy().into_owned());
            let paths = export_paths(&formats, output.as_deref(), &stem);
            check_exports(paths.as_ref(), &[&transcript])?;
            write_exports(&doc, &formats, paths.as_ref(), quiet)
        }
        Command::Plan {
            media,
            edit,
            output,
        } => {
            let output = output.filter(|o| o != Path::new("-"));
            if let Some(o) = &output {
                outputs::check(&[o], &edit.sources(&media))?;
            }
            let probe = media::probe(&media)?;
            let p = plan(&media, &edit, probe.duration, quiet)?;
            note(quiet, describe(&p.cuts));
            let body = format!("{}\n", serde_json::to_string_pretty(&p.cuts)?);
            match output {
                Some(o) => {
                    std::fs::write(&o, body).with_context(|| format!("writing {}", o.display()))
                }
                None => {
                    print!("{body}");
                    Ok(())
                }
            }
        }
        Command::Cut {
            media,
            edit,
            output,
            fast,
            encode,
            subtitles,
            dry_run,
            json,
        } => {
            let srt = subtitles.then(|| output.with_extension("srt"));
            if !dry_run {
                let written: Vec<&Path> = [Some(&output), srt.as_ref()]
                    .into_iter()
                    .flatten()
                    .map(PathBuf::as_path)
                    .collect();
                outputs::check(&written, &edit.sources(&media))?;
            }
            let probe = media::probe(&media)?;
            let p = plan(&media, &edit, probe.duration, quiet)?;
            if !json || dry_run {
                note(quiet && !dry_run, describe(&p.cuts));
            }
            let command = format!(
                "verbatim cut {} {} -o {}",
                shell_quote(&media.display().to_string()),
                p.cuts
                    .cli_args()
                    .iter()
                    .map(|a| shell_quote(a))
                    .collect::<Vec<_>>()
                    .join(" "),
                shell_quote(&output.display().to_string())
            );
            let result = |written: bool| json!({ "cuts": p.cuts, "keeps": p.cuts.keeps(), "outputDuration": p.cuts.output_duration(), "output": written.then(|| output.display().to_string()), "command": command });
            if dry_run {
                if json {
                    println!("{}", serde_json::to_string_pretty(&result(false))?);
                }
                return Ok(());
            }
            if p.cuts.delete.is_empty() {
                bail!("nothing to cut");
            }
            media::render(
                &media,
                &output,
                &p.cuts.keeps(),
                &probe,
                fast,
                &encode_of(&encode),
                quiet,
            )?;
            if let Some(srt) = srt {
                let t = match p.transcript {
                    Some(ref t) => t.clone(),
                    None => transcript_for(
                        &media,
                        edit.transcript.as_deref(),
                        false,
                        &edit.speech,
                        quiet,
                    )?,
                };
                let doc = doc_for(&output, verbatim_edl::remap(&t, &p.cuts.delete));
                std::fs::write(&srt, verbatim_edl::render(&doc, Format::Srt))?;
                note(quiet, format!("Wrote {}", srt.display()));
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&result(true))?);
            } else {
                note(quiet, format!("Wrote {}", output.display()));
            }
            Ok(())
        }
        Command::Concat {
            media,
            output,
            title,
            chapters: chapters_file,
            reencode,
            encode,
            subtitles,
            speech,
            dry_run,
            json,
        } => {
            let inputs = expand_inputs(&media)?;
            if inputs.len() < 2 {
                bail!("nothing to join: {} file", inputs.len());
            }
            if !title.is_empty() && title.len() != inputs.len() {
                bail!(
                    "{} titles for {} files: give one --title per file, or none",
                    title.len(),
                    inputs.len()
                );
            }
            let srt = subtitles.then(|| output.with_extension("srt"));
            let files: Vec<PathBuf> = inputs.iter().map(|i| i.path.clone()).collect();
            let sources: Vec<&Path> = files.iter().map(PathBuf::as_path).collect();
            let written: Vec<&Path> = [Some(&output), chapters_file.as_ref(), srt.as_ref()]
                .into_iter()
                .flatten()
                .map(PathBuf::as_path)
                .collect();
            outputs::check(&written, &sources)?;
            let mut chapters = Vec::with_capacity(inputs.len());
            let mut probes = Vec::with_capacity(inputs.len());
            let mut at = 0.0;
            let reference = media::stream_signature(&inputs[0].path)?;
            for (i, input) in inputs.iter().enumerate() {
                let m = &input.path;
                if !reencode && media::stream_signature(m)? != reference {
                    bail!(
                        "{} is not encoded like {}: add --reencode to encode them alike",
                        m.display(),
                        inputs[0].path.display()
                    );
                }
                let probe = media::probe(m)?;
                let name = title.get(i).cloned().unwrap_or_else(|| input.title());
                chapters.push(media::Chapter {
                    title: name,
                    start: at,
                    end: at + probe.duration,
                });
                at += probe.duration;
                probes.push(probe);
            }
            let lines = chapter_lines(&chapters);
            let warnings = youtube_problems(&chapters);
            if !dry_run {
                if reencode {
                    media::concat_reencode(
                        &files,
                        &probes,
                        &chapters,
                        &output,
                        &encode_of(&encode),
                        quiet,
                    )?;
                } else {
                    media::concat(
                        &files,
                        &probes,
                        &chapters,
                        &output,
                        &encode_of(&encode),
                        quiet,
                    )?;
                }
                if let Some(file) = &chapters_file {
                    std::fs::write(file, &lines)?;
                    note(quiet, format!("Wrote {}", file.display()));
                }
                if let Some(srt) = &srt {
                    let mut parts = Vec::with_capacity(inputs.len());
                    for (input, chapter) in inputs.iter().zip(&chapters) {
                        let t = transcript_for(&input.path, None, false, &speech, quiet)?;
                        parts.push((t, chapter.start));
                    }
                    let doc = doc_for(&output, joined_transcript(&parts, at));
                    std::fs::write(srt, verbatim_edl::render(&doc, Format::Srt))?;
                    note(quiet, format!("Wrote {}", srt.display()));
                }
            }
            for w in &warnings {
                note(quiet, format!("note: {w}"));
            }
            if json {
                let result = json!({ "chapters": chapters, "duration": at, "warnings": warnings, "output": (!dry_run).then(|| output.display().to_string()) });
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else if dry_run {
                print!("{lines}");
            } else {
                note(quiet, format!("Wrote {}", output.display()));
            }
            Ok(())
        }
        Command::Chapters { media, check, json } => {
            let chapters = media::chapters(&media)?;
            let problems = youtube_problems(&chapters);
            if json {
                let result = json!({ "chapters": chapters, "problems": problems });
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                print!("{}", chapter_lines(&chapters));
            }
            if check && !problems.is_empty() {
                bail!("{}", problems.join("; "));
            }
            Ok(())
        }
        Command::Split {
            media: file,
            at,
            by_chapters,
            output,
            fast,
            encode,
            dry_run,
            json,
        } => {
            if by_chapters == !at.is_empty() {
                bail!("say where to cut: --at TIMES or --by-chapters");
            }
            let probe = media::probe(&file)?;
            let pieces: Vec<media::Chapter> = if by_chapters {
                let found = media::chapters(&file)?;
                if found.is_empty() {
                    bail!("{} has no chapters", file.display());
                }
                found
            } else {
                let times = parse_times(&at)?;
                if let Some(t) = times.iter().find(|t| **t <= 0.0 || **t >= probe.duration) {
                    bail!(
                        "{} is not inside the media ({:.3} s)",
                        format_clock(*t, true),
                        probe.duration
                    );
                }
                let mut edges = vec![0.0];
                edges.extend(times);
                edges.push(probe.duration);
                edges
                    .windows(2)
                    .enumerate()
                    .map(|(i, w)| media::Chapter {
                        title: format!("Part {}", i + 1),
                        start: w[0],
                        end: w[1],
                    })
                    .collect()
            };
            let ext = file
                .extension()
                .map_or_else(|| "mp4".into(), |e| e.to_string_lossy().into_owned());
            let width = pieces.len().to_string().len().max(2);
            let name = |i: usize, c: &media::Chapter| {
                output.join(format!("{:0width$} - {}.{ext}", i + 1, file_safe(&c.title)))
            };
            if !dry_run {
                let outs: Vec<PathBuf> =
                    pieces.iter().enumerate().map(|(i, c)| name(i, c)).collect();
                let written: Vec<&Path> = outs.iter().map(PathBuf::as_path).collect();
                outputs::check(&written, &[&file])?;
                std::fs::create_dir_all(&output)?;
                let enc = encode_of(&encode);
                for (c, out) in pieces.iter().zip(&outs) {
                    // A copy snaps back to the keyframe before the cut, and a chapter's own first
                    // keyframe sits just after its start (the decoder's delay): from exactly
                    // the start, the piece would open on the end of the previous chapter.
                    let start = if fast && by_chapters {
                        c.start + 0.1
                    } else {
                        c.start
                    };
                    media::render(
                        &file,
                        out,
                        &[Range::new(start, c.end)],
                        &probe,
                        fast,
                        &enc,
                        quiet,
                    )?;
                    note(quiet, format!("Wrote {}", out.display()));
                }
            }
            if json {
                let list: Vec<_> = pieces
                    .iter()
                    .enumerate()
                    .map(|(i, c)| json!({ "title": c.title, "start": c.start, "end": c.end, "output": name(i, c).display().to_string() }))
                    .collect();
                println!("{}", serde_json::to_string_pretty(&list)?);
            } else if dry_run {
                for (i, c) in pieces.iter().enumerate() {
                    println!("{} {}", format_clock(c.start, true), name(i, c).display());
                }
            }
            Ok(())
        }
        Command::Frame {
            media: file,
            at,
            by_chapters,
            output,
            width,
        } => {
            if by_chapters == !at.is_empty() {
                bail!("say which frames: --at TIMES or --by-chapters");
            }
            let probe = media::probe(&file)?;
            if !probe.has_video {
                bail!("{} has no picture", file.display());
            }
            // A few seconds in: a chapter's very first frame is often a fade or a blur.
            let shots: Vec<(f64, String)> = if by_chapters {
                let found = media::chapters(&file)?;
                if found.is_empty() {
                    bail!("{} has no chapters", file.display());
                }
                let width = found.len().to_string().len().max(2);
                found
                    .iter()
                    .enumerate()
                    .map(|(i, c)| {
                        let inside = c.start + 3.0_f64.min((c.end - c.start) / 2.0);
                        (
                            inside,
                            format!("{:0width$} - {}.jpg", i + 1, file_safe(&c.title)),
                        )
                    })
                    .collect()
            } else {
                parse_times(&at)?
                    .into_iter()
                    .map(|t| {
                        (
                            t,
                            format!("{}.jpg", format_clock(t, true).replace(':', "-")),
                        )
                    })
                    .collect()
            };
            if let Some((t, _)) = shots.iter().find(|(t, _)| *t >= probe.duration) {
                bail!(
                    "{} is past the end of the media ({:.3} s)",
                    format_clock(*t, true),
                    probe.duration
                );
            }
            let single = shots.len() == 1 && output.extension().is_some() && !output.is_dir();
            let outs: Vec<PathBuf> = shots
                .iter()
                .map(|(_, name)| {
                    if single {
                        output.clone()
                    } else {
                        output.join(name)
                    }
                })
                .collect();
            for out in &outs {
                outputs::check(&[out], &[&file])?;
            }
            if !single {
                std::fs::create_dir_all(&output)?;
            }
            for ((t, _), out) in shots.iter().zip(&outs) {
                media::frame(&file, *t, out, width)?;
                note(quiet, format!("Wrote {}", out.display()));
            }
            Ok(())
        }
        Command::Loudness {
            media: file,
            target,
            output,
            audio_bitrate,
            json,
        } => {
            if let Some(out) = &output {
                outputs::check(&[out], &[&file])?;
            }
            let measured = media::measure_loudness(&file, target)?;
            if let Some(out) = &output {
                media::normalize_loudness(&file, &measured, target, out, &audio_bitrate, quiet)?;
                note(quiet, format!("Wrote {}", out.display()));
            }
            if json {
                let result = json!({ "measured": measured, "target": target, "output": output.as_ref().map(|o| o.display().to_string()) });
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                println!(
                    "{:.1} LUFS, peak {:.1} dBTP, range {:.1} LU (target {target:.1} LUFS: {:+.1} dB)",
                    measured.integrated,
                    measured.true_peak,
                    measured.range,
                    target - measured.integrated
                );
            }
            Ok(())
        }
        Command::Completions { shell } => {
            clap_complete::generate(
                shell,
                &mut Cli::command(),
                "verbatim",
                &mut std::io::stdout(),
            );
            Ok(())
        }
        Command::Model { action, engine } => {
            let spec = match engine {
                ModelChoice::Parakeet => &asr::PARAKEET,
                ModelChoice::Canary => &asr::CANARY,
            };
            match action.as_str() {
                "download" => println!("{}", spec.ensure(quiet)?.display()),
                "path" => println!("{}", spec.dir().display()),
                "remove" => {
                    spec.remove()?;
                    note(quiet, "Removed.");
                }
                _ => {
                    for m in [&asr::PARAKEET, &asr::CANARY] {
                        println!(
                            "{:<22} {:<15} {:>4} MB  {}",
                            m.label,
                            if m.present() {
                                "ready"
                            } else {
                                "not downloaded"
                            },
                            m.size() / 1_000_000,
                            m.dir().display()
                        );
                    }
                }
            }
            Ok(())
        }
        Command::Doctor => {
            let ok = |b: bool| if b { "ok" } else { "missing" };
            println!("ffmpeg   {}", ok(media::which("ffmpeg").is_some()));
            println!("ffprobe  {}", ok(media::which("ffprobe").is_some()));
            for (name, m, hint) in [
                ("parakeet", &asr::PARAKEET, "verbatim model download"),
                (
                    "canary",
                    &asr::CANARY,
                    "verbatim model download --engine canary (for --lang en/fr/de/es)",
                ),
            ] {
                println!(
                    "{name:<8} {} ({})",
                    if m.present() {
                        "ready".to_string()
                    } else {
                        format!("not downloaded: `{hint}`")
                    },
                    m.dir().display()
                );
            }
            Ok(())
        }
        Command::Skill => {
            print!("{SKILL}");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_lists() {
        assert_eq!(
            segment_numbers(&["12,15-17".into(), " 3 ".into()]).unwrap(),
            vec![12, 15, 16, 17, 3]
        );
        assert!(segment_numbers(&["0".into()]).is_err());
        assert!(segment_numbers(&["5-2".into()]).is_err());
        assert!(segment_numbers(&["douze".into()]).is_err());
    }

    #[test]
    fn names_sort_as_people_read_them() {
        use std::cmp::Ordering::*;
        assert_eq!(natural_cmp("clip 2", "clip 10"), Less);
        assert_eq!(natural_cmp("Clip 02", "clip 2"), Equal);
        assert_eq!(natural_cmp("a", "ab"), Less);
    }

    #[test]
    fn exports_of_several_files_never_share_a_name() {
        let input = |path: &str, group: Option<&str>| Input {
            path: path.into(),
            group: group.map(Into::into),
        };
        // Alone, a file keeps the short name.
        assert_eq!(
            output_stems(
                &[
                    input("d/a.mp4", Some("d")),
                    input("d/talk.mp4", Some("d")),
                    input("d/Talk.wav", Some("d"))
                ],
                &[Format::Srt]
            ),
            ["d - a", "d - talk.mp4", "d - Talk.wav"]
        );
        // The same name in two places, or in two folders of the same name.
        assert_eq!(
            output_stems(
                &[input("a/talk.mp4", None), input("b/talk.mp4", None)],
                &[Format::Srt]
            ),
            ["talk.mp4", "talk.mp4 (2)"]
        );
        // `talk.timed.txt` twice: a file's name, another's timed text.
        let both = [Format::Txt, Format::TxtTimed];
        let names: Vec<String> = output_stems(
            &[input("talk.mp4", None), input("talk.timed.mp4", None)],
            &both,
        )
        .iter()
        .flat_map(|s| both.map(|f| export_name(s, f)))
        .collect();
        assert_eq!(names.iter().collect::<HashSet<_>>().len(), 4, "{names:?}");
    }

    #[test]
    fn youtube_rules() {
        let chapter = |start: f64, end: f64| media::Chapter {
            title: "x".into(),
            start,
            end,
        };
        assert!(
            youtube_problems(&[chapter(0.0, 20.0), chapter(20.0, 40.0), chapter(40.0, 60.0)])
                .is_empty()
        );
        assert_eq!(
            youtube_problems(&[chapter(0.0, 20.0), chapter(20.0, 40.0)]).len(),
            1
        );
        assert_eq!(
            youtube_problems(&[chapter(5.0, 20.0), chapter(20.0, 40.0), chapter(40.0, 45.0)]).len(),
            2
        );
    }

    #[test]
    fn segments_the_model_was_unsure_of_are_named() {
        let segment = |text: &str, start: f64, confidence: Option<f64>| Piece {
            text: text.into(),
            start,
            end: start + 1.0,
            confidence,
        };
        let mut t = Transcript {
            text: String::new(),
            language: None,
            duration: None,
            segments: vec![
                segment("Hello.", 1.0, Some(0.9)),
                segment("Bye.", 3.0, None),
            ],
            words: vec![],
            word_timings: "estimated".into(),
        };
        assert_eq!(unsure_note(&t), None);
        t.segments
            .push(segment("Welcome to the channel.", 65.0, Some(0.3)));
        let said = unsure_note(&t).unwrap();
        assert!(said.contains("1 segment, to check"), "{said}");
        assert!(said.contains("1:05  Welcome to the channel."), "{said}");
        t.segments
            .extend((0..7).map(|i| segment("Mm.", 70.0 + f64::from(i), Some(0.1))));
        assert!(unsure_note(&t).unwrap().contains("8 segments, to check"));
        assert!(unsure_note(&t).unwrap().contains("and 3 more"));
    }

    #[test]
    fn joined_transcripts_are_shifted() {
        let t = |text: &str| Transcript {
            text: text.into(),
            language: Some("fr".into()),
            duration: Some(5.0),
            segments: vec![Piece {
                text: text.into(),
                start: 1.0,
                end: 2.0,
                ..Piece::default()
            }],
            words: vec![],
            word_timings: "estimated".into(),
        };
        let joined = joined_transcript(&[(t("un"), 0.0), (t("deux"), 10.0)], 15.0);
        assert_eq!(joined.segments[1].start, 11.0);
        assert_eq!(joined.text, "un deux");
    }

    #[test]
    fn chapter_titles_become_safe_file_names() {
        assert_eq!(file_safe("Upper A — Ex: 1/2?"), "Upper A — Ex- 1-2-");
    }

    #[test]
    fn times_are_sorted_and_deduplicated() {
        assert_eq!(
            parse_times(&["1:30,10".into(), "90".into()]).unwrap(),
            vec![10.0, 90.0]
        );
        assert!(parse_times(&["nope".into()]).is_err());
    }

    #[test]
    fn quoting() {
        assert_eq!(shell_quote("15:39-15:43"), "15:39-15:43");
        assert_eq!(shell_quote("my talk.mp4"), "'my talk.mp4'");
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
    }
}
