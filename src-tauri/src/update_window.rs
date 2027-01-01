//! The window's part in an update install (#2868).
//!
//! `perform_install` stops the server, installs and restarts. The window used to
//! stay editable meanwhile, so whatever it had not handed to the server yet died
//! with it. Now, once the update is downloaded and before the server stops, the
//! window is asked to take no more input and to answer when the server has
//! everything. If it answers that the server does not, the install is given up.
//! A window that never answers (hidden, crashed, mid-reload) delays the install
//! by [`READY_LIMIT`] and no more: it could never update otherwise.
//!
//! Raw Markdown edits that were not applied are only in the window too, and
//! handing over does not send them (#2873). The window has already reported them
//! for Quit, so the install is refused before the download, and once more after
//! it for edits begun meanwhile.
//!
//! The client half is `src/client/updates/update-lock.svelte.ts`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::Emitter;
use tokio::sync::oneshot;

use crate::sidecar::ShuttingDownGuard;
use crate::{pending_update, quit_guard, sidecar, update_dialogs};

/// "Take no more input, hand over what you have, then call `update_window_ready`."
/// The payload is the attempt number.
const UPDATE_STOPPING_EVENT: &str = "tandem://update-stopping";
/// "The app is not restarting after all." No payload.
const UPDATE_FAILED_EVENT: &str = "tandem://update-failed";

/// Two seconds longer than the window's own limits (`GRACE_LIMIT_MS` and
/// `SEND_LIMIT_MS` in update-lock.svelte.ts) together, so its answer
/// normally arrives even when that ran out.
const READY_LIMIT: Duration = Duration::from_millis(6_500);

/// The install waiting for the window: its number, and where the answer goes.
type Waiting = Option<(u64, oneshot::Sender<bool>)>;
static WAITING: Mutex<Waiting> = Mutex::new(None);
static ATTEMPTS: AtomicU64 = AtomicU64::new(0);

fn waiting() -> std::sync::MutexGuard<'static, Waiting> {
    WAITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Start waiting. An earlier attempt's late answer must not count for this one,
/// which is what the number is for.
fn expect_answer() -> (u64, oneshot::Receiver<bool>) {
    let attempt = ATTEMPTS.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = oneshot::channel();
    *waiting() = Some((attempt, tx));
    (attempt, rx)
}

fn answer(attempt: u64, synced: bool) {
    let mut slot = waiting();
    if slot.as_ref().is_some_and(|(current, _)| *current == attempt) {
        if let Some((_, tx)) = slot.take() {
            let _ = tx.send(synced);
        }
    }
}

/// The window's answer to [`UPDATE_STOPPING_EVENT`]. `synced` is whether the
/// server has acknowledged everything this window held.
#[tauri::command]
pub(crate) fn update_window_ready(attempt: u64, synced: bool) {
    answer(attempt, synced);
}

/// The window is locked for as long as this lives; dropping it unlocks. Bind it
/// to a name that lives to the end of the install: every path on which the app
/// keeps running ends in the drop, and on the others the process is gone.
#[must_use = "dropping this unlocks the window before the server has stopped"]
pub(crate) struct LockedWindow {
    app: tauri::AppHandle,
    /// The window answered that the server did not get everything in time.
    holds_unsent: bool,
    /// Raw Markdown edits were not applied when the window stopped taking input.
    holds_drafts: bool,
}

impl LockedWindow {
    /// Whether installing now would lose something that only the window has.
    pub(crate) fn holds_text(&self) -> bool {
        self.holds_unsent || self.holds_drafts
    }
}

impl Drop for LockedWindow {
    fn drop(&mut self) {
        if let Err(e) = self.app.emit(UPDATE_FAILED_EVENT, ()) {
            log::warn!("Could not tell the window that the update stopped: {e}");
        }
    }
}

/// Lock the window and wait until the server has what was typed in it.
pub(crate) async fn lock(app: &tauri::AppHandle) -> LockedWindow {
    let (attempt, rx) = expect_answer();
    // Before the emit, so a panic or an early return still unlocks.
    let mut window = LockedWindow { app: app.clone(), holds_unsent: false, holds_drafts: false };
    match app.emit(UPDATE_STOPPING_EVENT, attempt) {
        Ok(()) => match tokio::time::timeout(READY_LIMIT, rx).await {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => window.holds_unsent = true,
            // `Ok(Err)`: a newer attempt took the slot, which the update latch rules out.
            Ok(Err(_)) | Err(_) => log::warn!(
                "Pre-install: the window did not answer within {}s",
                READY_LIMIT.as_secs_f32()
            ),
        },
        Err(e) => log::warn!("Pre-install: could not ask the window to stop: {e}"),
    }
    window.holds_drafts = quit_guard::holds_drafts();
    window
}

