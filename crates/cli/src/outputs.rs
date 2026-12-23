//! Where a command writes: never over a file it reads, never twice to the same place.

use anyhow::{Result, bail};
use std::path::{Path, PathBuf};

/// One file on the disk under two paths: a link, another case, a detour through a folder.
fn same_file(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (std::fs::metadata(a), std::fs::metadata(b)) else {
        return false;
    };
    // Writing to a terminal or a pipe replaces nothing.
    if !ma.is_file() || !mb.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if ma.dev() == mb.dev() && ma.ino() == mb.ino() {
            return true;
        }
    }
    std::fs::canonicalize(a).ok() == std::fs::canonicalize(b).ok()
}

/// The path a file has, or will have once written.
fn place(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| {
        let folder = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        match (std::fs::canonicalize(folder), path.file_name()) {
            (Ok(folder), Some(name)) => folder.join(name),
            _ => path.to_path_buf(),
        }
    })
}

/// Refuse to write `outputs` when one is a file the command reads, or when two are the same file.
/// To call before any work: what is read is still whole.
pub fn check(outputs: &[&Path], sources: &[&Path]) -> Result<()> {
    for out in outputs {
        if let Some(source) = sources.iter().find(|s| same_file(out, s)) {
            bail!("the output would overwrite the source {}", source.display());
        }
    }
    let places: Vec<String> = outputs
        .iter()
        .map(|o| place(o).to_string_lossy().to_lowercase())
        .collect();
    for (i, p) in places.iter().enumerate() {
        if places[..i].contains(p) {
            bail!("two results would be written to {}", outputs[i].display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_source_is_known_under_any_path() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("talk.mp4");
        std::fs::write(&source, "x").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let other = dir.path().join("other.mp4");
        assert!(check(&[&other], &[&source]).is_ok());
        assert!(check(&[&source], &[&source]).is_err());
        assert!(check(&[&dir.path().join("sub/../talk.mp4")], &[&source]).is_err());
        // Another file already there may be replaced, as an earlier result.
        std::fs::write(&other, "x").unwrap();
        assert!(check(&[&other], &[&source]).is_ok());
        #[cfg(unix)]
        {
            let (soft, hard) = (dir.path().join("soft.mp4"), dir.path().join("hard.mp4"));
            std::os::unix::fs::symlink(&source, &soft).unwrap();
            std::fs::hard_link(&source, &hard).unwrap();
            assert!(check(&[&soft], &[&source]).is_err());
            assert!(check(&[&hard], &[&source]).is_err());
            assert!(check(&[&source], &[&soft]).is_err());
        }
    }

    #[test]
    fn two_results_never_share_a_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let (a, b) = (
            dir.path().join("all.mp4"),
            dir.path().join("sub/../ALL.mp4"),
        );
        assert!(check(&[&a, &b], &[]).is_err());
        assert!(check(&[&a, &dir.path().join("all.srt")], &[]).is_ok());
    }
}
