//! Quit asks first when the window holds changes that exist nowhere else.
//!
//! Text typed while the server is out of reach is only in the window. The
//! browser's own "leave this page?" question never fires when the app exits, so
//! the window reports here what quitting would lose (`src/client/hooks/quit-risk.svelte.ts`),
//! and every quit the app can stop goes through [`request_quit`]. The window is
//! not asked at that moment, so one that hangs cannot block Quit.
//!
//! Not covered: quits that never reach us (the macOS Dock's Quit, logging off,
//! a killed app), and a server that hangs with its connection still open.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

use crate::sidecar;

/// The macOS app menu's Quit (Cmd+Q). The predefined one ends the process
/// without telling the app.
#[cfg(target_os = "macos")]
pub(crate) const MENU_APP_QUIT: &str = "app-quit";

const QUIT_ANYWAY: &str = "Quit anyway";
const RESTART_SERVER: &str = "Restart server";

/// What quitting now would lose, as the window last reported it.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
pub(crate) struct QuitRisk {
    /// Changes the server does not have, or had not saved when it went away.
    unsent: bool,
    /// The server is back, and is still being handed what the window kept.
    saving: bool,
    /// Raw Markdown edits not applied to the document.
    drafts: bool,
}

static RISK: Mutex<QuitRisk> = Mutex::new(QuitRisk { unsent: false, saving: false, drafts: false });
static ASKING: AtomicBool = AtomicBool::new(false);

/// Frees [`ASKING`] even when the dialog is dropped without an answer: a stuck
/// flag would leave the app without a way to quit.
struct Asking;

impl Drop for Asking {
    fn drop(&mut self) {
        ASKING.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) fn set_quit_risk(risk: QuitRisk) {
    *RISK.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = risk;
}

/// Whether raw Markdown edits are not applied to their document yet. An update
/// restarts the app and would lose them as Quit does (#2873).
pub(crate) fn holds_drafts() -> bool {
    RISK.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).drafts
}

#[derive(Debug, PartialEq)]
struct Question {
    text: String,
    offer_restart: bool,
}

/// What to ask, or `None` to quit at once. `can_restart` is false while an
/// update installs or a restart is already running: another is declined then.
fn question(risk: QuitRisk, can_restart: bool) -> Option<Question> {
    let mut parts = Vec::new();
    if risk.unsent {
        parts.push("Tandem can't reach its server, so your latest changes aren't saved yet.");
        if can_restart {
            parts.push("Restart the server to keep your text and new comments.");
        }
    } else if risk.saving {
        parts.push("Tandem is still saving your latest changes. This usually takes a few seconds.");
    }
    if risk.drafts {
        parts.push("Your raw Markdown changes aren't applied to the document yet.");
    }
    if parts.is_empty() {
        return None;
    }
    parts.push("Quitting now loses them.");
    Some(Question { text: parts.join(" "), offer_restart: risk.unsent && can_restart })
}

/// Quit, or ask first. Returns whether the app is exiting now.
pub(crate) fn request_quit(app: &tauri::AppHandle) -> bool {
    let risk = *RISK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let can_restart =
        sidecar::spawn_allowed() && !sidecar::RESTART_IN_PROGRESS.load(Ordering::Acquire);
    let Some(question) = question(risk, can_restart) else {
        app.exit(0);
        return true;
    };
    crate::show_main_window_for_user(app);
    if ASKING.swap(true, Ordering::AcqRel) {
        return false;
    }
    let asking = Asking;
    log::warn!("Quit: the window holds unsaved changes, asking first ({risk:?})");
    let builder = app
        .dialog()
        .message(question.text)
        .title("Quit Tandem?")
        .kind(MessageDialogKind::Warning)
        // Enter answers the first button, Esc and the title bar's X the last.
        // Only the middle one may lose anything.
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            if question.offer_restart { RESTART_SERVER } else { "Go back" }.into(),
            QUIT_ANYWAY.into(),
            "Cancel".into(),
        ));
    let handle = app.clone();
    crate::attach_main_window_or_warn(app, builder, "request_quit").show_with_result(
        move |answer| {
            let _asking = asking;
            match answer {
                MessageDialogResult::Custom(label) if label == QUIT_ANYWAY => {
                    log::warn!("Quit: the user chose to quit without the unsaved changes");
                    handle.exit(0);
                }
                // The window hands over what it holds once the server is back.
                MessageDialogResult::Custom(label) if label == RESTART_SERVER => {
                    sidecar::restart_sidecar(handle);
                }
                _ => {}
            }
        },
    );
    false
}

