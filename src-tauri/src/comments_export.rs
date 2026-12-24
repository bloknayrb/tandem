//! Saving a document's exported comments (roadmap: "Export your comments from
//! the app"). The WebView renders the text; this module owns the save dialog
//! and the write: the WebView suggests a folder and a `-comments.md` name, and
//! only the user's own click in the native dialog chooses the target.
//!
//! Rules a change here can break:
//! - Only a `.md` file is ever written. App data holds `.json` settings that a
//!   write from the WebView must not reach (docs/security.md, #2410).
//! - A path the WebView sends (`start_dir`, `open_paths`) is screened for UNC
//!   *before* any filesystem call, because touching a share sends the user's
//!   credential hash (#1417).
//! - A file open in Tandem is never replaced: that is the document under review.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use tauri_plugin_dialog::DialogExt;

use crate::is_unc_or_network_path;

const FALLBACK_STEM: &str = "document";
/// Leaves room for `-comments.md` in the 255 bytes a file name may have.
const MAX_STEM_BYTES: usize = 200;

/// Error codes; `src/client/utils/save-comments-export.ts` holds their copy.
const BUSY: &str = "busy";
const OPEN_DOCUMENT: &str = "open-document";
const EXISTS: &str = "exists";
const NOT_A_FILE: &str = "not-a-file";
const WRITE_FAILED: &str = "write-failed";

static DIALOG_OPEN: AtomicBool = AtomicBool::new(false);

/// Held while the dialog is up; a second request answers `busy`.
struct InFlight;

impl InFlight {
    fn claim() -> Option<Self> {
        (!DIALOG_OPEN.swap(true, Ordering::AcqRel)).then_some(Self)
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        DIALOG_OPEN.store(false, Ordering::Release);
    }
}

/// Ask where to save, then write. `None` when the user cancels, otherwise the
/// name of the file written.
///
/// `async` + `spawn_blocking`: a sync command runs on the main thread, where a
/// blocking dialog deadlocks.
#[tauri::command]
pub(crate) async fn save_comments_export(
    window: tauri::Window,
    stem: String,
    start_dir: Option<String>,
    contents: String,
    open_paths: Vec<String>,
) -> Result<Option<String>, String> {
    let in_flight = InFlight::claim().ok_or(BUSY)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _in_flight = in_flight;
        let mut dialog = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Export comments")
            .add_filter("Markdown", &["md"])
            .set_file_name(suggested_name(&stem));
        if let Some(dir) = start_dir.as_deref().and_then(usable_start_dir) {
            dialog = dialog.set_directory(dir);
        }
        let Some(chosen) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let chosen = chosen.into_path().map_err(|_| WRITE_FAILED)?;
        write_export(&chosen, &contents, &open_paths).map(Some)
    })
    .await
    .unwrap_or(Err(WRITE_FAILED))
    .map_err(|code| {
        log::warn!("comments export not saved: {code}");
        code.to_string()
    })
}

