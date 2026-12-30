//! Saving a file the WebView hands over: a document's comments (roadmap: "Export
//! your comments from the app") as `.md`, a `.pmd` as `.pdf`, and a Markdown
//! document's copy as `.pmd`. The WebView passes the contents; this module owns the save dialog and the write: the
//! WebView suggests a folder and a name, and only the user's own click in the
//! native dialog chooses the target.
//!
//! Rules a change here can break:
//! - Only the kind's own extension (`.md`, `.pdf`, `.pmd`) is ever written. App data
//!   holds `.json` settings that a write from the WebView must not reach
//!   (docs/security.md, #2410).
//! - A path the WebView sends (`start_dir`, `open_paths`) is screened for UNC
//!   *before* any filesystem call, because touching a share sends the user's
//!   credential hash (#1417).
//! - A file open in Tandem is never replaced: that is the document under review.
//! - A `.pmd` never replaces any file: it is a new document, and Tandem opens it
//!   as one. That is also why a network share is refused for it before the write:
//!   Tandem opens nothing there.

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
/// The largest PDF the WebView may hand over, decoded.
const MAX_PDF_BYTES: usize = 32 * 1024 * 1024;
/// The largest file Tandem opens: `MAX_FILE_SIZE` in `src/shared/constants.ts`.
const MAX_PMD_BYTES: usize = 16 * 1024 * 1024;

/// What is being saved: the dialog's words and the one extension written.
struct Kind {
    title: &'static str,
    filter: &'static str,
    ext: &'static str,
    suffix: &'static str,
    /// A document Tandem opens next, so never over a file or on a network share.
    new_document: bool,
}

const COMMENTS: Kind = Kind {
    title: "Export comments",
    filter: "Markdown",
    ext: "md",
    suffix: "-comments",
    new_document: false,
};

const PDF: Kind = Kind {
    title: "Export as PDF",
    filter: "PDF",
    ext: "pdf",
    suffix: "",
    new_document: false,
};

const PMD: Kind = Kind {
    title: "Save a copy as Portable Markdown",
    filter: "Portable Markdown",
    ext: "pmd",
    suffix: "",
    new_document: true,
};

/// Error codes. Their user-facing copy is in `src/client/utils/native-save.ts`.
const BUSY: &str = "busy";
const OPEN_DOCUMENT: &str = "open-document";
const EXISTS: &str = "exists";
const NOT_A_FILE: &str = "not-a-file";
const WRITE_FAILED: &str = "write-failed";
const NOT_A_PDF: &str = "not-a-pdf";
const NOT_A_PMD: &str = "not-a-pmd";
const NETWORK: &str = "network";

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
    let target = save(window, &COMMENTS, stem, start_dir, contents.into_bytes(), open_paths, None);
    Ok(target.await?.as_deref().map(leaf_of))
}

/// Save a `.pmd`'s PDF. `contents_b64` is the PDF in base64 (one IPC string,
/// no binary headers); `source_path` is the document's own file, whose
/// internet zone mark the PDF takes on Windows.
#[tauri::command]
pub(crate) async fn save_pdf_export(
    window: tauri::Window,
    stem: String,
    start_dir: Option<String>,
    contents_b64: String,
    open_paths: Vec<String>,
    source_path: Option<String>,
) -> Result<Option<String>, String> {
    let contents = decode_pdf(&contents_b64).map_err(|code| code.to_string())?;
    let target = save(window, &PDF, stem, start_dir, contents, open_paths, source_path);
    Ok(target.await?.as_deref().map(leaf_of))
}

/// Save a Markdown document's `.pmd` copy, whose text the server made. Answers
/// the whole path, because the WebView opens the file next. `source_path` is
/// the document's own file, as for a PDF.
#[tauri::command]
pub(crate) async fn save_pmd_copy(
    window: tauri::Window,
    stem: String,
    start_dir: Option<String>,
    contents: String,
    open_paths: Vec<String>,
    source_path: Option<String>,
) -> Result<Option<String>, String> {
    check_pmd(&contents)?;
    let target = save(window, &PMD, stem, start_dir, contents.into_bytes(), open_paths, source_path);
    Ok(target.await?.map(|path| path.to_string_lossy().into_owned()))
}

