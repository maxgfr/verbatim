//! The real binary on the e2e fixture (a 14 s French clip, its transcript in
//! e2e/fixtures/talk.json): every cut option, the read commands and the
//! errors, with ffmpeg and without any speech model.

use std::path::PathBuf;
use std::process::{Command, Output};

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_verbatim"))
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../e2e/fixtures")
        .join(name)
}

fn has_ffmpeg() -> bool {
    Command::new("ffprobe")
        .arg("-version")
        .output()
        .is_ok_and(|o| o.status.success())
}

fn duration(path: &std::path::Path) -> f64 {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .unwrap();
    String::from_utf8(out.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

/// `verbatim plan talk.mp4 <args> --transcript talk.json` → the ranges to delete.
fn plan(args: &[&str]) -> Vec<[f64; 2]> {
    let out = bin()
        .args(["plan", "-q"])
        .arg(fixture("talk.mp4"))
        .arg("--transcript")
        .arg(fixture("talk.json"))
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    serde_json::from_value(v["delete"].clone()).unwrap()
}

fn err(out: Output) -> String {
    assert_eq!(
        out.status.code(),
        Some(1),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    String::from_utf8(out.stderr).unwrap()
}

#[test]
fn version_skill_and_no_natural_language() {
    let v = bin().arg("--version").output().unwrap();
    assert_eq!(
        String::from_utf8(v.stdout).unwrap().trim(),
        format!("verbatim {}", env!("CARGO_PKG_VERSION"))
    );
    assert!(
        String::from_utf8(bin().arg("skill").output().unwrap().stdout)
            .unwrap()
            .starts_with("---\nname: verbatim\n")
    );
    // Sentences are the agent's job: the CLI takes options only.
    let out = bin()
        .args([
            "cut",
            "x.mp4",
            "supprime les 3 dernières secondes",
            "-o",
            "y.mp4",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn time_options() {
    if !has_ffmpeg() {
        return;
    }
    assert_eq!(
        plan(&["--delete", "0:04-0:06", "--delete-last", "3"]),
        vec![[4.0, 6.0], [11.0, 14.0]]
    );
    assert_eq!(
        plan(&["--delete", "start-0:02", "--delete", "12-end"]),
        vec![[0.0, 2.0], [12.0, 14.0]]
    );
    assert_eq!(
        plan(&["--delete-first", "1s", "--keep-last", "0:10"]),
        vec![[0.0, 4.0]]
    );
    assert_eq!(
        plan(&["--keep", "0:02-0:05", "--keep", "10-12"]),
        vec![[0.0, 2.0], [5.0, 10.0], [12.0, 14.0]]
    );
    // Shaping: grow, join close cuts, drop small ones.
    assert_eq!(
        plan(&["--delete", "4-5", "--expand", "0.5"]),
        vec![[3.5, 5.5]]
    );
    assert_eq!(
        plan(&["--delete", "4-5", "--expand=-0.25"]),
        vec![[4.25, 4.75]]
    );
    assert_eq!(
        plan(&["--delete", "1-2", "--delete", "2.5-3", "--merge-gap", "1"]),
        vec![[1.0, 3.0]]
    );
    assert_eq!(
        plan(&["--delete", "1-1.2", "--delete", "5-7", "--min-cut", "0.5"]),
        vec![[5.0, 7.0]]
    );
}

#[test]
fn transcript_options() {
    if !has_ffmpeg() {
        return;
    }
    let segments: Vec<serde_json::Value> = String::from_utf8(
        bin()
            .args(["segments", "-q", "--json"])
            .arg(fixture("talk.mp4"))
            .arg("--transcript")
            .arg(fixture("talk.json"))
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .lines()
    .map(|l| serde_json::from_str(l).unwrap())
    .collect();
    assert_eq!(segments.len(), 6);
    assert_eq!(segments[1]["n"], 2);
    assert_eq!(segments[1]["text"], "Euh.");
    let ms = |v: &serde_json::Value| (v.as_f64().unwrap() * 1000.0).round() / 1000.0;
    let seg = |n: usize| [ms(&segments[n - 1]["start"]), ms(&segments[n - 1]["end"])];
    assert_eq!(
        plan(&["--segments", "2,6"]),
        vec![seg(2), [seg(6)[0], 14.0_f64.min(seg(6)[1])]]
    );
    assert_eq!(plan(&["--keep-segments", "1-3"])[0][0], seg(3)[1]);
    // Hesitations in any language: the built-in list, or the speaker's own.
    let fillers = plan(&["--fillers"]);
    assert_eq!(fillers.len(), 1);
    assert_eq!(plan(&["--filler-words", "bonjour,merci"]).len(), 2);
    assert_eq!(plan(&["--phrase", "le premier point"]).len(), 1);
    assert!(!plan(&["--silences", "0.3"]).is_empty());
    // Filtered listing.
    let grep = String::from_utf8(
        bin()
            .args(["segments", "-q", "--grep", "POINT"])
            .arg(fixture("talk.mp4"))
            .arg("--transcript")
            .arg(fixture("talk.json"))
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    assert_eq!(grep.lines().count(), 2, "{grep}");
}

#[test]
fn info_and_rendering() {
    if !has_ffmpeg() {
        return;
    }
    let info: serde_json::Value = serde_json::from_slice(
        &bin()
            .arg("info")
            .arg(fixture("talk.mp4"))
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    assert_eq!(info["video"], true);
    assert_eq!(info["audio"], true);
    assert!((info["duration"].as_f64().unwrap() - 14.0).abs() < 0.1);

    let dir = tempfile::tempdir().unwrap();
    let exact = dir.path().join("exact.mp4");
    let out = bin()
        .args([
            "cut",
            "-q",
            "--json",
            "--delete",
            "0:02-0:05",
            "--delete-last",
            "4",
            "--crf",
            "28",
            "--preset",
            "veryfast",
        ])
        .arg(fixture("talk.mp4"))
        .arg("-o")
        .arg(&exact)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let result: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert!((result["outputDuration"].as_f64().unwrap() - 7.0).abs() < 0.01);
    assert_eq!(
        result["command"],
        format!(
            "verbatim cut {} --delete 0:02-0:05 --delete 0:10-0:14 -o {}",
            fixture("talk.mp4").display(),
            exact.display()
        )
    );
    assert!(
        (duration(&exact) - 7.0).abs() < 0.15,
        "{}",
        duration(&exact)
    );

    let h265 = dir.path().join("h265.mp4");
    assert!(
        bin()
            .args([
                "cut",
                "-q",
                "--codec",
                "h265",
                "--delete",
                "0:02-0:05",
                "--preset",
                "ultrafast"
            ])
            .arg(fixture("talk.mp4"))
            .arg("-o")
            .arg(&h265)
            .status()
            .unwrap()
            .success()
    );
    let codec = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
        ])
        .arg(&h265)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8(codec.stdout).unwrap().trim(), "hevc");

    let silent = dir.path().join("silent.mp4");
    assert!(
        bin()
            .args([
                "cut",
                "-q",
                "--no-audio",
                "--delete",
                "0:02-0:05",
                "--preset",
                "ultrafast"
            ])
            .arg(fixture("talk.mp4"))
            .arg("-o")
            .arg(&silent)
            .status()
            .unwrap()
            .success()
    );
    let streams = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type",
            "-of",
            "csv=p=0",
        ])
        .arg(&silent)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8(streams.stdout).unwrap().trim(), "video");

    let fast = dir.path().join("fast.mp4");
    assert!(
        bin()
            .args(["cut", "-q", "--fast", "--delete", "0:02-0:05"])
            .arg(fixture("talk.mp4"))
            .arg("-o")
            .arg(&fast)
            .status()
            .unwrap()
            .success()
    );
    assert!(duration(&fast) < 13.5);

    let audio = dir.path().join("a.m4a");
    assert!(
        bin()
            .args(["cut", "-q", "--keep", "0:00-0:04"])
            .arg(fixture("talk.mp4"))
            .arg("-o")
            .arg(&audio)
            .status()
            .unwrap()
            .success()
    );
    assert!((duration(&audio) - 4.0).abs() < 0.15);
}

#[test]
fn clear_errors() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let o = dir.path().join("x.mp4");
    let cut = |args: &[&str]| {
        bin()
            .arg("cut")
            .arg(fixture("talk.mp4"))
            .args(args)
            .arg("-o")
            .arg(&o)
            .output()
            .unwrap()
    };
    assert!(err(cut(&["--delete", "soon"])).contains("is not a range"));
    assert!(err(cut(&["--delete", "0:05-0:02"])).contains("ends before it starts"));
    assert!(err(cut(&["--delete-last", "five"])).contains("is not a duration"));
    assert!(
        err(cut(&[
            "--segments",
            "99",
            "--transcript",
            fixture("talk.json").to_str().unwrap()
        ]))
        .contains("there is no segment 99")
    );
    assert!(
        err(cut(&[
            "--segments",
            "2-a",
            "--transcript",
            fixture("talk.json").to_str().unwrap()
        ]))
        .contains("not a segment number")
    );
    assert!(
        err(bin()
            .arg("cut")
            .arg(fixture("talk.mp4"))
            .args(["--delete", "0:01-0:02", "-o"])
            .arg(fixture("talk.mp4"))
            .output()
            .unwrap())
        .contains("overwrite the source")
    );
    assert!(err(cut(&["--delete", "start-end"])).contains("nothing would be left"));
    assert!(!o.exists());
    // The engine is checked before any download.
    let canary = |extra: &[&str]| {
        bin()
            .args(["transcribe", "-q", "--engine", "canary"])
            .args(extra)
            .arg(fixture("talk.mp4"))
            .output()
            .unwrap()
    };
    assert!(err(canary(&[])).contains("Canary needs the spoken language"));
    assert!(err(canary(&["--lang", "it"])).contains("not \"it\""));
    let status =
        String::from_utf8(bin().args(["model", "status"]).output().unwrap().stdout).unwrap();
    assert!(
        status.contains("Parakeet TDT 0.6B v3") && status.contains("Canary 180M Flash"),
        "{status}"
    );
}

#[test]
fn concat_joins_files_with_a_chapter_for_each() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let source = fixture("talk.mp4");
    let out = dir.path().join("joined.mp4");
    let list = dir.path().join("chapters.txt");
    let run = bin()
        .args(["concat", "-q"])
        .arg(&source)
        .arg(&source)
        .arg("-o")
        .arg(&out)
        .args(["--title", "Un = premier", "--title", "Deux"])
        .arg("--chapters")
        .arg(&list)
        .output()
        .unwrap();
    assert!(run.status.success(), "{run:?}");
    assert!((duration(&out) - 2.0 * duration(&source)).abs() < 0.2);
    let lines = std::fs::read_to_string(&list).unwrap();
    assert!(lines.starts_with("0:00 Un = premier\n"), "{lines}");
    assert_eq!(lines.lines().count(), 2);
    let probe = Command::new("ffprobe")
        .args(["-v", "error", "-show_chapters", "-of", "json"])
        .arg(&out)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&probe.stdout);
    assert!(text.contains("Un = premier"), "{text}");
    assert!(text.contains("Deux"), "{text}");
}

