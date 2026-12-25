//! What a failed server start says about the port: who holds it, and what the
//! user can do. The server says who is in the way before it gives up
//! (`src/server/port-reclaim.ts`); when it did not get that far, `sidecar.rs`'s
//! `describe_port_holder` looks.

use std::sync::Mutex;

use crate::sidecar::{describe_port_holder, MCP_PORT, WS_PORT};

/// What is holding one of the sidecar's ports. Tandem ends only a leftover
/// Tandem, inside the server, so no variant here is ever ended by a retry.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) enum PortHolder {
    /// A live process we can name.
    Listener { port: u16, pid: u32, name: Option<String> },
    /// A live process holds the port, but it cannot be named: Windows reported
    /// its PID as 0 (#2343), or this is macOS or Linux and the server did not
    /// say. Not `Lingering`: something IS using the port, and it will not free
    /// itself.
    HiddenListener { port: u16 },
    /// Windows TIME_WAIT: the old sidecar is gone, so there is no owning
    /// process, but the OS hasn't released the port yet. Nothing to close;
    /// the retry works only because time passed.
    Lingering { port: u16 },
}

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

    /// The program the user has to close, or `None` when waiting is enough.
    fn to_close(&self) -> Option<String> {
        match self {
            // "Close another Tandem" would read as one more Tandem.
            PortHolder::Listener { pid, name, .. } => Some(
                describe_process(*pid, name.as_deref()).replacen("another Tandem", "the other Tandem", 1),
            ),
            PortHolder::HiddenListener { port } => Some(format!("the program using port {port}")),
            PortHolder::Lingering { .. } => None,
        }
    }
}

/// Shared by `PortHolder::message` and `PortHolder::to_close` so the two can't
/// describe the same process differently.
fn describe_process(pid: u32, name: Option<&str>) -> String {
    match name {
        Some(n) => format!("{n} (PID {pid})"),
        None => format!("PID {pid}"),
    }
}

/// Starts the line on which the server lists the holders. Keep in sync with
/// `PORT_HELD_PREFIX` in `src/server/port-reclaim.ts` (pinned by a test below).
const PORT_HELD_PREFIX: &str = "[Tandem] PORT_HELD ";

/// What `start_sidecar` returns when the server stopped at a held port.
pub(crate) const PORT_HELD_ERROR: &str = "A port Tandem needs is in use.";

/// The holders the latest server start reported before it gave up. Empty when
/// it did not stop for that reason.
static REPORTED: Mutex<Vec<PortHolder>> = Mutex::new(Vec::new());

fn reported() -> std::sync::MutexGuard<'static, Vec<PortHolder>> {
    REPORTED.lock().unwrap_or_else(|p| p.into_inner())
}

/// Forget the last start's report. Every spawn calls it, so a program the user
/// has closed since is not named again.
pub(crate) fn clear_reported_holders() {
    reported().clear();
}

pub(crate) fn reported_holders() -> Vec<PortHolder> {
    reported().clone()
}

/// Remember the holders when `line` is the server's report. Any other line, or
/// one that does not parse, changes nothing.
pub(crate) fn record_reported_holders(line: &str) {
    let holders = parse_port_held_line(line);
    if !holders.is_empty() {
        *reported() = holders;
    }
}

fn parse_port_held_line(line: &str) -> Vec<PortHolder> {
    #[derive(serde::Deserialize)]
    struct Held {
        port: u16,
        pid: Option<u32>,
        name: Option<String>,
    }
    let Some(json) = line.trim().strip_prefix(PORT_HELD_PREFIX) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Held>>(json)
        .unwrap_or_default()
        .into_iter()
        .map(|Held { port, pid, name }| match pid {
            Some(pid) => PortHolder::Listener { port, pid, name },
            None => PortHolder::HiddenListener { port },
        })
        .collect()
}