async fn save(
    window: tauri::Window,
    kind: &'static Kind,
    stem: String,
    start_dir: Option<String>,
    contents: Vec<u8>,
    open_paths: Vec<String>,
    zone_source: Option<String>,
) -> Result<Option<PathBuf>, String> {
    let in_flight = InFlight::claim().ok_or(BUSY)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _in_flight = in_flight;
        // Read off the async runtime, after the claim, so a stalled read holds no
        // runtime thread and a second click is refused as busy.
        let zone = zone_source.as_deref().and_then(zone_of);
        let mut dialog = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(kind.title)
            .add_filter(kind.filter, &[kind.ext])
            .set_file_name(suggested_name_for(kind, &stem));
        if let Some(dir) = start_dir.as_deref().and_then(usable_start_dir) {
            dialog = dialog.set_directory(dir);
        }
        let Some(chosen) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let chosen = chosen.into_path().map_err(|_| WRITE_FAILED)?;
        write_kind(kind, &chosen, &contents, &open_paths, zone).map(Some)
    })
    .await
    .unwrap_or(Err(WRITE_FAILED))
    .map_err(|code| {
        log::warn!("{} not saved: {code}", kind.title);
        code.to_string()
    })
}

/// The PDF the WebView sent, decoded, or `not-a-pdf`.
fn decode_pdf(b64: &str) -> Result<Vec<u8>, &'static str> {
    use base64::Engine as _;
    if b64.len() > MAX_PDF_BYTES / 3 * 4 + 4 {
        return Err(NOT_A_PDF);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| NOT_A_PDF)?;
    if bytes.len() > MAX_PDF_BYTES || !bytes.starts_with(b"%PDF-") {
        return Err(NOT_A_PDF);
    }
    Ok(bytes)
}

/// Whether the text from the WebView is a `.pmd` Tandem can open again.
fn check_pmd(contents: &str) -> Result<(), &'static str> {
    if contents.len() > MAX_PMD_BYTES || !contents.starts_with("%PMD-") {
        return Err(NOT_A_PMD);
    }
    Ok(())
}

fn leaf_of(target: &Path) -> String {
    target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// On Windows, `Some(3)` when the source file came from the internet or an
/// untrusted site (its `Zone.Identifier` says `ZoneId` 3 or 4), so the PDF
/// opens in Protected View as the source would. The path is screened for UNC
/// before the stream is opened: reading a stream on a share is an SMB call.
/// Elsewhere `<file>:Zone.Identifier` is an ordinary file name, never read.
#[cfg(windows)]
fn zone_of(source: &str) -> Option<u8> {
    use std::io::Read as _;
    let source = screened(source)?;
    let mut stream = source.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    // A real stream is a few hundred bytes; read no more than 64 KB of any.
    let mut bytes = Vec::new();
    fs::File::open(PathBuf::from(stream))
        .ok()?
        .take(64 * 1024)
        .read_to_end(&mut bytes)
        .ok()?;
    // Latin-1, so a stream that is not UTF-8 is still read rather than unmarked.
    let text: String = bytes.iter().map(|&b| char::from(b)).collect();
    is_internet(&text).then_some(3)
}

#[cfg(not(windows))]
fn zone_of(_source: &str) -> Option<u8> {
    None
}

/// Whether a `Zone.Identifier` stream names the internet or an untrusted site
/// (`ZoneId` 3 or 4), read as Windows reads it: the key in any case, spaces
/// around `=`, and only the value's leading digits (`3x` is 3). Any such line
/// counts, whatever else the stream says, so an odd stream errs toward the mark.
#[cfg_attr(not(windows), allow(dead_code))] // read only by Windows's zone_of and the tests
fn is_internet(text: &str) -> bool {
    text.lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(key, _)| key.trim().eq_ignore_ascii_case("ZoneId"))
        .filter_map(|(_, value)| {
            let v = value.trim_start();
            let end = v.find(|c: char| !c.is_ascii_digit()).unwrap_or(v.len());
            v[..end].parse::<u32>().ok()
        })
        .any(|zone| zone == 3 || zone == 4)
}

/// `<stem>-comments.md`, with characters some platform refuses replaced.
#[cfg(test)]
fn suggested_name(stem: &str) -> String {
    suggested_name_for(&COMMENTS, stem)
}