#[test]
fn concat_needs_one_title_per_file() {
    let source = fixture("talk.mp4");
    let run = bin()
        .arg("concat")
        .arg(&source)
        .arg(&source)
        .args(["-o", "out.mp4", "--title", "Seul"])
        .output()
        .unwrap();
    assert!(!run.status.success());
}

#[test]
fn a_dash_output_is_stdout() {
    let dir = tempfile::tempdir().unwrap();
    let run = bin()
        .current_dir(dir.path())
        .arg("export")
        .arg(fixture("talk.json"))
        .args(["-f", "txt", "-o", "-"])
        .output()
        .unwrap();
    assert!(run.status.success(), "{run:?}");
    assert!(!run.stdout.is_empty());
    assert!(!dir.path().join("-").exists());
}

fn verbatim(args: &[&str]) -> Output {
    bin().args(args).output().unwrap()
}

fn text(path: &std::path::Path) -> String {
    path.to_str().unwrap().to_string()
}

/// A fixture copy joined to itself: two chapters of 14 s and a third, for the commands that read chapters.
fn chaptered(dir: &std::path::Path) -> PathBuf {
    let source = text(&fixture("talk.mp4"));
    let out = dir.join("chaptered.mp4");
    let run = verbatim(&[
        "concat",
        "-q",
        &source,
        &source,
        &source,
        "-o",
        &text(&out),
        "-t",
        "Un / a",
        "-t",
        "Deux",
        "-t",
        "Trois",
    ]);
    assert!(run.status.success(), "{run:?}");
    out
}

