//! Everything that touches the media goes through ffmpeg and ffprobe: decoding
//! the audio for the model, reading the duration, and cutting.

use anyhow::{Context, Result, bail};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use verbatim_edl::Range;

pub const SAMPLE_RATE: u32 = 16_000;

fn tool(name: &str) -> Result<Command> {
    which(name).with_context(|| {
        format!("{name} is not installed: `brew install ffmpeg` (or your system's package)")
    })?;
    Ok(Command::new(name))
}

pub fn which(name: &str) -> Option<std::path::PathBuf> {
    std::env::var_os("PATH").and_then(|p| {
        std::env::split_paths(&p)
            .map(|d| d.join(name))
            .find(|f| f.is_file())
    })
}

pub struct Probe {
    pub duration: f64,
    pub has_video: bool,
    pub has_audio: bool,
    /// ffprobe's own description of the file, for `verbatim info`.
    pub raw: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum VideoCodec {
    H264,
    H265,
}

/// How an exact cut is encoded.
#[derive(Debug, Clone)]
pub struct Encode {
    pub codec: VideoCodec,
    /// Constant quality: lower is better and bigger (H.264 18 ≈ visually lossless).
    pub crf: u8,
    /// x264/x265 speed preset: ultrafast … veryslow.
    pub preset: String,
    pub audio_bitrate: String,
    /// Drop the video, or the audio, from the result.
    pub no_video: bool,
    pub no_audio: bool,
}

pub fn probe(path: &Path) -> Result<Probe> {
    let out = tool("ffprobe")?
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration,size,bit_rate,format_name:stream=index,codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .context("running ffprobe")?;
    if !out.status.success() {
        bail!(
            "ffprobe cannot read {}: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let duration = v["format"]["duration"]
        .as_str()
        .and_then(|d| d.parse().ok())
        .context("the media has no duration")?;
    let kinds: Vec<&str> = v["streams"]
        .as_array()
        .map(|s| s.iter().filter_map(|s| s["codec_type"].as_str()).collect())
        .unwrap_or_default();
    Ok(Probe {
        raw: v.clone(),
        duration,
        has_video: kinds.contains(&"video"),
        has_audio: kinds.contains(&"audio"),
    })
}

/// The audio track as mono samples at 16 kHz.
pub fn decode(path: &Path) -> Result<Vec<f32>> {
    let out = tool("ffmpeg")?
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(path)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            &SAMPLE_RATE.to_string(),
            "-f",
            "f32le",
            "-",
        ])
        // Both pipes are read at once: a damaged file fills the errors' one before the sound ends.
        .output()
        .context("running ffmpeg")?;
    if !out.status.success() {
        bail!(
            "ffmpeg cannot decode {}: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(out
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect())
}

fn video_encoder_args(cmd: &mut Command, encode: &Encode) {
    let codec = match encode.codec {
        VideoCodec::H264 => "libx264",
        VideoCodec::H265 => "libx265",
    };
    let crf = encode.crf.to_string();
    cmd.args([
        "-c:v",
        codec,
        "-preset",
        &encode.preset,
        "-crf",
        &crf,
        "-pix_fmt",
        "yuv420p",
    ]);
    if encode.codec == VideoCodec::H265 {
        // Apple players need the hvc1 tag.
        cmd.args(["-tag:v", "hvc1"]);
    }
}

fn audio_only(out: &Path) -> bool {
    matches!(
        out.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("mp3" | "m4a" | "aac" | "wav" | "flac" | "ogg" | "opus")
    )
}

fn something_left(video: bool, audio: bool) -> Result<()> {
    if !video && !audio {
        bail!("nothing to write: the result would have neither video nor audio");
    }
    Ok(())
}

/// The streams a copy leaves out.
fn left_out(encode: &Encode) -> Vec<&'static str> {
    [(encode.no_video, "-vn"), (encode.no_audio, "-an")]
        .into_iter()
        .filter_map(|(off, flag)| off.then_some(flag))
        .collect()
}

/// Write `input` without the cut ranges to `out`.
///
/// Exact (default): every kept range is trimmed and the pieces concatenated,
/// re-encoding (H.264/AAC in MP4, or what the output's extension implies).
/// Fast: streams are copied, so each cut snaps to the keyframe before it.
pub fn render(
    input: &Path,
    out: &Path,
    keeps: &[Range],
    probe: &Probe,
    fast: bool,
    encode: &Encode,
    quiet: bool,
) -> Result<()> {
    if keeps.is_empty() {
        bail!("nothing would be left: every part of the media is cut");
    }
    if fast {
        something_left(
            probe.has_video && !encode.no_video,
            probe.has_audio && !encode.no_audio,
        )?;
        return render_fast(input, out, keeps, encode, quiet);
    }
    let video = probe.has_video && !audio_only(out) && !encode.no_video;
    let audio = probe.has_audio && !encode.no_audio;
    something_left(video, audio)?;
    let mut graph = String::new();
    let mut inputs = String::new();
    for (i, k) in keeps.iter().enumerate() {
        if video {
            graph.push_str(&format!(
                "[0:v]trim=start={:.3}:end={:.3},setpts=PTS-STARTPTS[v{i}];",
                k.start, k.end
            ));
            inputs.push_str(&format!("[v{i}]"));
        }
        if audio {
            graph.push_str(&format!(
                "[0:a]atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS[a{i}];",
                k.start, k.end
            ));
            inputs.push_str(&format!("[a{i}]"));
        }
    }
    graph.push_str(&format!(
        "{inputs}concat=n={}:v={}:a={}",
        keeps.len(),
        u8::from(video),
        u8::from(audio)
    ));
    if video {
        graph.push_str("[v]");
    }
    if audio {
        graph.push_str("[a]");
    }
    let mut cmd = tool("ffmpeg")?;
    cmd.args([
        "-y",
        "-nostdin",
        "-v",
        if quiet { "error" } else { "warning" },
        if quiet { "-nostats" } else { "-stats" },
        "-i",
    ])
    .arg(input);
    // Long graphs (hundreds of filler cuts) go through a file (`-/option file`, ffmpeg 7+), not the command line.
    let script = std::env::temp_dir().join(format!("verbatim-{}.filter", std::process::id()));
    if graph.len() > 32_000 {
        std::fs::File::create(&script)?.write_all(graph.as_bytes())?;
        cmd.arg("-/filter_complex").arg(&script);
    } else {
        cmd.arg("-filter_complex").arg(&graph);
    }
    if video {
        cmd.args(["-map", "[v]"]);
        video_encoder_args(&mut cmd, encode);
    }
    if audio {
        cmd.args(["-map", "[a]"]);
        if !audio_only(out) {
            cmd.args(["-c:a", "aac", "-b:a", &encode.audio_bitrate]);
        }
    }
    if !audio_only(out) {
        cmd.args(["-movflags", "+faststart"]);
    }
    let status = cmd.arg(out).status().context("running ffmpeg")?;
    let _ = std::fs::remove_file(&script);
    if !status.success() {
        bail!("ffmpeg failed to write {}", out.display());
    }
    Ok(())
}

/// A path as a concat list quotes it.
fn concat_quoted(path: &Path) -> Result<String> {
    let abs = std::fs::canonicalize(path)?;
    Ok(abs.to_string_lossy().replace('\'', "'\\''"))
}

fn render_fast(
    input: &Path,
    out: &Path,
    keeps: &[Range],
    encode: &Encode,
    quiet: bool,
) -> Result<()> {
    let list = std::env::temp_dir().join(format!("verbatim-{}.concat", std::process::id()));
    let quoted = concat_quoted(input)?;
    let mut body = String::from("ffconcat version 1.0\n");
    for k in keeps {
        body.push_str(&format!(
            "file '{quoted}'\ninpoint {:.3}\noutpoint {:.3}\n",
            k.start, k.end
        ));
    }
    std::fs::write(&list, body)?;
    let status = tool("ffmpeg")?
        .args([
            "-y",
            "-nostdin",
            "-v",
            if quiet { "error" } else { "warning" },
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ])
        .arg(&list)
        .args(["-c", "copy", "-avoid_negative_ts", "make_zero"])
        .args(left_out(encode))
        .arg(out)
        .status()
        .context("running ffmpeg")?;
    let _ = std::fs::remove_file(&list);
    if !status.success() {
        bail!("ffmpeg failed to write {}", out.display());
    }
    Ok(())
}

/// What has to be the same in two files for their streams to be copied one after the other.
pub fn stream_signature(path: &Path) -> Result<String> {
    let out = tool("ffprobe")?
        .args([
            "-v",
            "error",
            "-show_data_hash",
            "MD5",
            "-show_entries",
            "stream=codec_type,codec_name,profile,width,height,r_frame_rate,pix_fmt,time_base,sample_rate,channels,extradata_hash:stream_side_data=rotation",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .context("running ffprobe")?;
    if !out.status.success() {
        bail!(
            "ffprobe cannot read {}: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// One input of a concatenation, placed on the output's timeline, in seconds.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Chapter {
    pub title: String,
    pub start: f64,
    pub end: f64,
}

/// `chapters` as an ffmetadata file, in milliseconds.
pub fn chapters_metadata(chapters: &[Chapter]) -> String {
    let mut body = String::from(";FFMETADATA1\n");
    for c in chapters {
        let mut title = String::new();
        for ch in c.title.chars() {
            if matches!(ch, '=' | ';' | '#' | '\\' | '\n') {
                title.push('\\');
            }
            title.push(ch);
        }
        body.push_str(&format!(
            "[CHAPTER]\nTIMEBASE=1/1000\nSTART={}\nEND={}\ntitle={title}\n",
            (c.start * 1000.0).round() as u64,
            (c.end * 1000.0).round() as u64
        ));
    }
    body
}

/// Write `inputs` end to end to `out`, streams copied, with a chapter for each.
pub fn concat(
    inputs: &[PathBuf],
    probes: &[Probe],
    chapters: &[Chapter],
    out: &Path,
    encode: &Encode,
    quiet: bool,
) -> Result<()> {
    something_left(
        probes.iter().any(|p| p.has_video) && !encode.no_video,
        probes.iter().any(|p| p.has_audio) && !encode.no_audio,
    )?;
    let id = std::process::id();
    let list = std::env::temp_dir().join(format!("verbatim-{id}-join.concat"));
    let meta = std::env::temp_dir().join(format!("verbatim-{id}-join.ffmeta"));
    let mut body = String::from("ffconcat version 1.0\n");
    for input in inputs {
        body.push_str(&format!("file '{}'\n", concat_quoted(input)?));
    }
    std::fs::write(&list, body)?;
    std::fs::write(&meta, chapters_metadata(chapters))?;
    let status = tool("ffmpeg")?
        .args([
            "-y",
            "-nostdin",
            "-v",
            if quiet { "error" } else { "warning" },
            if quiet { "-nostats" } else { "-stats" },
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ])
        .arg(&list)
        .arg("-i")
        .arg(&meta)
        .args([
            "-map",
            "0",
            "-map_metadata",
            "1",
            "-map_chapters",
            "1",
            "-c",
            "copy",
        ])
        .args(left_out(encode))
        .args(faststart(out))
        .arg(out)
        .status()
        .context("running ffmpeg")?;
    let _ = std::fs::remove_file(&list);
    let _ = std::fs::remove_file(&meta);
    if !status.success() {
        bail!("ffmpeg failed to write {}", out.display());
    }
    Ok(())
}

/// MP4 and MOV open faster on the web with their index up front; other containers have no such option.
fn faststart(out: &Path) -> &'static [&'static str] {
    let ext = out
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if matches!(ext.as_deref(), Some("mp4" | "mov" | "m4v" | "m4a")) {
        &["-movflags", "+faststart"]
    } else {
        &[]
    }
}

/// The filter graph that brings every input to the first one's picture and sound, then joins them.
fn normalize_graph(probes: &[Probe], size: Option<(u64, u64, String)>, audio: bool) -> String {
    let mut graph = String::new();
    let mut inputs = String::new();
    for (i, p) in probes.iter().enumerate() {
        if let Some((w, h, fps)) = &size {
            graph.push_str(&format!(
                "[{i}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p[v{i}];"
            ));
            inputs.push_str(&format!("[v{i}]"));
        }
        if !audio {
            continue;
        }
        if p.has_audio {
            graph.push_str(&format!(
                "[{i}:a]aresample=48000,aformat=channel_layouts=stereo[a{i}];"
            ));
        } else {
            // Silence the length of a file that has no sound, so the others stay in step.
            graph.push_str(&format!(
                "anullsrc=r=48000:cl=stereo,atrim=duration={:.3}[a{i}];",
                p.duration
            ));
        }
        inputs.push_str(&format!("[a{i}]"));
    }
    let video = u8::from(size.is_some());
    graph.push_str(&format!(
        "{inputs}concat=n={}:v={video}:a={}{}{}",
        probes.len(),
        u8::from(audio),
        if size.is_some() { "[v]" } else { "" },
        if audio { "[a]" } else { "" },
    ));
    graph
}

fn first_video(probe: &Probe) -> Option<(u64, u64, String)> {
    let streams = probe.raw["streams"].as_array()?;
    let v = streams.iter().find(|s| s["codec_type"] == "video")?;
    Some((
        v["width"].as_u64()?,
        v["height"].as_u64()?,
        v["r_frame_rate"].as_str()?.to_string(),
    ))
}

/// A phone films upright by asking the player to turn a wide picture, as ffmpeg does when it re-encodes it.
fn turned_aside(path: &Path) -> Result<bool> {
    let out = tool("ffprobe")?
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream_side_data=rotation",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .context("running ffprobe")?;
    let angle = String::from_utf8_lossy(&out.stdout);
    Ok(matches!(
        angle.trim().trim_matches(','),
        "90" | "-90" | "270" | "-270"
    ))
}

/// Join files that are encoded differently: re-encoded to the first one's size and frame rate.
pub fn concat_reencode(
    inputs: &[PathBuf],
    probes: &[Probe],
    chapters: &[Chapter],
    out: &Path,
    encode: &Encode,
    quiet: bool,
) -> Result<()> {
    let videos = probes.iter().filter(|p| p.has_video).count();
    if videos != 0 && videos != probes.len() {
        bail!("some of these files have a picture and others do not: they cannot be joined");
    }
    let mut size = probes.first().and_then(first_video);
    if let (Some((w, h, _)), Some(first)) = (&mut size, inputs.first())
        && turned_aside(first)?
    {
        std::mem::swap(w, h);
    }
    let video = size.is_some() && !audio_only(out) && !encode.no_video;
    let audio = !encode.no_audio;
    something_left(video, audio)?;
    let graph = normalize_graph(probes, size.filter(|_| video), audio);
    let meta = std::env::temp_dir().join(format!("verbatim-{}-join.ffmeta", std::process::id()));
    std::fs::write(&meta, chapters_metadata(chapters))?;
    let mut cmd = tool("ffmpeg")?;
    cmd.args([
        "-y",
        "-nostdin",
        "-v",
        if quiet { "error" } else { "warning" },
        if quiet { "-nostats" } else { "-stats" },
    ]);
    for input in inputs {
        cmd.arg("-i").arg(input);
    }
    let meta_index = inputs.len().to_string();
    cmd.arg("-i")
        .arg(&meta)
        .args(["-filter_complex", &graph])
        .args(["-map_metadata", &meta_index, "-map_chapters", &meta_index]);
    if video {
        cmd.args(["-map", "[v]"]);
        video_encoder_args(&mut cmd, encode);
    }
    if audio {
        cmd.args(["-map", "[a]"]);
        if !audio_only(out) {
            cmd.args(["-c:a", "aac", "-b:a", &encode.audio_bitrate]);
        }
    }
    let status = cmd
        .args(faststart(out))
        .arg(out)
        .status()
        .context("running ffmpeg")?;
    let _ = std::fs::remove_file(&meta);
    if !status.success() {
        bail!("ffmpeg failed to write {}", out.display());
    }
    Ok(())
}

/// The chapters a file holds.
pub fn chapters(path: &Path) -> Result<Vec<Chapter>> {
    let out = tool("ffprobe")?
        .args(["-v", "error", "-show_chapters", "-of", "json"])
        .arg(path)
        .output()
        .context("running ffprobe")?;
    if !out.status.success() {
        bail!(
            "ffprobe cannot read {}: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let time = |c: &serde_json::Value, key: &str| -> f64 {
        c[key].as_str().and_then(|t| t.parse().ok()).unwrap_or(0.0)
    };
    Ok(v["chapters"]
        .as_array()
        .map(|list| {
            list.iter()
                .enumerate()
                .map(|(i, c)| Chapter {
                    title: c["tags"]["title"]
                        .as_str()
                        .map_or_else(|| format!("Chapter {}", i + 1), str::to_string),
                    start: time(c, "start_time"),
                    end: time(c, "end_time"),
                })
                .collect()
        })
        .unwrap_or_default())
}

/// One image of the video at `at` seconds, `width` pixels wide when given.
pub fn frame(input: &Path, at: f64, out: &Path, width: Option<u32>) -> Result<()> {
    let mut cmd = tool("ffmpeg")?;
    cmd.args([
        "-y",
        "-nostdin",
        "-v",
        "error",
        "-ss",
        &format!("{at:.3}"),
        "-i",
    ])
    .arg(input)
    .args(["-frames:v", "1", "-q:v", "2"]);
    if let Some(w) = width {
        cmd.args(["-vf", &format!("scale={w}:-2")]);
    }
    let status = cmd.arg(out).status().context("running ffmpeg")?;
    if !status.success() || !out.is_file() {
        bail!(
            "ffmpeg could not take a frame at {at:.3} s of {}",
            input.display()
        );
    }
    Ok(())
}

/// What the loudness filter measured, in LUFS and dBTP.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    pub integrated: f64,
    pub true_peak: f64,
    pub range: f64,
    pub threshold: f64,
    pub offset: f64,
}

/// The JSON block loudnorm prints last on stderr.
pub fn parse_loudness(stderr: &str) -> Option<Loudness> {
    let body = &stderr[stderr.rfind('{')?..=stderr.rfind('}')?];
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let field = |key: &str| v[key].as_str().and_then(|t| t.parse::<f64>().ok());
    let l = Loudness {
        integrated: field("input_i")?,
        true_peak: field("input_tp")?,
        range: field("input_lra")?,
        threshold: field("input_thresh")?,
        offset: field("target_offset")?,
    };
    l.integrated.is_finite().then_some(l)
}

const TRUE_PEAK: f64 = -1.0;
const LOUDNESS_RANGE: f64 = 11.0;

pub fn measure_loudness(input: &Path, target: f64) -> Result<Loudness> {
    let out = tool("ffmpeg")?
        .args(["-nostdin", "-hide_banner", "-nostats", "-i"])
        .arg(input)
        .args([
            "-vn",
            "-af",
            &format!("loudnorm=I={target}:TP={TRUE_PEAK}:LRA={LOUDNESS_RANGE}:print_format=json"),
            "-f",
            "null",
            "-",
        ])
        .output()
        .context("running ffmpeg")?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.status.success() {
        bail!(
            "ffmpeg cannot measure {}: {}",
            input.display(),
            stderr.trim()
        );
    }
    parse_loudness(&stderr).with_context(|| format!("{} has no sound to measure", input.display()))
}

/// Bring the sound to `target` LUFS in one linear gain; the picture is copied.
pub fn normalize_loudness(
    input: &Path,
    measured: &Loudness,
    target: f64,
    out: &Path,
    audio_bitrate: &str,
    quiet: bool,
) -> Result<()> {
    let filter = format!(
        "loudnorm=I={target}:TP={TRUE_PEAK}:LRA={LOUDNESS_RANGE}:measured_I={}:measured_TP={}:measured_LRA={}:measured_thresh={}:offset={}:linear=true",
        measured.integrated,
        measured.true_peak,
        measured.range,
        measured.threshold,
        measured.offset
    );
    let mut cmd = tool("ffmpeg")?;
    cmd.args([
        "-y",
        "-nostdin",
        "-v",
        if quiet { "error" } else { "warning" },
        if quiet { "-nostats" } else { "-stats" },
        "-i",
    ])
    .arg(input)
    .args(["-c:v", "copy", "-af", &filter, "-ar", "48000"]);
    if !audio_only(out) {
        cmd.args(["-c:a", "aac", "-b:a", audio_bitrate]);
    }
    let status = cmd
        .args(faststart(out))
        .arg(out)
        .status()
        .context("running ffmpeg")?;
    if !status.success() {
        bail!("ffmpeg failed to write {}", out.display());
    }
    Ok(())
}