/// `<stem>-comments.md`, with characters some platform refuses replaced.
fn suggested_name(stem: &str) -> String {
    let mut bytes = 0;
    let cleaned: String = stem
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .take_while(|c| {
            bytes += c.len_utf8();
            bytes <= MAX_STEM_BYTES
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let stem = if cleaned.is_empty() {
        FALLBACK_STEM
    } else {
        cleaned
    };
    format!("{stem}-comments.md")
}

/// An absolute local path, safe to make a filesystem call on.
fn screened(path: &str) -> Option<&Path> {
    if is_unc_or_network_path(path) {
        return None;
    }
    let path = Path::new(path);
    path.is_absolute().then_some(path)
}

fn usable_start_dir(dir: &str) -> Option<&Path> {
    screened(dir).filter(|d| d.is_dir())
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}

/// The file to write, and whether the dialog already asked about replacing it.
/// GTK does not add the filter's extension, so a bare name gets `.md` here, and
/// that name was never confirmed.
fn markdown_target(chosen: &Path) -> Result<(PathBuf, bool), &'static str> {
    let leaf = chosen.file_name().ok_or(NOT_A_FILE)?;
    if is_markdown(chosen) {
        return Ok((chosen.to_path_buf(), true));
    }
    let mut leaf = OsString::from(leaf);
    leaf.push(".md");
    Ok((chosen.with_file_name(leaf), false))
}

/// Same file, by what the OS resolves both to. The case-blind text comparison
/// also covers an open document that can no longer be resolved.
fn is_open_document(target: &Path, open_paths: &[String]) -> bool {
    let resolved = fs::canonicalize(target).ok();
    let text = target.to_string_lossy().to_lowercase();
    open_paths.iter().any(|open| {
        open.to_lowercase() == text
            || (resolved.is_some()
                && screened(open).and_then(|p| fs::canonicalize(p).ok()) == resolved)
    })
}

fn write_export(
    chosen: &Path,
    contents: &str,
    open_paths: &[String],
) -> Result<String, &'static str> {
    let (target, confirmed) = markdown_target(chosen)?;
    if is_open_document(&target, open_paths) {
        return Err(OPEN_DOCUMENT);
    }
    let existing = fs::symlink_metadata(&target).ok();
    if existing.as_ref().is_some_and(|meta| !meta.is_file()) {
        return Err(NOT_A_FILE);
    }
    if confirmed {
        replace_file(&target, contents, existing.as_ref())?;
    } else {
        create_file(&target, contents, None).map_err(|e| match e.kind() {
            ErrorKind::AlreadyExists => EXISTS,
            _ => WRITE_FAILED,
        })?;
    }
    Ok(target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default())
}

/// Create `path` and write it whole, or leave nothing behind. On Unix a file
/// that will replace `like` is no more readable than it, from its first byte.
fn create_file(path: &Path, contents: &str, like: Option<&fs::Metadata>) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(meta) = like {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        options.mode(meta.mode() & 0o666);
    }
    #[cfg(not(unix))]
    let _ = like;
    let mut file = options.open(path)?;
    let written = file
        .write_all(contents.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(path);
    }
    written
}