#[test]
fn concat_takes_folders_in_natural_order() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let group = dir.path().join("Jour A");
    std::fs::create_dir(&group).unwrap();
    for name in ["clip 10.mp4", "clip 2.mp4", ".clip 1.mp4", "notes.txt"] {
        std::fs::copy(fixture("talk.mp4"), group.join(name)).unwrap();
    }
    let out = dir.path().join("o.mp4");
    let run = verbatim(&[
        "concat",
        &text(&group),
        "-o",
        &text(&out),
        "--dry-run",
        "--json",
    ]);
    assert!(run.status.success(), "{run:?}");
    let v: serde_json::Value = serde_json::from_slice(&run.stdout).unwrap();
    let titles: Vec<&str> = v["chapters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["Jour A — clip 2", "Jour A — clip 10"]);
    assert!(!out.exists(), "a dry run writes nothing");
}

#[test]
fn concat_reencodes_files_that_differ() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let small = dir.path().join("small.mp4");
    let made = Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(fixture("talk.mp4"))
        .args(["-t", "2", "-vf", "scale=320:-2", "-preset", "ultrafast"])
        .arg(&small)
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
    let source = text(&fixture("talk.mp4"));
    let out = dir.path().join("mixed.mp4");
    let refused = verbatim(&["concat", &source, &text(&small), "-o", &text(&out)]);
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("--reencode"));
    let run = verbatim(&[
        "concat",
        "-q",
        &source,
        &text(&small),
        "-o",
        &text(&out),
        "--reencode",
        "--preset",
        "ultrafast",
    ]);
    assert!(run.status.success(), "{run:?}");
    assert!((duration(&out) - duration(&fixture("talk.mp4")) - 2.0).abs() < 0.3);
    let listed = verbatim(&["chapters", &text(&out), "--json"]);
    let v: serde_json::Value = serde_json::from_slice(&listed.stdout).unwrap();
    assert_eq!(v["chapters"].as_array().unwrap().len(), 2);
}

