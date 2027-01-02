//! The updater's native dialogs, moved verbatim out of `lib.rs` (#2687, to
//! keep that file under its size ceiling), plus #2687's own below-floor
//! dialog. Callers are `check_for_update`, `install_update` and
//! `perform_install` in `lib.rs`, and `os_floor::refuse_if_below_macos_floor`.

use tauri::utils::{config::BundleType, platform::bundle_type};

use crate::available_update::package_manager::{by_hand, ByHand};
use crate::{attach_main_window_or_warn, WithheldReason};

const DOWNLOAD_PAGE: &str = "tandem.ink/download";

/// Prompt the user to install an available update. Returns true if they accept.
/// This is intentionally a sync `fn`, NOT `async fn` — `blocking_show()` blocks
/// the calling thread waiting for the OS dialog. This is safe because:
/// 1. Tauri uses a multi-threaded Tokio runtime (default)
/// 2. This is only called from spawned async tasks, never the main thread
///
/// Do NOT make this async — `blocking_show()` on an async runtime thread will deadlock.
pub(crate) fn show_update_available_dialog(app: &tauri::AppHandle, version: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(format!(
            "Tandem v{version} is available.\n\n\
             Would you like to update now? The application will restart after installing."
        ))
        .title("Update Available")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancel);
    builder = attach_main_window_or_warn(app, builder, "show_update_available_dialog");
    builder.blocking_show()
}

fn update_by_hand_text(version: &str, by_hand: &ByHand) -> String {
    let how = match by_hand.command {
        Some(command) => format!("Update it in your system's software updates, or in a terminal:\n\n{command}"),
        None => "Your package manager looks after this copy. Update it there.".to_string(),
    };
    format!("Tandem v{version} is available.\n\n{how}\n\nYou can also download it from {DOWNLOAD_PAGE}.")
}

/// If a package manager looks after Tandem, say how to update, and return true: the
/// app must not install then.
pub(crate) fn show_update_by_hand_instead(app: &tauri::AppHandle, version: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let Some(by_hand) = by_hand(app) else {
        return false;
    };
    let mut builder = app
        .dialog()
        .message(update_by_hand_text(version, &by_hand))
        .title("Update Available")
        .kind(MessageDialogKind::Info);
    builder = attach_main_window_or_warn(app, builder, "show_update_by_hand_instead");
    builder.show(|_| {});
    true
}

/// A package manager has updated Tandem while it runs. True for "Restart Now".
pub(crate) fn show_restart_to_finish_dialog(app: &tauri::AppHandle) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message("Tandem was updated. Restart it to finish.")
        .title("Update Installed")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom("Restart Now".into(), "Later".into()));
    builder = attach_main_window_or_warn(app, builder, "show_restart_to_finish_dialog");
    builder.blocking_show()
}

/// "Restart now" after Tandem was uninstalled while it runs.
pub(crate) fn show_nothing_to_restart_into_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(format!(
            "Tandem's program is no longer on this computer, so it can't start again once it \
             closes. This window still works: save what you need first. You can install Tandem \
             again from {DOWNLOAD_PAGE}."
        ))
        .title("Tandem Can't Restart")
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_nothing_to_restart_into_dialog");
    builder.show(|_| {});
}

/// Inform the user they're on the latest version (manual check feedback).
fn show_up_to_date_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(format!(
            "You're running the latest version of Tandem (v{}).",
            env!("CARGO_PKG_VERSION")
        ))
        .title("No Updates Available")
        .kind(MessageDialogKind::Info);
    builder = attach_main_window_or_warn(app, builder, "show_up_to_date_dialog");
    builder.show(|_| {});
}

/// Tell the user their install click landed on an install that is already
/// running.
///
/// A dialog rather than a bare log or an `Err`, for the reason
/// `RestartGate::try_acquire`'s decline states: the user's explicit click — the
/// banner CTA, or OK on the tray's "install this update" prompt — would
/// otherwise produce nothing at all on screen. Returning `Err` from
/// `install_update` is not a substitute: `useUpdaterBanner.svelte.ts`'s `catch`
/// only `console.warn`s, so the WebView half has no user-visible surface either.
pub(crate) fn show_update_in_progress_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(
            "An update is already being installed.\n\n\
             Wait for it to finish — Tandem restarts on its own when it is done.",
        )
        .title("Update In Progress")
        .kind(MessageDialogKind::Info);
    builder = attach_main_window_or_warn(app, builder, "show_update_in_progress_dialog");
    builder.show(|_| {});
}

/// Show an error dialog for a failed update check or a failed install.
///
/// `lead` is the first sentence, because the two are different failures and one
/// fixed lead misattributes the other: "Could not check for updates" on the
/// download or install arm sends the user to look at their connection when the
/// update was already found and fetched. The rest of the copy — the verbatim
/// error and the retry advice — is shared.
pub(crate) fn show_update_error_dialog(app: &tauri::AppHandle, lead: &str, error: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(format!(
            "{lead}\n\n\
             Error: {error}\n\n\
             Please try again later or check your internet connection."
        ))
        .title("Update Error")
        .kind(MessageDialogKind::Error);
    builder = attach_main_window_or_warn(app, builder, "show_update_error_dialog");
    builder.show(|_| {});
}