/// Write a sibling, then rename it over `target`, so a failed write leaves the
/// file being replaced as it was. (A crash between the two leaves the hidden
/// sibling behind; nothing sweeps it.)
fn replace_file(
    target: &Path,
    contents: &str,
    existing: Option<&fs::Metadata>,
) -> Result<(), &'static str> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let temp = target.with_file_name(format!(".tandem-export-{}-{nanos}.tmp", std::process::id()));
    create_file(&temp, contents, existing).map_err(|_| WRITE_FAILED)?;
    fs::rename(&temp, target).map_err(|_| {
        let _ = fs::remove_file(&temp);
        WRITE_FAILED
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("read_dir")
            .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn suggested_names_are_plain_markdown_leaves() {
        assert_eq!(suggested_name("Report"), "Report-comments.md");
        assert_eq!(suggested_name("Q3: a/b\\c?"), "Q3- a-b-c--comments.md");
        assert_eq!(suggested_name("../../etc"), "-..-etc-comments.md");
        assert_eq!(suggested_name(" .. "), "document-comments.md");
        assert_eq!(suggested_name("a\nb"), "a-b-comments.md");
        assert!(suggested_name(&"語".repeat(400)).len() <= 255);
    }

    #[test]
    fn webview_paths_are_screened_before_any_filesystem_call() {
        for bad in [
            r"\\host\share",
            "//host/share",
            r"/\host\share",
            "relative/dir",
            "upload://abc/x.md",
            "",
        ] {
            assert!(screened(bad).is_none(), "{bad} must be dropped");
        }
        let d = dir();
        assert!(usable_start_dir(d.path().to_str().unwrap()).is_some());
        let missing = d.path().join("missing");
        assert!(usable_start_dir(missing.to_str().unwrap()).is_none());
    }

    #[test]
    fn writes_a_new_file_and_replaces_a_confirmed_one() {
        let d = dir();
        let target = d.path().join("notes.MD");
        assert_eq!(write_export(&target, "one", &[]).unwrap(), "notes.MD");
        assert_eq!(write_export(&target, "two", &[]).unwrap(), "notes.MD");
        assert_eq!(fs::read_to_string(&target).unwrap(), "two");
        assert_eq!(names(d.path()), ["notes.MD"], "no temp file left behind");
    }

    /// The export can hold private notes: replacing a 0600 file must not widen it.
    #[cfg(unix)]
    #[test]
    fn replacing_a_file_keeps_it_as_private_as_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let d = dir();
        let target = d.path().join("notes.md");
        fs::write(&target, "one").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        write_export(&target, "two", &[]).unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_name_the_dialog_did_not_confirm_is_never_replaced() {
        let d = dir();
        assert_eq!(
            write_export(&d.path().join("review"), "x", &[]).unwrap(),
            "review.md"
        );
        assert_eq!(
            write_export(&d.path().join("review"), "y", &[]),
            Err(EXISTS)
        );
        assert_eq!(fs::read_to_string(d.path().join("review.md")).unwrap(), "x");
    }

    /// #2410: these files decide what a local model may do.
    #[test]
    fn a_settings_file_can_never_be_the_target() {
        let d = dir();
        for name in [
            "models.json",
            "chat-answerer.json",
            "local-model-settings.json",
        ] {
            let settings = d.path().join(name);
            fs::write(&settings, "{}").unwrap();
            assert_eq!(
                write_export(&settings, "x", &[]).unwrap(),
                format!("{name}.md")
            );
            assert_eq!(fs::read_to_string(&settings).unwrap(), "{}");
        }
    }

    #[test]
    fn an_open_document_is_refused_however_it_is_spelled() {
        let d = dir();
        let doc = d.path().join("plan.md");
        fs::write(&doc, "the document").unwrap();
        fs::create_dir(d.path().join("sub")).unwrap();
        let open = |p: PathBuf| [p.to_string_lossy().into_owned()];
        assert_eq!(
            write_export(&doc, "x", &open(d.path().join("sub/../plan.md"))),
            Err(OPEN_DOCUMENT)
        );
        assert_eq!(
            write_export(&doc, "x", &open(d.path().join("PLAN.md"))),
            Err(OPEN_DOCUMENT)
        );
        // The appended extension is checked too, not only what was typed.
        assert_eq!(
            write_export(&d.path().join("plan"), "x", &open(doc.clone())),
            Err(OPEN_DOCUMENT)
        );
        assert_eq!(fs::read_to_string(&doc).unwrap(), "the document");
    }

    #[test]
    fn folders_and_links_are_refused() {
        let d = dir();
        fs::create_dir(d.path().join("folder.md")).unwrap();
        assert_eq!(
            write_export(&d.path().join("folder.md"), "x", &[]),
            Err(NOT_A_FILE)
        );
        #[cfg(unix)]
        {
            let real = d.path().join("real.md");
            fs::write(&real, "real").unwrap();
            std::os::unix::fs::symlink(&real, d.path().join("link.md")).unwrap();
            assert_eq!(
                write_export(&d.path().join("link.md"), "x", &[]),
                Err(NOT_A_FILE)
            );
            assert_eq!(fs::read_to_string(&real).unwrap(), "real");
        }
    }

    #[test]
    fn a_folder_that_is_gone_reports_a_failed_write() {
        let d = dir();
        assert_eq!(
            write_export(&d.path().join("gone/x.md"), "x", &[]),
            Err(WRITE_FAILED)
        );
    }

    #[test]
    fn one_dialog_at_a_time() {
        let first = InFlight::claim().expect("free");
        assert!(InFlight::claim().is_none());
        drop(first);
        assert!(InFlight::claim().is_some());
    }
}