#[test]
fn chapters_read_back_and_check_for_youtube() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let file = chaptered(dir.path());
    let run = verbatim(&["chapters", &text(&file), "--check"]);
    assert!(run.status.success(), "{run:?}");
    let lines = String::from_utf8_lossy(&run.stdout).into_owned();
    assert_eq!(lines.lines().count(), 3, "{lines}");
    assert!(lines.starts_with("0:00 Un / a\n"), "{lines}");
    let no_chapters = verbatim(&["chapters", &text(&fixture("talk.mp4")), "--check"]);
    assert!(!no_chapters.status.success());
}

#[test]
fn split_by_chapters_and_at_times() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let file = chaptered(dir.path());
    let pieces = dir.path().join("pieces");
    let run = verbatim(&[
        "split",
        "-q",
        &text(&file),
        "--by-chapters",
        "--fast",
        "-o",
        &text(&pieces),
    ]);
    assert!(run.status.success(), "{run:?}");
    let one = pieces.join("01 - Un - a.mp4");
    assert!(one.exists());
    assert!((duration(&one) - duration(&fixture("talk.mp4"))).abs() < 0.5);
    assert!(pieces.join("03 - Trois.mp4").exists());

    // Picture and sound of the same length, as real clips have.
    let even = dir.path().join("even.mp4");
    let made = Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(fixture("talk.mp4"))
        .args([
            "-t",
            "10",
            "-preset",
            "ultrafast",
            "-af",
            "apad",
            "-shortest",
        ])
        .arg(&even)
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
    let joined = dir.path().join("even-joined.mp4");
    let run = verbatim(&[
        "concat",
        "-q",
        &text(&even),
        &text(&even),
        &text(&even),
        "-o",
        &text(&joined),
    ]);
    assert!(run.status.success(), "{run:?}");
    let even_pieces = dir.path().join("even-pieces");
    let run = verbatim(&[
        "split",
        "-q",
        &text(&joined),
        "--by-chapters",
        "--fast",
        "-o",
        &text(&even_pieces),
    ]);
    assert!(run.status.success(), "{run:?}");
    for entry in std::fs::read_dir(&even_pieces).unwrap() {
        let piece = entry.unwrap().path();
        assert!(
            (duration(&piece) - duration(&even)).abs() < 0.3,
            "a piece must not open on the previous chapter: {} {}",
            piece.display(),
            duration(&piece)
        );
    }

    let parts = dir.path().join("parts");
    let source = text(&fixture("talk.mp4"));
    let run = verbatim(&[
        "split",
        "-q",
        &source,
        "--at",
        "4,8",
        "--preset",
        "ultrafast",
        "-o",
        &text(&parts),
    ]);
    assert!(run.status.success(), "{run:?}");
    assert!((duration(&parts.join("01 - Part 1.mp4")) - 4.0).abs() < 0.2);
    assert!(parts.join("03 - Part 3.mp4").exists());

    assert!(
        !verbatim(&["split", &source, "--at", "999", "-o", &text(&parts)])
            .status
            .success()
    );
    assert!(
        !verbatim(&["split", &source, "-o", &text(&parts)])
            .status
            .success()
    );
}