/// How long `look_up_port_holder` waits for `describe_port_holder`'s
/// `netstat`/`tasklist` calls before giving up and showing the generic
/// message. Unlike the deadlines above, this isn't coupled to another
/// timeout elsewhere — it only bounds a best-effort diagnostic on the
/// terminal failure dialog, so a wedged lookup fails toward "less detail",
/// never toward blocking the dialog itself.
#[cfg(target_os = "windows")]
const PORT_HOLDER_LOOKUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Who holds the ports, for the error dialog: what the server reported, or else
/// a lookup, off the reactor and bounded.
///
/// Two guards, both load-bearing on Windows: `spawn_blocking` because
/// `describe_port_holder` runs external processes synchronously, and a
/// timeout because it runs them with no deadline of their own. A wedged
/// `netstat` (huge connection table, a misbehaving NDIS/LSP filter) must not
/// stop the user from getting a dialog at all — a generic message beats
/// silence on the one path whose entire job is to tell the user something
/// went wrong. On other platforms `describe_port_holder` only tries to bind two
/// loopback ports, so the async/timeout machinery would only add ceremony
/// around a function that can't block or panic.
#[cfg(not(target_os = "windows"))]
async fn look_up_port_holder() -> Option<PortHolder> {
    describe_port_holder(&[WS_PORT, MCP_PORT])
}

#[cfg(target_os = "windows")]
async fn look_up_port_holder() -> Option<PortHolder> {
    let lookup = tauri::async_runtime::spawn_blocking(|| describe_port_holder(&[WS_PORT, MCP_PORT]));
    match tokio::time::timeout(PORT_HOLDER_LOOKUP_TIMEOUT, lookup).await {
        Ok(Ok(holder)) => holder,
        Ok(Err(e)) => {
            log::debug!("Port-holder lookup panicked: {e}");
            None
        }
        Err(_) => {
            log::warn!("Port-holder lookup timed out — showing the generic message");
            None
        }
    }
}

pub(crate) async fn port_holders_for_dialog() -> Vec<PortHolder> {
    let reported = reported_holders();
    if !reported.is_empty() {
        return reported;
    }
    look_up_port_holder().await.into_iter().collect()
}

/// The text of `lib.rs`'s `show_server_error_dialog`, apart from it so tests can
/// read it.
pub(crate) fn server_error_message(error: &str, holders: &[PortHolder], allow_retry: bool) -> String {
    let mut message = format!("Tandem's server failed to start.\n\nError: {error}\n\n");
    if holders.is_empty() {
        message.push_str(&format!(
            "Ports {WS_PORT} and {MCP_PORT} must be free for Tandem's server to start."
        ));
    } else {
        let lines: Vec<String> = holders.iter().map(PortHolder::message).collect();
        message.push_str(&lines.join("\n"));
    }

    // One program can hold both ports: name it once.
    let mut to_close: Vec<String> = Vec::new();
    for program in holders.iter().filter_map(PortHolder::to_close) {
        if !to_close.contains(&program) {
            to_close.push(program);
        }
    }
    let close = to_close.join(" and ");

    message.push_str("\n\n");
    match (allow_retry, close.is_empty()) {
        (true, false) => message.push_str(&format!(
            "Tandem does not close other programs, because they may hold unsaved work. \
             Close {close}, then choose Retry Server Start. This can take up to two minutes."
        )),
        // A leftover connection is a Windows state (TIME_WAIT); off Windows no
        // holder means the ports are free now, so there is no port to talk about.
        (true, true) if cfg!(target_os = "windows") => message.push_str(
            "Retry Server Start will try again, which usually succeeds once Windows \
             has released the port. This can take up to two minutes.",
        ),
        (true, true) => message
            .push_str("Retry Server Start will try again. This can take up to two minutes."),
        (false, false) => message.push_str(&format!(
            "Close {close}, then use Settings \u{2192} Server \u{2192} Restart server to try again."
        )),
        (false, true) => message.push_str(
            "Close this dialog, then use Settings \u{2192} Server \u{2192} Restart server \
             to try again.",
        ),
    }
    message
}

#[cfg(test)]
mod server_error_message_tests {
    use super::*;

    fn python(port: u16) -> PortHolder {
        PortHolder::Listener { port, pid: 42, name: Some("python.exe".into()) }
    }