/// The failed-install arm leaves the server stopped on purpose.
const SERVER_STOPPED_HINT: &str =
    "Tandem's server is stopped. To start it again, choose Settings, then Server, then Restart server.";

/// Fedora 45 refuses ours from `rpm`, which the updater runs, as it isn't signed;
/// `dnf` takes it. The updater drops what `rpm` says, and its error is the same
/// for a refusal, a canceled password, and a full disk. Hence "may".
fn rpm_hint() -> String {
    format!("Your system may refuse an update that has no signature. If so, download the .rpm from {DOWNLOAD_PAGE}, and install it with \"sudo dnf install ./\" and the file's name, or on openSUSE \"sudo zypper install ./\" and the name.")
}

/// What the dialog says when the install itself failed. `server_stopped` is false
/// when the server still answered after the kill; the warnings then say so.
pub(crate) fn install_failure_text(error: &str, server_stopped: bool, warnings: &[String]) -> String {
    let mut text = error.to_string();
    if bundle_type() == Some(BundleType::Rpm) {
        text.push_str(&format!("\n\n{}", rpm_hint()));
    }
    if server_stopped {
        text.push_str(&format!("\n\n{SERVER_STOPPED_HINT}"));
    }
    if !warnings.is_empty() {
        text.push_str(&format!("\n\nPre-install warnings:\n  - {}", warnings.join("\n  - ")));
    }
    text
}

/// `drafts`: raw Markdown edits would hold the next attempt back as well, so say it now.
fn update_postponed_text(drafts: bool) -> String {
    let mut text = String::from(
        "This window lost contact with Tandem's server, and going on with the update now \
         could lose changes that aren't saved yet.\n\n\
         Once the window is connected again, try the update again. If it stays \
         disconnected, choose Settings, then Server, then Restart server.",
    );
    if drafts {
        text.push_str(
            "\n\nA document also has raw Markdown changes that aren't applied yet. When the window \
             is connected again, save it or switch back to the formatted editor before you try \
             again.",
        );
    }
    text
}

/// The update was given up because only the window has some of the text (#2868):
/// the server crashed, or is out of reach. It may not come back by itself.
pub(crate) fn show_update_postponed_dialog(app: &tauri::AppHandle, drafts: bool) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(update_postponed_text(drafts))
        .title("Update Postponed")
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_update_postponed_dialog");
    builder.show(|_| {});
}

/// The update waits because raw Markdown edits exist only in the window (#2873).
pub(crate) fn show_update_waits_for_drafts_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(
            "A document has raw Markdown changes that aren't applied yet, and going on with \
             the update now would lose them.\n\n\
             Go to its tab and save it, or switch back to the formatted editor. Then try the \
             update again.",
        )
        .title("Update Postponed")
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_update_waits_for_drafts_dialog");
    builder.show(|_| {});
}

/// Tell the user no manifest is served for this device, and which of the two
/// reasons it is.
///
/// **Deliberately not `show_update_error_dialog`.** That one's surrounding prose
/// is fixed -- "Could not check for updates … Please try again later or check
/// your internet connection" -- so routing an entitlement decision through it
/// wraps the honest line in copy that misattributes it to a transient network
/// fault, and the state is not transient, so "try again later" is false. The
/// user then retries, checks their network, and files a support request about a
/// broken updater instead of acting on the licence line. The wording was settled
/// in #1819 and the two arms below stand as written; the misattribution is not a
/// wording question, so what must survive any later rewrite is that the two arms
/// say different things.
pub(crate) fn show_update_withheld_dialog(app: &tauri::AppHandle, reason: WithheldReason) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let (title, message) = reason.dialog_copy();
    let mut builder = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_update_withheld_dialog");
    builder.show(|_| {});
}

/// `(title, body)` for `show_update_window_ended_dialog` -- pure, so `cargo
/// test` reaches the copy without an `AppHandle`.
///
/// The body reports THIS DEVICE'S OWN VIEW, never a verdict. `expiresAt` is
/// read out of the locally stored license, so after the entitlement is extended
/// KV-side by hand (there is no renewal product, ADR-040 decision B6) the
/// Worker may still consider the device entitled while this flag says the
/// window ended. That is accepted rather than papered over: `SettingsLicenseTab`
/// already asserts the same thing from the same field, and the authoritative
/// detector is the Worker's `reason` (#1786), which is invisible through the
/// `Ok(None)` this branch fires on.
///
/// There is no renewal to offer (ADR-040, 2026-10-09, decisions A5 and B6):
/// every key Tandem issues includes all future updates, so an ended window
/// exists only on a key hand-signed with `--expires`, or means something went
/// wrong. The copy therefore sends the reader to support, not to a purchase.
///
/// No support-address literal lives here: `TANDEM_SUPPORT_EMAIL` lives once in
/// `src/shared/constants.ts`, and a native message dialog holds no link anyway
/// -- so the copy points at Settings -> License, which carries the clickable
/// one. That is a claim about the WebView, and it is true only because
/// `SettingsLicenseTab.svelte`'s `license-update-window-ended` warning holds a
/// `license-window-support-link` (review round 2, #1819: before a link existed
/// there, the tab offered a license HOLDER nothing but "Don't have one yet? Buy
/// a license", so this dialog completed a loop with no exit).
/// `tests/client/settings-license-tab.test.ts` pins that link, so deleting it
/// turns this sentence red rather than leaving it quietly false.
fn window_ended_copy(version: &str) -> (&'static str, String) {
    (
        "Update Window Ended",
        format!(
            "This device's license shows an update window that has ended, so new releases \
             may no longer be offered here.\n\n\
             Tandem v{version} keeps running forever — a license never stops working. \
             Licenses normally include all future updates, so if you didn't expect this, \
             contact support from Settings -> License."
        ),
    )
}