#[test]
fn frames_at_times_and_chapters() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let source = text(&fixture("talk.mp4"));
    let one = dir.path().join("one.jpg");
    let run = verbatim(&[
        "frame",
        "-q",
        &source,
        "--at",
        "2",
        "-o",
        &text(&one),
        "--width",
        "320",
    ]);
    assert!(run.status.success(), "{run:?}");
    assert!(std::fs::metadata(&one).unwrap().len() > 0);
    let file = chaptered(dir.path());
    let shots = dir.path().join("shots");
    let run = verbatim(&[
        "frame",
        "-q",
        &text(&file),
        "--by-chapters",
        "-o",
        &text(&shots),
    ]);
    assert!(run.status.success(), "{run:?}");
    assert_eq!(std::fs::read_dir(&shots).unwrap().count(), 3);
    assert!(
        !verbatim(&["frame", &source, "--at", "999", "-o", &text(&one)])
            .status
            .success()
    );
}

#[test]
fn loudness_measures_and_corrects() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let source = text(&fixture("talk.mp4"));
    let out = dir.path().join("loud.mp4");
    let run = verbatim(&[
        "loudness",
        "-q",
        &source,
        "--json",
        "--target",
        "-16",
        "-o",
        &text(&out),
    ]);
    assert!(run.status.success(), "{run:?}");
    let before: serde_json::Value = serde_json::from_slice(&run.stdout).unwrap();
    assert!(before["measured"]["integrated"].as_f64().is_some());
    let after = verbatim(&["loudness", "-q", &text(&out), "--json"]);
    let after: serde_json::Value = serde_json::from_slice(&after.stdout).unwrap();
    let level = after["measured"]["integrated"].as_f64().unwrap();
    assert!((level + 16.0).abs() < 1.5, "{level}");
}

#[test]
fn several_files_to_transcribe_need_a_folder() {
    let source = text(&fixture("talk.mp4"));
    let run = verbatim(&["transcribe", &source, &source]);
    assert!(!run.status.success());
    assert!(String::from_utf8_lossy(&run.stderr).contains("-o DIR"));
}

#[test]
fn completions_list_the_commands() {
    let run = verbatim(&["completions", "zsh"]);
    assert!(run.status.success(), "{run:?}");
    assert!(String::from_utf8_lossy(&run.stdout).contains("concat"));
}

/// A copy of the clip in `dir`, with its transcript in the cache at `dir/home`: no speech model.
fn transcribed(dir: &std::path::Path, name: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let file = dir.join(name);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::copy(fixture("talk.mp4"), &file).unwrap();
    let meta = std::fs::metadata(&file).unwrap();
    let mtime = meta
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    // As `asr::cache_path` makes it.
    let key = hex::encode(Sha256::digest(format!(
        "{}\n{}\n{mtime}\nparakeet-tdt-0.6b-v3-int8",
        std::fs::canonicalize(&file).unwrap().display(),
        meta.len()
    )));
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture("talk.json")).unwrap()).unwrap();
    let mut transcript = doc["transcript"].clone();
    transcript["segments"][0]["text"] = name.into();
    let cache = dir.join("home/transcripts");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::write(
        cache.join(format!("{}.json", &key[..24])),
        transcript.to_string(),
    )
    .unwrap();
    file
}

