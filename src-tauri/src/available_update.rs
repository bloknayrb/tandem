//! The update the app has found, kept for a window that missed the news.
//!
//! Tauri drops an event nobody listens to. The update check at start can finish
//! before the window has its listener, and a reloaded window starts without one,
//! so an event alone left the "Restart to install" bar out until the next start
//! or the 8-hour check. The window therefore also asks, once it listens
//! (`useUpdaterChannel.svelte.ts`): the same buffer-then-nudge shape as
//! `pending_update.rs` and `startup_rejection.rs`.
//!
//! Unlike those two, reading does not empty it: a reload must bring the bar
//! back. Whether the user has dismissed this version is the window's to know.

use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use tauri::Emitter;

pub(crate) mod package_manager;
pub(crate) mod replaced;
use package_manager::ByHand;

/// What the window is told, by the event and by [`get_available_update`] alike.
/// `KnownUpdate` in `useUpdaterChannel.svelte.ts` is the same.
#[derive(Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Known {
    Install { version: String },
    /// A package manager looks after Tandem, and the app must not install.
    ByHand { version: String, command: Option<&'static str> },
    /// A package manager has updated Tandem, and it only needs a restart. That
    /// goes before any version: the one found may be the one now installed.
    Replaced,
}

impl Known {
    fn new(app: &tauri::AppHandle, version: String) -> Self {
        if replaced::is_replaced() {
            return Self::Replaced;
        }
        match package_manager::by_hand(app) {
            Some(ByHand { command }) => Self::ByHand { version, command },
            None => Self::Install { version },
        }
    }
}

/// Payload: [`Known`].
const UPDATE_AVAILABLE_EVENT: &str = "tandem://update-available";

const CHECK_EVERY: Duration = Duration::from_secs(8 * 60 * 60);

static FOUND: Mutex<Option<String>> = Mutex::new(None);

fn found() -> MutexGuard<'static, Option<String>> {
    FOUND.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Kept first, then told. The other way round, a window could ask in between
/// and get nothing.
fn announce_with<R>(version: &str, tell: impl FnOnce() -> R) -> R {
    *found() = Some(version.to_string());
    tell()
}

/// Keep `version`, and tell the window about it. The only place that does. False
/// when the window was not told: show the update some other way. That is so for a check the user asked for (`manual`), which gets a dialog.
pub(crate) fn announce(app: &tauri::AppHandle, version: &str, manual: bool) -> bool {
    if manual {
        return announce_with(version, || false);
    }
    let sent = announce_with(version, || {
        app.emit(UPDATE_AVAILABLE_EVENT, Known::new(app, version.to_string()))
    });
    if let Err(e) = &sent {
        log::warn!("Failed to emit {UPDATE_AVAILABLE_EVENT}: {e}; falling back to dialog");
    }
    sent.is_ok()
}

/// Look for updates for as long as the app runs, and say so when a package manager
/// has put one in place. The check at launch is not this one's.
pub(crate) fn watch(app: &tauri::AppHandle) {
    let checking = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(CHECK_EVERY).await;
            crate::check_for_update(&checking, false).await;
        }
    });
    if !cfg!(target_os = "linux") {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        replaced::wait().await;
        log::warn!("Tandem's files were replaced while it runs: it needs a restart");
        if let Err(e) = app.emit(UPDATE_AVAILABLE_EVENT, Known::Replaced) {
            log::warn!("Failed to emit {UPDATE_AVAILABLE_EVENT}: {e}");
        }
    });
}

/// There is nothing to install for this device. Not for a check that could not
/// tell (offline, server restarting): the update it knew of is still there.
pub(crate) fn forget() {
    *found() = None;
}

/// "Restart to install" for an update that has been withdrawn. The dialog is for
/// the user, as the bar's own catch shows nothing; the error tells the window,
/// which then asks again and drops its bar.
pub(crate) fn not_there_any_more(app: &tauri::AppHandle, local_window_ended: bool) -> String {
    forget();
    crate::update_dialogs::show_nothing_newer_dialog(app, local_window_ended);
    "No update available".to_string()
}

/// Asked by the window once it listens for [`UPDATE_AVAILABLE_EVENT`]. `async`
/// keeps its file reads off the main thread.
#[tauri::command(async)]
pub(crate) fn get_available_update(app: tauri::AppHandle) -> Option<Known> {
    if replaced::is_replaced() {
        return Some(Known::Replaced);
    }
    let version = found().clone()?;
    Some(Known::new(&app, version))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept() -> Option<String> {
        found().clone()
    }

    /// One test, because what is kept is process-wide.
    #[test]
    fn a_window_that_missed_the_event_can_still_ask() {
        forget();
        let asked_during_the_event = announce_with("9.9.9", kept);
        assert_eq!(asked_during_the_event.as_deref(), Some("9.9.9"));
        assert_eq!(kept().as_deref(), Some("9.9.9"), "a late listener");
        assert_eq!(kept().as_deref(), Some("9.9.9"), "a reloaded window");
        announce_with("9.9.10", || ());
        assert_eq!(kept().as_deref(), Some("9.9.10"), "the newest");
        forget();
        assert_eq!(kept(), None);
    }
}