/// `<stem><suffix>.<ext>`, with characters some platform refuses replaced.
fn suggested_name_for(kind: &Kind, stem: &str) -> String {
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
    format!("{stem}{}.{}", kind.suffix, kind.ext)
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

fn has_ext(path: &Path, want: &str) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(want))
}

/// The file to write, and whether the dialog already asked about replacing it.
/// GTK does not add the filter's extension, so a bare name gets the kind's
/// extension here, and that name was never confirmed.
fn target_for(kind: &Kind, chosen: &Path) -> Result<(PathBuf, bool), &'static str> {
    let leaf = chosen.file_name().ok_or(NOT_A_FILE)?;
    if has_ext(chosen, kind.ext) {
        return Ok((chosen.to_path_buf(), true));
    }
    let mut leaf = OsString::from(leaf);
    leaf.push(".");
    leaf.push(kind.ext);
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

#[cfg(test)]
fn write_export(
    chosen: &Path,
    contents: &str,
    open_paths: &[String],
) -> Result<String, &'static str> {
    write_kind(&COMMENTS, chosen, contents.as_bytes(), open_paths, None).map(|p| leaf_of(&p))
}

fn write_kind(
    kind: &Kind,
    chosen: &Path,
    contents: &[u8],
    open_paths: &[String],
    zone: Option<u8>,
) -> Result<PathBuf, &'static str> {
    let (target, confirmed) = target_for(kind, chosen)?;
    if kind.new_document && is_unc_or_network_path(&target.to_string_lossy()) {
        return Err(NETWORK);
    }
    if is_open_document(&target, open_paths) {
        return Err(OPEN_DOCUMENT);
    }
    let existing = fs::symlink_metadata(&target).ok();
    if existing.as_ref().is_some_and(|meta| !meta.is_file()) {
        return Err(NOT_A_FILE);
    }
    if confirmed && !kind.new_document {
        replace_file(&target, contents, existing.as_ref(), zone)?;
    } else {
        create_file(&target, contents, None, zone).map_err(|e| match e.kind() {
            ErrorKind::AlreadyExists => EXISTS,
            _ => WRITE_FAILED,
        })?;
    }
    Ok(target)
}

/// Create `path` and write it whole, or leave nothing behind. On Unix a file
/// that will replace `like` is no more readable than it, from its first byte.
/// `zone` is marked on the empty file before a byte is written, so the
/// contents never stand on disk without it.
fn create_file(
    path: &Path,
    contents: &[u8],
    like: Option<&fs::Metadata>,
    zone: Option<u8>,
) -> std::io::Result<()> {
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
    let written = mark_zone(path, zone)
        .and_then(|()| file.write_all(contents))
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
    contents: &[u8],
    existing: Option<&fs::Metadata>,
    zone: Option<u8>,
) -> Result<(), &'static str> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let temp = target.with_file_name(format!(".tandem-export-{}-{nanos}.tmp", std::process::id()));
    create_file(&temp, contents, existing, zone).map_err(|_| WRITE_FAILED)?;
    fs::rename(&temp, target).map_err(|_| {
        let _ = fs::remove_file(&temp);
        WRITE_FAILED
    })
}

/// Write `ZoneId=<zone>` as `path`'s `Zone.Identifier` (Windows only). A volume
/// that has no streams (FAT, exFAT, some shares) refuses it, and the file is saved
/// without a mark; any other failure fails the write.
#[cfg(windows)]
fn mark_zone(path: &Path, zone: Option<u8>) -> std::io::Result<()> {
    let Some(zone) = zone else { return Ok(()) };
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    match fs::write(PathBuf::from(stream), format!("[ZoneTransfer]\r\nZoneId={zone}\r\n")) {
        // The volume has no named streams: ERROR_INVALID_NAME (FAT, exFAT),
        // ERROR_NOT_SUPPORTED, ERROR_INVALID_PARAMETER or ERROR_INVALID_FUNCTION
        // (some network, cloud and VM drives). The PDF is kept, unmarked, as on
        // a drive that cannot hold one.
        Err(e) if matches!(e.raw_os_error(), Some(123 | 50 | 87 | 1)) => Ok(()),
        other => other,
    }
}

