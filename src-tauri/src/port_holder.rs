//! What a failed server start says about the port: who holds it, and what a
//! retry will do. `sidecar.rs`'s `describe_port_holder` finds the holder.

use crate::sidecar::{MCP_PORT, WS_PORT};

/// What is holding one of the sidecar's ports, and whether the retry can do
/// anything about it. An enum rather than a `{ message, killable_process }`
/// struct deliberately: those two fields were only ever kept in sync by both
/// return sites of `describe_port_holder` being written carefully by hand —
/// nothing stopped a future construction site from naming a process in
/// `message` while leaving `killable_process` `None`, which is exactly the
/// kind of contradictory-dialog bug this type exists to prevent. With the
/// population as the only source of truth, `message()` and
/// `killable_process()` below derive both user-facing strings from the same
/// value, so that drift is unrepresentable rather than merely avoided.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) enum PortHolder {
    /// A live process we can name and that a retry would terminate.
    Listener { port: u16, pid: u32, name: Option<String> },
    /// A live process holds the port, but it can be neither named nor ended:
    /// Windows reported its PID as 0 (#2343), or this is macOS or Linux, where
    /// Tandem only checks that the port is taken. Not `Lingering`: something IS
    /// using the port, and the retry will not free it on its own.
    HiddenListener { port: u16 },
    /// Windows TIME_WAIT: the old sidecar is gone, so there is no owning
    /// process, but the OS hasn't released the port yet. Nothing to kill;
    /// the retry works only because time passed.
    Lingering { port: u16 },
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
impl PortHolder {
    /// User-facing sentence, already hedged. Never logged or emitted — it goes
    /// straight into the native dialog.
    pub(crate) fn message(&self) -> String {
        match self {
            PortHolder::Listener { port, pid, name } => {
                format!("Port {port} appears to be held by {}.", describe_process(*pid, name.as_deref()))
            }
            PortHolder::HiddenListener { port } => {
                let who = if cfg!(target_os = "windows") {
                    " Windows did not say which one."
                } else {
                    ""
                };
                format!("Port {port} is in use by another program.{who}")
            }
            PortHolder::Lingering { port } => format!(
                "Port {port} is still tied up by a connection from a previous run \
                 (Windows releases these after a short delay)."
            ),
        }
    }

    /// A description of the process a retry would terminate, or `None` when
    /// there is nothing a retry can end: `Lingering` has no process, and
    /// `HiddenListener`'s process cannot be identified.
    pub(crate) fn killable_process(&self) -> Option<String> {
        match self {
            PortHolder::Listener { pid, name, .. } => Some(describe_process(*pid, name.as_deref())),
            PortHolder::HiddenListener { .. } | PortHolder::Lingering { .. } => None,
        }
    }
}

/// Shared by `PortHolder::message` and `PortHolder::killable_process` so the
/// two can't describe the same process differently.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn describe_process(pid: u32, name: Option<&str>) -> String {
    match name {
        Some(n) => format!("{n} (PID {pid})"),
        None => format!("PID {pid}"),
    }
}

/// The text of `lib.rs`'s `show_server_error_dialog`, apart from it so tests can
/// read it.
pub(crate) fn server_error_message(error: &str, holder: Option<&PortHolder>, allow_retry: bool) -> String {
    let mut message = format!("Tandem's server failed to start.\n\nError: {error}\n\n");
    match holder {
        Some(h) => message.push_str(&h.message()),
        None => message.push_str(&format!(
            "Ports {WS_PORT} and {MCP_PORT} must be free for Tandem's server to start."
        )),
    }
    if allow_retry {
        // Say what the retry will actually DO. When we have identified a live
        // process, retrying attempts to terminate it — "free the port" does
        // not read as "end node.exe, discarding its unsaved state" to a
        // non-technical user, and the likeliest collision in this codebase's
        // own workflow is a dev server the user cares about. "Attempts" rather
        // than a flat promise: by the time this dialog shows, `start_sidecar`
        // has already run `freePort()` against this same holder up to
        // MAX_RESTARTS+1 times without success, so a holder that survived all
        // of those (elevated/protected, or something that respawns) may well
        // survive one more — don't claim certainty the mechanism hasn't earned.
        // When the port is merely in TIME_WAIT there is nothing to kill and
        // the retry works only because time passed; promising to "free the
        // port" there would be a lie.
        // A listener Windows hides the owner of (#2343) is still running, so
        // neither "will try to end" nor "once Windows has released the port"
        // is true of it: only the user can close it.
        let hidden_port = match holder {
            Some(PortHolder::HiddenListener { port }) => Some(*port),
            _ => None,
        };
        match (holder.and_then(|h| h.killable_process()), hidden_port) {
            (Some(proc), _) => message.push_str(&format!(
                "\n\nRetry Server Start will try to end {proc} and start Tandem's server again. \
                 This can take up to two minutes."
            )),
            (None, Some(port)) => message.push_str(&format!(
                "\n\nClose the program using port {port}, then choose Retry Server Start. \
                 This can take up to two minutes."
            )),
            // Lingering is a Windows state (TIME_WAIT); off Windows no holder
            // means the ports are free now, so there is no port to talk about.
            (None, None) if cfg!(target_os = "windows") => message.push_str(
                "\n\nRetry Server Start will try again, which usually succeeds once Windows \
                 has released the port. This can take up to two minutes.",
            ),
            (None, None) => message.push_str(
                "\n\nRetry Server Start will try again. This can take up to two minutes.",
            ),
        }
    } else {
        message.push_str(
            "\n\nClose this dialog, then use Settings \u{2192} Server \u{2192} Restart server \
             to try again.",
        );
    }
    message
}

#[cfg(test)]
mod server_error_message_tests {
    use super::*;

    #[test]
    fn a_taken_port_is_named_with_what_to_do_about_it() {
        let holder = PortHolder::HiddenListener { port: 3479 };
        let message = server_error_message("boom", Some(&holder), true);
        assert!(message.contains("Port 3479 is in use by another program."), "{message}");
        assert!(message.contains("Close the program using port 3479"), "{message}");
        assert!(!message.contains("3478"), "only the taken port: {message}");
    }

    /// The dialog is shared by three systems; only one of them is Windows.
    #[test]
    fn windows_is_mentioned_only_on_windows() {
        let holder = PortHolder::HiddenListener { port: 3479 };
        for holder in [None, Some(&holder)] {
            for allow_retry in [true, false] {
                let message = server_error_message("boom", holder, allow_retry);
                if !cfg!(target_os = "windows") {
                    assert!(!message.contains("Windows"), "{message}");
                }
            }
        }
        if cfg!(target_os = "windows") {
            assert!(server_error_message("boom", None, true).contains("once Windows"));
        }
    }
}
