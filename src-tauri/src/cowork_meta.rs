//! Deletes `cowork-meta.json`, the record an earlier version's Cowork setup kept.
//!
//! Nothing in Tandem reads or writes it now; the uninstall scrub removes what an
//! older install left at `%LOCALAPPDATA%\tandem\Data\cowork-meta.json`.

#![cfg(target_os = "windows")]

use std::io;
use std::path::PathBuf;

// ---------------------------------------------------------------------------
// Storage path
// ---------------------------------------------------------------------------

/// Resolve the cowork-meta.json path.
///
/// Path: `%LOCALAPPDATA%\tandem\Data\cowork-meta.json`
fn meta_path() -> Result<PathBuf, String> {
    dirs::data_local_dir()
        .map(|d| d.join("tandem").join("Data").join("cowork-meta.json"))
        .ok_or_else(|| "Cannot resolve %LOCALAPPDATA%".to_string())
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Delete `cowork-meta.json`. Called only by the uninstall scrub.
///
/// A file that is already absent is success.
pub(crate) fn remove_meta_file() -> Result<(), String> {
    remove_meta_file_at(&meta_path()?)
}

/// Split from [`remove_meta_file`] so the three outcomes are testable without
/// pointing a test at the real `%LOCALAPPDATA%`.
fn remove_meta_file_at(path: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove cowork-meta.json: {e}")),
    }
}

#[cfg(test)]
mod remove_meta_tests {
    use super::remove_meta_file_at;

    #[test]
    fn deletes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cowork-meta.json");
        std::fs::write(&path, r#"{"enabled":true}"#).unwrap();
        assert_eq!(remove_meta_file_at(&path), Ok(()));
        assert!(!path.exists());
    }

    #[test]
    fn a_missing_file_is_success() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(remove_meta_file_at(&dir.path().join("cowork-meta.json")), Ok(()));
    }

    #[test]
    fn any_other_failure_is_reported() {
        // A directory at the path: `remove_file` refuses it, and not as NotFound.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cowork-meta.json");
        std::fs::create_dir(&path).unwrap();
        let err = remove_meta_file_at(&path).unwrap_err();
        assert!(err.starts_with("remove cowork-meta.json: "), "{err}");
    }
}