#[cfg(not(windows))]
fn mark_zone(_path: &Path, _zone: Option<u8>) -> std::io::Result<()> {
    Ok(())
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
    fn a_pdf_is_written_only_as_a_pdf() {
        let d = dir();
        assert_eq!(suggested_name_for(&PDF, "Report"), "Report.pdf");
        let written = write_kind(&PDF, &d.path().join("models.json"), b"%PDF-1.7", &[], None);
        assert_eq!(leaf_of(&written.unwrap()), "models.json.pdf");
        assert_eq!(
            write_kind(&PDF, &d.path().join("x.PDF"), b"%PDF-1.7", &[], None),
            Ok(d.path().join("x.PDF"))
        );
        assert_eq!(names(d.path()), ["models.json.pdf", "x.PDF"]);
    }

    #[test]
    fn only_a_pdf_is_accepted_from_the_webview() {
        use base64::Engine as _;
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        assert_eq!(decode_pdf(&b64(b"%PDF-1.7 x")).unwrap(), b"%PDF-1.7 x");
        assert_eq!(decode_pdf(&b64(b"<html>")), Err(NOT_A_PDF));
        assert_eq!(decode_pdf("not base64!"), Err(NOT_A_PDF));
        assert_eq!(decode_pdf(&"A".repeat(MAX_PDF_BYTES / 3 * 4 + 8)), Err(NOT_A_PDF));
    }

    /// It is opened as a new document, so it must be one, and be where Tandem can open it.
    #[test]
    fn a_pmd_copy_replaces_nothing_and_stays_off_the_network() {
        let d = dir();
        let save = |chosen: &Path| write_kind(&PMD, chosen, b"%PMD-0.1", &[], None);
        let taken = d.path().join("plan.pmd");
        assert_eq!(save(&taken), Ok(taken.clone()));
        fs::write(&taken, "mine").unwrap();
        assert_eq!(save(&taken), Err(EXISTS), "though the dialog asked about replacing it");
        assert_eq!(save(&d.path().join("plan")), Err(EXISTS));
        assert_eq!(fs::read_to_string(&taken).unwrap(), "mine");
        for share in [r"\\host\share\plan.pmd", "//host/share/plan.pmd", r"\\?\UNC\host\share\plan"] {
            assert_eq!(save(Path::new(share)), Err(NETWORK), "{share}");
        }
        assert_eq!(save(&d.path().join("models.json")), Ok(d.path().join("models.json.pmd")));
        assert_eq!(names(d.path()), ["models.json.pmd", "plan.pmd"]);
    }

    #[test]
    fn only_a_pmd_tandem_could_open_is_accepted_from_the_webview() {
        assert_eq!(suggested_name_for(&PMD, "Scratchpad"), "Scratchpad.pmd");
        assert_eq!(check_pmd("%PMD-0.1\n"), Ok(()));
        assert_eq!(check_pmd("# Notes"), Err(NOT_A_PMD));
        assert_eq!(check_pmd(&format!("%PMD-{}", "a".repeat(MAX_PMD_BYTES))), Err(NOT_A_PMD));
    }

    #[test]
    fn zone_ids_are_read_as_windows_reads_them() {
        assert!(is_internet("[ZoneTransfer]\r\nZoneId=3\r\n"));
        assert!(is_internet("[ZoneTransfer]\nZoneId=4\nHostUrl=x"));
        assert!(is_internet("zoneid = 3"));
        assert!(is_internet("ZoneId=3x"));
        assert!(is_internet("ZoneId=3 ;c"));
        assert!(is_internet("ZoneId=0\nZoneId=3"));
        assert!(is_internet("ZoneId=3\nZoneId=7"));
        assert!(!is_internet("ZoneId=2"));
        assert!(!is_internet("ZoneId=33"));
        assert!(!is_internet("ZoneId="));
        assert!(!is_internet("nothing"));
        // A network path is never opened.
        assert_eq!(zone_of(r"\\host\share\a.pmd"), None);
    }

    #[test]
    fn one_dialog_at_a_time() {
        let first = InFlight::claim().expect("free");
        assert!(InFlight::claim().is_none());
        drop(first);
        assert!(InFlight::claim().is_some());
    }
}