/// Tauri's default menu, with a Quit that goes through [`request_quit`]. Should
/// that fail, Tauri's own stays: its Quit works, but never asks.
#[cfg(target_os = "macos")]
pub(crate) fn install_app_menu(app: &tauri::AppHandle) {
    if let Err(e) = try_install_app_menu(app) {
        log::error!("Failed to install the app menu: {e}");
    }
}

#[cfg(target_os = "macos")]
fn try_install_app_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};

    let menu = Menu::default(app)?;
    let items = menu.items()?;
    if let Some(app_menu) = items.first().and_then(|item| item.as_submenu()) {
        // Tauri puts Quit last in the app's own menu.
        if let Some(last) = app_menu.items()?.len().checked_sub(1) {
            app_menu.remove_at(last)?;
        }
        let label = format!("Quit {}", app.package_info().name);
        app_menu.append(&MenuItem::with_id(app, MENU_APP_QUIT, label, true, Some("Cmd+Q"))?)?;
    }
    app.set_menu(menu)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: QuitRisk = QuitRisk { unsent: false, saving: false, drafts: false };

    #[test]
    fn quits_at_once_when_nothing_would_be_lost() {
        assert_eq!(question(NONE, true), None);
        assert_eq!(question(NONE, false), None);
    }

    #[test]
    fn offers_a_restart_only_when_it_would_help_and_can_happen() {
        let unsent = QuitRisk { unsent: true, ..NONE };
        assert!(question(unsent, true).unwrap().offer_restart);
        let updating = question(unsent, false).unwrap();
        assert!(!updating.offer_restart && !updating.text.contains("Restart"));
        assert!(!question(QuitRisk { saving: true, ..NONE }, true).unwrap().offer_restart);
        assert!(!question(QuitRisk { drafts: true, ..NONE }, true).unwrap().offer_restart);
    }

    #[test]
    fn names_everything_that_would_be_lost() {
        let both = question(QuitRisk { unsent: true, drafts: true, ..NONE }, true).unwrap();
        assert!(both.text.contains("latest changes") && both.text.contains("raw Markdown"));
    }

    #[test]
    fn a_dropped_dialog_does_not_block_the_next_quit() {
        ASKING.store(true, Ordering::Release);
        drop(Asking);
        assert!(!ASKING.load(Ordering::Acquire));
    }

    /// Compiled on a Mac only, and nothing there would fail without them.
    #[test]
    fn the_mac_app_menu_is_wired_up() {
        assert!(include_str!("lib.rs").contains("quit_guard::install_app_menu(app.handle());"));
        assert!(include_str!("context_menu.rs").contains("if id == crate::quit_guard::MENU_APP_QUIT {"));
    }

    /// A quit that skips `request_quit` loses unsaved changes without a word.
    /// `std::process::exit` is not one: it is the command-line uninstall.
    #[test]
    fn nothing_else_exits_the_app() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut checked = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|ext| ext != "rs") || path.ends_with("quit_guard.rs") {
                continue;
            }
            let src = std::fs::read_to_string(&path).unwrap();
            // Without the comments.
            for line in src.lines().filter_map(|line| line.split("//").next()) {
                let exits = line.replace("process.exit(", "").contains(".exit(")
                    || line.contains("PredefinedMenuItem::quit(");
                assert!(!exits, "{}: {line}", path.display());
            }
            checked += 1;
        }
        assert!(checked > 10);
    }
}