#[test]
fn no_command_writes_over_a_file_it_reads() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let media = transcribed(dir.path(), "talk.mp4");
    let original = std::fs::read(&media).unwrap();
    let json = dir.path().join("talk.json");
    std::fs::copy(fixture("talk.json"), &json).unwrap();
    let transcript = std::fs::read(&json).unwrap();
    let cuts = dir.path().join("cuts.json");
    std::fs::write(&cuts, r#"{"version":1,"duration":14,"delete":[[1,2]]}"#).unwrap();
    // The recording under another path: a link to it, and a second name for it.
    let link = dir.path().join("link.mp4");
    let twin = dir.path().join("twin.mp4");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&media, &link).unwrap();
    #[cfg(not(unix))]
    std::fs::copy(&media, &link).unwrap();
    std::fs::hard_link(&media, &twin).unwrap();
    let (media, link, twin) = (text(&media), text(&link), text(&twin));
    let (json, cuts, folder) = (text(&json), text(&cuts), text(dir.path()));
    let run = |args: &[&str]| {
        bin()
            .args(args)
            .arg("-q")
            .env("VERBATIM_HOME", dir.path().join("home"))
            .output()
            .unwrap()
    };
    let mut commands: Vec<Vec<&str>> = vec![
        vec!["plan", &media, "--cuts", &cuts, "-o", &cuts],
        vec![
            "plan",
            &media,
            "--fillers",
            "--transcript",
            &json,
            "-o",
            &json,
        ],
        vec!["export", &json, "-f", "json", "-o", &json],
        vec!["export", &json, "-f", "json", "-o", &folder],
        vec![
            "concat",
            &media,
            &media,
            "-o",
            "never.mp4",
            "--chapters",
            &media,
        ],
    ];
    let outs: Vec<&str> = if cfg!(unix) {
        vec![&media, &link, &twin]
    } else {
        vec![&media]
    };
    for out in outs {
        commands.extend([
            vec!["plan", &media, "--delete-first", "1", "-o", out],
            vec!["transcribe", &media, "-o", out],
            vec!["transcribe", &media, "-f", "srt", "-o", out],
            vec!["cut", &media, "--delete", "1-2", "-o", out],
            vec!["concat", &media, &media, "-o", out],
            vec!["frame", &media, "--at", "1", "-o", out],
            vec!["loudness", &media, "-o", out],
        ]);
    }
    for args in commands {
        let message = err(run(&args));
        assert!(
            message.contains("would overwrite the source"),
            "{args:?}: {message}"
        );
        assert!(
            std::fs::read(&media).unwrap() == original,
            "{args:?} replaced the recording"
        );
        assert!(
            std::fs::read(&json).unwrap() == transcript,
            "{args:?} replaced the transcript"
        );
        assert!(
            std::fs::read_to_string(&cuts).unwrap().contains("[[1,2]]"),
            "{args:?} replaced the cut list"
        );
    }
    // A piece named like the source, in its own folder: refused before any piece is written.
    let part = dir.path().join("02 - Part 2.mp4");
    std::fs::copy(fixture("talk.mp4"), &part).unwrap();
    let message = err(run(&["split", &text(&part), "--at", "5", "-o", &folder]));
    assert!(message.contains("would overwrite the source"), "{message}");
    assert!(!dir.path().join("01 - Part 1.mp4").exists());
    assert!(std::fs::read(&part).unwrap() == original);
    // Two results in one file.
    let out = text(&dir.path().join("all.mp4"));
    let message = err(run(&[
        "concat",
        &media,
        &media,
        "-o",
        &out,
        "--chapters",
        &out,
    ]));
    assert!(message.contains("two results"), "{message}");
}

#[test]
fn files_of_the_same_name_keep_their_own_transcripts() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["day/talk.mp4", "day/talk.wav", "day/end.mp4"] {
        transcribed(dir.path(), name);
    }
    let out = dir.path().join("subs");
    let run = bin()
        .args(["transcribe", "-q", "-f", "srt,vtt"])
        .arg(dir.path().join("day"))
        .arg("-o")
        .arg(&out)
        .env("VERBATIM_HOME", dir.path().join("home"))
        .output()
        .unwrap();
    assert!(run.status.success(), "{run:?}");
    for (file, source) in [
        ("day - end.srt", "day/end.mp4"),
        ("day - talk.mp4.srt", "day/talk.mp4"),
        ("day - talk.wav.srt", "day/talk.wav"),
        ("day - talk.wav.vtt", "day/talk.wav"),
    ] {
        let written =
            std::fs::read_to_string(out.join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
        assert!(written.contains(source), "{file}: {written}");
    }
    assert_eq!(std::fs::read_dir(&out).unwrap().count(), 6);
}

