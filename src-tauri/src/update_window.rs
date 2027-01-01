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

use crate::available_update::replaced;
use crate::sidecar::ShuttingDownGuard;
use crate::{pending_update, quit_guard, sidecar, update_dialogs};

/// "Take no more input, hand over what you have, then call `update_window_ready`."
const UPDATE_STOPPING_EVENT: &str = "tandem://update-stopping";
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Stopping {
    attempt: u64,
    /// The update is in place already, so the window says nothing of installing.
    restart_only: bool,
}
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
async fn lock(app: &tauri::AppHandle, restart_only: bool) -> LockedWindow {
    let (attempt, rx) = expect_answer();
    // Before the emit, so a panic or an early return still unlocks.
    let mut window = LockedWindow { app: app.clone(), holds_unsent: false, holds_drafts: false };
    match app.emit(UPDATE_STOPPING_EVENT, Stopping { attempt, restart_only }) {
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

/// Start an install the user asked for, or say why not: a package manager looks
/// after Tandem, or what [`claim`] refuses. If one has updated Tandem already,
/// perhaps while the check or the dialog was open, this restarts it instead.
pub(crate) fn claim_install(app: &tauri::AppHandle, version: &str) -> Option<ShuttingDownGuard> {
    if replaced::is_replaced() {
        tauri::async_runtime::spawn(restart_to_finish(app.clone()));
        return None;
    }
    // The bar and the tray don't offer it then, but the source can be added after they asked.
    if update_dialogs::show_update_by_hand_instead(app, version) {
        log::warn!("Update install to v{version} refused: a package manager looks after Tandem");
        return None;
    }
    claim(app, &format!("Update install to v{version}"))
}

/// Get ready to stop the server for an update, or say why not: another update is
/// under way, or raw Markdown edits are not applied. The guard keeps the server
/// from being respawned until it drops. `what` is for the log.
fn claim(app: &tauri::AppHandle, what: &str) -> Option<ShuttingDownGuard> {
    // Before the guard: a server that crashes while it is held is not restarted.
    if quit_guard::holds_drafts() {
        log::warn!("{what} refused: raw Markdown edits are not applied");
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
        log::warn!("{what} ignored — an install is already in flight");
        update_dialogs::show_update_in_progress_dialog(app);
    }
    guard
}

/// A package manager has replaced Tandem's files, so it only needs to start again.
/// Like an install, this must not lose text that only the window has. The server
/// saves and stops in `RunEvent::Exit`, as on Quit, which this restart goes through.
#[tauri::command]
pub(crate) async fn restart_to_finish(app: tauri::AppHandle) {
    // Uninstalled since the bar came up: Tandem would close and not come back.
    if !replaced::is_replaced() {
        log::warn!("Restart into the updated Tandem refused: no other program took its place");
        update_dialogs::show_nothing_to_restart_into_dialog(&app);
        return;
    }
    let Some(shutting_down) = claim(&app, "Restart into the updated Tandem") else {
        return;
    };
    let Some(_locked) = lock_or_abandon(&app, shutting_down, true).await else {
        return;
    };
    log::warn!("Restarting into the updated Tandem");
    app.restart();
}

/// What a check for updates comes to once Tandem has been updated already. The
/// window has its bar, so only a check the user asked for gets a dialog.
pub(crate) async fn offer_restart(app: &tauri::AppHandle, manual: bool) {
    if manual && update_dialogs::show_restart_to_finish_dialog(app) {
        restart_to_finish(app.clone()).await;
    }
}

/// Lock the window, or give the update up if it holds text that stopping the server
/// now would lose. Bind what it returns to the end: as long as it lives, the window
/// stays locked and the server is not respawned. It unlocks first.
///
/// The server may have crashed while the guard was held, during the download for
/// example (the #1809 handler deferred it). What it had received but not saved then
/// exists only in the window. So give up and restart the server, which gets the
/// text back from the window (#2837). The window's own answer can't rule this out:
/// "the server has it" says nothing about a server that died since. Taking the flag
/// matters after this too: when an install fails, the server stays stopped on
/// purpose (an installer may be mid-write over the binary), and a stale flag must
/// not quietly reverse that.
pub(crate) async fn lock_or_abandon(
    app: &tauri::AppHandle,
    shutting_down: ShuttingDownGuard,
    restart_only: bool,
) -> Option<(LockedWindow, ShuttingDownGuard)> {
    let window = lock(app, restart_only).await;
    let crashed = sidecar::take_deferred_crash();
    if sidecar::is_exiting() || crashed || window.holds_text() {
        drop(shutting_down);
        abandon(app, window, crashed);
        return None;
    }
    Some((window, shutting_down))
}

/// Give the install up after the download: the user quit meanwhile, the server
/// crashed during the download, it did not get everything the window holds, or
/// raw Markdown edits were begun meanwhile. In all but the first case installing
/// would lose text that only the window has. A crashed server is restarted; one that is up is left alone.
///
/// Call after releasing `SIDECAR_SHUTTING_DOWN`, or the restart is declined.
fn abandon(app: &tauri::AppHandle, window: LockedWindow, crashed: bool) {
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

    /// The body of `signature` in `src`, and where a string that is in it once stands.
    fn places_in<'a>(src: &'a str, signature: &str) -> impl Fn(&str) -> usize + 'a {
        let rest = &src[src.find(signature).expect("the function")..];
        let body = &rest[..rest.find("\n}\n").expect("its end")];
        move |needle| {
            assert_eq!(body.matches(needle).count(), 1, "exactly one `{needle}`");
            body.find(needle).unwrap()
        }
    }

    /// The order IS the fix: locked after the download (a long download must not
    /// lock anyone out) and before the server stops, and held until the end.
    #[test]
    fn perform_install_locks_the_window_between_download_and_stop() {
        let at = places_in(include_str!("lib.rs"), "async fn perform_install(");
        let order = [
            at("= update_window::claim_install(app, version) else {"),
            at(".download("),
            // Named, as a bare `_` would unlock at once.
            at("let Some(_locked) = update_window::lock_or_abandon(app, _shutting_down, false).await"),
            at("match stop_sidecar_gracefully("),
            at("match update.install(bytes)"),
        ];
        assert!(order.is_sorted(), "{order:?}");
        assert!(!include_str!("lib.rs").contains("drop(_locked)"), "locked until the end");
    }

    /// A bare restart would lose what only the window has.
    #[test]
    fn restart_to_finish_locks_the_window_before_it_restarts() {
        let at = places_in(include_str!("update_window.rs"), "async fn restart_to_finish(");
        let locked = at("let Some(_locked) = lock_or_abandon(&app, shutting_down, true)");
        let replaced = at("if !replaced::is_replaced()");
        assert!([replaced, at("= claim(&app,"), locked, at("app.restart()")].is_sorted());
    }

    /// Whatever the window answered: a dead server's "I have it" is worth nothing.
    /// And the server is only restarted once the guard is gone.
    #[test]
    fn a_crash_gives_the_update_up_after_the_guard_is_dropped() {
        let at = places_in(include_str!("update_window.rs"), "async fn lock_or_abandon(");
        let order = [
            at("lock(app, restart_only).await"),
            at("sidecar::take_deferred_crash()"),
            at("if sidecar::is_exiting() || crashed || window.holds_text() {"),
            at("drop(shutting_down);"),
            at("abandon(app, window, crashed);"),
            at("Some((window, shutting_down))"),
        ];
        assert!(order.is_sorted(), "{order:?}");
    }
}