/// Start an install the user asked for, or say why not: another is running, or
/// raw Markdown edits are not applied. The guard keeps the server from being
/// respawned until it drops.
pub(crate) fn claim_install(app: &tauri::AppHandle, version: &str) -> Option<ShuttingDownGuard> {
    // Before the guard: a server that crashes while it is held is not restarted.
    if quit_guard::holds_drafts() {
        log::warn!("Update install to v{version} refused: raw Markdown edits are not applied");
        // The tray menu can ask for an update while the window is hidden.
        crate::show_main_window_for_user(app);
        update_dialogs::show_update_waits_for_drafts_dialog(app);
        return None;
    }
    let guard = ShuttingDownGuard::try_acquire();
    if guard.is_none() {
        // Do not just log. The modal is already dismissed (tray path) or the
        // banner CTA is about to re-arm (`INSTALL_WATCHDOG_MS` = 30s, and a
        // download longer than 30s is ordinary), so a bare return means the
        // user's explicit click produced nothing at all on screen — the same
        // decision already made for `RestartGate::try_acquire`.
        log::warn!("Update install to v{version} ignored — an install is already in flight");
        update_dialogs::show_update_in_progress_dialog(app);
    }
    guard
}

/// Give the install up after the download: the user quit meanwhile, the server
/// crashed during the download, it did not get everything the window holds, or
/// raw Markdown edits were begun meanwhile. In all but the first case installing
/// would lose text that only the window has. A crashed server is restarted; one that is up is left alone.
///
/// Call after releasing `SIDECAR_SHUTTING_DOWN`, or the restart is declined.
pub(crate) fn abandon(app: &tauri::AppHandle, window: LockedWindow, crashed: bool) {
    let (unsent, drafts) = (window.holds_unsent, window.holds_drafts);
    pending_update::clear_pending_update(app);
    drop(window);
    if sidecar::is_exiting() {
        log::warn!("Update install given up: Tandem is quitting");
        return;
    }
    log::warn!("Update install given up: server crashed = {crashed}, window holds unsent changes = {unsent}, raw Markdown edits = {drafts}");
    if crashed {
        sidecar::restart_sidecar_for(app.clone(), sidecar::RestartCause::PostBootCrash);
    }
    // The window may have been hidden during the download.
    crate::show_main_window_for_user(app);
    if crashed || unsent {
        update_dialogs::show_update_postponed_dialog(app, drafts);
    } else {
        update_dialogs::show_update_waits_for_drafts_dialog(app);
    }
}

/// Log + record the "sidecar didn't release the port in time" warning shared
/// by `perform_install`'s Windows and non-Windows branches. Interpolates the
/// const rather than hardcoding the duration: this string reaches the failure
/// dialog, and a hardcoded duration would silently go stale on the next bump.
pub(crate) fn warn_port_still_responding(warnings: &mut Vec<String>) {
    let msg = format!(
        "Sidecar still responding after {}s kill deadline -- proceeding with install anyway",
        sidecar::POST_KILL_PORT_RELEASE_SECS
    );
    log::warn!("{msg}");
    warnings.push(msg);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test, because the slot is process-wide.
    #[test]
    fn only_the_current_attempts_first_answer_counts() {
        let (first, mut first_rx) = expect_answer();
        let (second, mut second_rx) = expect_answer();
        answer(first, true);
        assert!(first_rx.try_recv().is_err(), "a replaced attempt gets nothing");
        assert!(second_rx.try_recv().is_err(), "and its answer is not the new one's");
        answer(second, false);
        answer(second, true);
        assert_eq!(second_rx.try_recv(), Ok(false));
        answer(second + 1, true);
        assert!(waiting().is_none());
    }

    /// The order IS the fix: locked after the download (a long download must not
    /// lock anyone out) and before the server stops, and held until the end.
    #[test]
    fn perform_install_locks_the_window_between_download_and_stop() {
        let src = include_str!("lib.rs");
        let start = src.find("async fn perform_install(").expect("perform_install");
        let rest = &src[start..];
        let body = &rest[..rest.find("\n}\n").expect("its end")];
        let at = |needle: &str| {
            assert_eq!(body.matches(needle).count(), 1, "exactly one `{needle}`");
            body.find(needle).unwrap()
        };
        let claim = at("= update_window::claim_install(app, version) else {");
        let download = at(".download(");
        let lock = at("let window = update_window::lock(app).await;");
        // Whatever the window answered: a dead server's "I have it" is worth nothing.
        at("if sidecar::is_exiting() || crashed || window.holds_text() {");
        let give_up = at("return update_window::abandon(app, window, crashed);");
        let stop = at("match stop_sidecar_gracefully(");
        let install = at("match update.install(bytes)");
        assert!(claim < download && download < lock && lock < give_up && give_up < stop && stop < install);
        assert!(!body.contains("drop(window)"), "the window stays locked to the end");
    }
}