/// ffmpeg says a line for each damaged packet: more than a pipe holds, on a long file.
#[cfg(unix)]
#[test]
fn a_very_damaged_file_does_not_hang() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("ffmpeg");
    std::fs::write(
        &fake,
        "#!/bin/sh\n/usr/bin/head -c 300000 /dev/zero >&2\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut child = bin()
        .args(["transcribe", "-q", "--no-cache"])
        .arg(fixture("talk.mp4"))
        .env("PATH", dir.path())
        .env("VERBATIM_HOME", dir.path())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let since = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if since.elapsed().as_secs() > 20 {
            child.kill().unwrap();
            panic!("still waiting for ffmpeg");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    assert!(!status.success());
}

/// The kinds of streams a file holds, in order.
fn streams(path: &std::path::Path) -> Vec<String> {
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-show_entries", "stream=codec_type"])
        .args(["-of", "csv=p=0"])
        .arg(path)
        .output()
        .unwrap();
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| l.trim_matches(',').to_string())
        .filter(|l| l == "video" || l == "audio")
        .collect()
}

#[test]
fn what_is_left_out_is_left_out_of_copies_and_joins_too() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let source = text(&fixture("talk.mp4"));
    let out = dir.path().join("out.mp4");
    let to = text(&out);
    let commands: [&[&str]; 3] = [
        &["cut", &source, "--delete-first", "2", "--fast", "-o", &to],
        &["concat", &source, &source, "-o", &to],
        &[
            "concat",
            &source,
            &source,
            "--reencode",
            "--preset",
            "ultrafast",
            "-o",
            &to,
        ],
    ];
    for command in commands {
        for (option, left) in [("--no-audio", "video"), ("--no-video", "audio")] {
            let run = verbatim(&[command, &["-q", option]].concat());
            assert!(run.status.success(), "{command:?} {option}: {run:?}");
            assert_eq!(streams(&out), [left], "{command:?} {option}");
        }
        std::fs::remove_file(&out).unwrap();
        let neither = verbatim(&[command, &["-q", "--no-audio", "--no-video"]].concat());
        assert!(err(neither).contains("neither video nor audio"));
        assert!(!out.exists());
    }
}

#[test]
fn an_upright_video_stays_upright_when_joined() {
    if !has_ffmpeg() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    // As a phone films: a wide picture, and the instruction to turn it.
    let upright = dir.path().join("upright.mp4");
    let made = Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-display_rotation", "90", "-i"])
        .arg(fixture("talk.mp4"))
        .args(["-t", "1", "-c", "copy"])
        .arg(&upright)
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
    let source = text(&upright);
    let out = dir.path().join("joined.mp4");
    let run = verbatim(&[
        "concat",
        "-q",
        &source,
        &source,
        "--reencode",
        "--preset",
        "ultrafast",
        "-o",
        &text(&out),
    ]);
    assert!(run.status.success(), "{run:?}");
    let probe = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0"])
        .args(["-show_entries", "stream=width,height", "-of", "json"])
        .arg(&out)
        .output()
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
    let picture = &v["streams"][0];
    assert!(
        picture["height"].as_u64() > picture["width"].as_u64(),
        "{picture}"
    );
    // Copied after a wide one, it would lie on its side.
    let wide = text(&fixture("talk.mp4"));
    let mixed = verbatim(&["concat", "-q", &wide, &source, "-o", &text(&out)]);
    assert!(err(mixed).contains("--reencode"));
}

#[test]
fn a_json_that_is_no_transcript_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let cuts = dir.path().join("cuts.json");
    std::fs::write(&cuts, r#"{"duration":14,"delete":[{"start":1,"end":2}]}"#).unwrap();
    let subs = dir.path().join("talk.srt");
    std::fs::write(&subs, "1\n00:00:00,000 --> 00:00:01,000\nBonjour\n").unwrap();
    let run = verbatim(&["export", &text(&cuts), "-o", &text(&subs)]);
    assert!(err(run).contains("is not a transcript"));
    assert!(std::fs::read_to_string(&subs).unwrap().contains("Bonjour"));
}

#[test]
fn an_export_follows_the_extension_of_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let json = text(&fixture("talk.json"));
    let write = |name: &str| {
        let out = dir.path().join(name);
        let run = verbatim(&["export", &json, "-o", &text(&out)]);
        assert!(run.status.success(), "{run:?}");
        std::fs::read_to_string(&out).unwrap()
    };
    assert!(write("talk.vtt").starts_with("WEBVTT"));
    assert!(write("talk.srt").starts_with("1\n"));
    let printed = verbatim(&["export", &json]).stdout;
    assert!(printed.starts_with(b"1\n"));
}