/// Tell a licensed user whose LOCAL update window has ended that this is why
/// the check found nothing -- instead of "You're running the latest version",
/// which is the same silent-starvation lie #1786 exists to detect, reached by a
/// different route (a lapsed entitlement arrives as a 204, i.e. `Ok(None)`).
fn show_update_window_ended_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let (title, message) = window_ended_copy(env!("CARGO_PKG_VERSION"));
    let mut builder = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_update_window_ended_dialog");
    builder.show(|_| {});
}

/// The answer to a check the user asked for that found nothing newer.
///
/// A lapsed entitlement arrives here too: the Worker answers 204 and the updater
/// reports "nothing newer". Telling that user "You're running the latest
/// version" is the same silent-starvation lie #1786 detects Worker-side, reached
/// by a different route -- so the LOCAL view names itself instead (#1819).
pub(crate) fn show_nothing_newer_dialog(app: &tauri::AppHandle, local_window_ended: bool) {
    if local_window_ended {
        show_update_window_ended_dialog(app);
    } else {
        show_up_to_date_dialog(app);
    }
}

/// Tell the user an update needs a newer macOS than this Mac runs (#2687).
/// The copy is `os_floor::copy`; only macOS ever refuses on the floor.
#[cfg(target_os = "macos")]
pub(crate) fn show_update_below_floor_dialog(app: &tauri::AppHandle, title: &str, message: String) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let mut builder = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning);
    builder = attach_main_window_or_warn(app, builder, "show_update_below_floor_dialog");
    builder.show(|_| {});
}

pub(crate) fn show_about_dialog(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::DialogExt;

    app.dialog()
        .message(format!(
            "Tandem v{}\n\nCollaborative AI-human document editor",
            env!("CARGO_PKG_VERSION")
        ))
        .title("About Tandem")
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_install_calls_the_server_stopped_only_when_it_is() {
        let warnings = ["Sidecar still responding".to_string()];
        assert!(install_failure_text("disk full", true, &[]).ends_with(SERVER_STOPPED_HINT));
        let running = install_failure_text("disk full", false, &warnings);
        assert!(!running.contains(SERVER_STOPPED_HINT) && running.contains(&warnings[0]));
    }

    #[test]
    fn a_postponed_update_names_raw_markdown_edits_only_when_there_are_some() {
        assert!(update_postponed_text(true).contains("raw Markdown"));
        assert!(!update_postponed_text(false).contains("raw Markdown"));
    }

    /// The ended-window copy must not be the up-to-date copy (#1819). A
    /// licensed device whose window has lapsed gets a 204, which the updater
    /// reports as `Ok(None)` -- and "You're running the latest version" is the
    /// exact silent starvation #1786 exists to detect, reached from a different
    /// direction.
    ///
    /// Asserted on substance, not phrasing: it must name the window, must point
    /// at the surface that holds the support link (Settings), must not claim the
    /// install is current, and must not tell anyone to renew -- there is no
    /// renewal product (ADR-040, 2026-10-09, decision B6).
    #[test]
    fn window_ended_copy_names_the_window_and_points_at_settings() {
        let (title, body) = window_ended_copy("9.9.9");
        assert_eq!(title, "Update Window Ended");
        assert!(
            body.to_lowercase().contains("update window"),
            "the body must name the update window, which is the whole diagnosis: {body}"
        );
        assert!(
            body.contains("Settings"),
            "a native dialog holds no link, so it must name the surface that holds one: {body}"
        );
        assert!(
            !body.to_lowercase().contains("renew"),
            "there is nothing to renew: every key includes all future updates: {body}"
        );
        assert!(
            !body.contains("latest version"),
            "this arm exists precisely because \"latest version\" is false here: {body}"
        );
        assert!(
            body.contains("9.9.9"),
            "the running version is what keeps working forever: {body}"
        );
        // Review round 2. This renders in a native message box, not a terminal,
        // so ASCII `--` shows up literally next to the real em dash the
        // neighbouring dialogs use (`show_update_in_progress_dialog`).
        // `Settings -> License` is a single hyphen-arrow and stays.
        assert!(
            !body.contains("--"),
            "user-facing dialog copy uses an em dash, never ASCII `--`: {body}"
        );
    }
}