    #[test]
    fn a_taken_port_is_named_with_what_to_do_about_it() {
        let holder = PortHolder::HiddenListener { port: 3479 };
        let message = server_error_message("boom", &[holder], true);
        assert!(message.contains("Port 3479 is in use by another program."), "{message}");
        assert!(message.contains("Close the program using port 3479"), "{message}");
        assert!(!message.contains("3478"), "only the taken port: {message}");
    }

    #[test]
    fn every_holder_is_named_and_none_is_threatened() {
        let ruby = PortHolder::Listener { port: 3479, pid: 43, name: Some("ruby.exe".into()) };
        for allow_retry in [true, false] {
            let message = server_error_message("boom", &[python(3478), ruby.clone()], allow_retry);
            for part in ["Port 3478", "Port 3479", "Close python.exe (PID 42) and ruby.exe (PID 43)"] {
                assert!(message.contains(part), "{part} missing: {message}");
            }
            assert!(!message.contains("will try to end"), "{message}");
        }
    }

    #[test]
    fn a_program_on_both_ports_is_to_be_closed_once() {
        let message = server_error_message("boom", &[python(3478), python(3479)], true);
        assert!(message.contains("Close python.exe (PID 42), then"), "{message}");

        let ruby = PortHolder::Listener { port: 3478, pid: 43, name: Some("ruby.exe".into()) };
        let message = server_error_message("boom", &[python(3478), ruby, python(3479)], true);
        assert!(message.contains("Close python.exe (PID 42) and ruby.exe (PID 43), then"), "{message}");
    }

    #[test]
    fn another_tandem_is_the_other_one_to_close() {
        let tandem = PortHolder::Listener { port: 3478, pid: 7, name: Some("another Tandem".into()) };
        let message = server_error_message("boom", &[tandem], true);
        assert!(message.contains("held by another Tandem (PID 7)."), "{message}");
        assert!(message.contains("Close the other Tandem (PID 7), then"), "{message}");
    }

    /// The dialog is shared by three systems; only one of them is Windows.
    #[test]
    fn windows_is_mentioned_only_on_windows() {
        for holders in [vec![], vec![PortHolder::HiddenListener { port: 3479 }]] {
            for allow_retry in [true, false] {
                let message = server_error_message("boom", &holders, allow_retry);
                if !cfg!(target_os = "windows") {
                    assert!(!message.contains("Windows"), "{message}");
                }
            }
        }
        if cfg!(target_os = "windows") {
            assert!(server_error_message("boom", &[], true).contains("once Windows"));
        }
    }

    #[test]
    fn the_servers_report_is_read() {
        let line = format!(
            r#"{PORT_HELD_PREFIX}[{{"port":3478,"pid":42,"name":"python.exe"}},{{"port":3479,"pid":null,"name":null}}]"#
        );
        let expected = vec![python(3478), PortHolder::HiddenListener { port: 3479 }];
        assert_eq!(parse_port_held_line(&line), expected);
        assert_eq!(parse_port_held_line(&format!("{line}\r\n")), expected);
        for other in ["", "[Tandem] ready", "[Tandem] PORT_HELD ", "[Tandem] PORT_HELD {\"port\":1}"] {
            assert_eq!(parse_port_held_line(other), vec![], "{other}");
        }
    }

    #[test]
    fn a_report_lasts_until_the_next_start() {
        clear_reported_holders();
        record_reported_holders(&format!(r#"{PORT_HELD_PREFIX}[{{"port":3479,"pid":null,"name":null}}]"#));
        record_reported_holders("[Tandem] some later line");
        assert_eq!(reported_holders(), vec![PortHolder::HiddenListener { port: 3479 }]);
        clear_reported_holders();
        assert_eq!(reported_holders(), vec![]);
    }

    /// The other half of the wire format lives in the server.
    #[test]
    fn the_prefix_matches_the_servers() {
        let server = include_str!("../../src/server/port-reclaim.ts");
        assert!(server.contains(&format!("PORT_HELD_PREFIX = \"{PORT_HELD_PREFIX}\"")));
    }
}
