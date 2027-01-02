//! Tandem's own files were replaced while it runs, because a package manager
//! updated it. The old program goes on, with a server that may be the new one
//! after its next restart. So the app says that Tandem was updated, and offers
//! the restart that finishes it. An update the app installs itself restarts at once.
//!
//! It needs no update check, which finds nothing for someone whose trial ended.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const LOOK_EVERY: Duration = Duration::from_secs(60);
/// A package manager replaces files one by one, so they must be found replaced
/// twice, this far apart, before the app says so.
const LOOK_AGAIN_AFTER: Duration = Duration::from_secs(30);

static SEEN_TWICE: AtomicBool = AtomicBool::new(false);

/// The kernel adds this to the name of a running program whose file is gone.
const GONE: &str = " (deleted)";

/// Whether another file took the place of the one `link` names. After an
/// uninstall there is none, and nothing to restart into.
fn another_took_its_place(link: &Path) -> bool {
    let was = link.to_str().and_then(|link| link.strip_suffix(GONE));
    was.map(PathBuf::from).is_some_and(|path| path.is_file())
}

fn looks_replaced() -> bool {
    std::fs::read_link("/proc/self/exe").is_ok_and(|link| another_took_its_place(&link))
}

/// Whether Tandem was updated and only needs a restart.
pub(crate) fn is_replaced() -> bool {
    SEEN_TWICE.load(Ordering::Acquire) && looks_replaced()
}

/// Returns once the files have been replaced. For Linux only.
pub(super) async fn wait() {
    let mut before = false;
    loop {
        tokio::time::sleep(if before { LOOK_AGAIN_AFTER } else { LOOK_EVERY }).await;
        let now = looks_replaced();
        if before && now {
            return SEEN_TWICE.store(true, Ordering::Release);
        }
        before = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_file_that_was_replaced_counts() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("tandem-desktop");
        let gone = PathBuf::from(format!("{}{GONE}", exe.display()));
        assert!(!another_took_its_place(&gone), "uninstalled");
        std::fs::write(&exe, "new").unwrap();
        assert!(another_took_its_place(&gone), "updated");
        assert!(!another_took_its_place(&exe), "untouched");
    }

    /// What the kernel really says, with this test's own program as the example.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_kernel_names_a_replaced_program_that_way() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, new) = (dir.path().join("sleep"), dir.path().join("new"));
        // `cp`, not `fs::copy`: a program can't start while anyone has it open to
        // write, and another test's child could inherit that from this process.
        for to in [&exe, &new] {
            assert!(std::process::Command::new("cp").arg("/bin/sleep").arg(to).status().unwrap().success());
        }
        let mut running = std::process::Command::new(&exe).arg("30").spawn().unwrap();
        let link = || std::fs::read_link(format!("/proc/{}/exe", running.id())).unwrap();
        let untouched = another_took_its_place(&link());
        std::fs::rename(&new, &exe).unwrap();
        let replaced = another_took_its_place(&link());
        running.kill().unwrap();
        running.wait().unwrap();
        assert!(!untouched && replaced);
    }
}
