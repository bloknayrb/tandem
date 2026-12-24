//! The Node sidecar's process lifecycle (#987, #1088, #1236, #1416).
//!
//! **Extracted from `lib.rs` (Unit 11e).** A pure move: spawn, graceful stop,
//! hard kill, restart, the health/port polling that decides whether the child
//! is alive, the two spawn-env path resolvers, and the Windows port-holder
//! diagnostic that names what is squatting :3478/:3479 -- reproduced verbatim,
//! with `port_holder_tests`.
//!
//! **What deliberately did NOT come with it.** `SIDECAR_HEALTHY` and
//! `SIDECAR_GAVE_UP` read like sidecar state and are not: both are documented
//! as read and written ONLY under the `PendingOpens` mutex, their writers are
//! `promote_healthy_and_drain` / `clear_healthy_under_lock` /
//! `begin_start_attempt`, and `pending_opens_tests` is their test module.
//! Splitting a flag from the mutex that supplies its ordering proof is the
//! hazard `SIDECAR_GAVE_UP`'s own doc comment warns about. `await_sidecar_healthy`
//! polls one of them and belongs to the presence flow; `show_server_error_dialog`
//! shares `attach_main_window_or_warn` with every other dialog; `perform_install`
//! is a consumer of this module, not part of it. All are 11f's.
//!
//! **Privacy running downward is not name resolution, and the import block below
//! is the difference.** A private crate-root item IS visible here -- `sidecar`
//! is a descendant of the root -- but a bare path written in `lib.rs` does not
//! resolve in a child module, so all eleven crate-root names the moved bodies
//! call need naming explicitly. Two of those imports are invisible to a grep of
//! the moved text: `Emitter` and `Manager` are trait imports that `.emit(` and
//! the ten `.state()` calls need for method resolution, and their absence is an
//! `E0599` rather than an unresolved name.
//!
//! **`sidecar_job` is gated and the import must mirror it.** `mod sidecar_job;`
//! in `lib.rs` is itself `#[cfg(target_os = "windows")]`, so off Windows the
//! module does not exist at all and an ungated `use crate::sidecar_job;` is an
//! unconditional E0432 on macOS and Linux while compiling clean on a Windows dev
//! box. Unit 11c shipped exactly that and only CI caught it. `token_store` and
//! `sentry_reporting` are ungated modules with ungated call sites here, so they
//! come in plain. `run_system32_tool` already writes
//! `crate::system_paths::system32_exe` fully qualified and needs no import --
//! `system_paths` is Windows-gated too.
//!
//! **`#[tauri::command]` names are not module-qualified**, so `restart_sidecar`
//! stays `restart_sidecar` on the wire; the `generate_handler!` entry in
//! `lib.rs` becomes `sidecar::`-qualified, matching `pending_update::`,
//! `context_menu::`, `native_theme::` and `cowork_commands::`. Its `pub(crate)`
//! is not merely a privacy fix: tauri-macros emits the two helper macros with
//! `#[macro_export]` only when the fn's visibility is public or restricted, so a
//! private cross-module command leaves `sidecar::__cmd__restart_sidecar!`
//! unresolvable.
//!
//! **External guards.** `tests/docs/tauri-command-registration-claims.test.ts`
//! derives the handler list from the macro block and the definitions from disk,
//! so a wrong module qualification -- which compiles and silently kills the
//! command at runtime -- fails there. `url_constants_tests` stays in `lib.rs`
//! and imports `HEALTH_URL` / `HEALTH_TIMEOUT` / `WS_PORT` / `MCP_PORT` from
//! here: it pins the whole loopback-URL family, including `OPEN_URL` and the two
//! `LAUNCHER_*_URL`s that did not move, and moving it would have widened three
//! constants outside this cluster for a test's sake.

use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
use std::time::Duration;

use tauri::{Emitter, Manager};
use tauri_plugin_shell::ShellExt;

use crate::{
    begin_start_attempt, clear_healthy_under_lock, clear_startup_rejection, post_batch_for_app,
    promote_healthy_and_drain, report_pending_opens_with, strip_win_prefix,
    surface_startup_rejection, PendingOpens, RejectionBatch, LAUNCHER_DEFERRED,
};
use crate::{desktop_acp_token, sentry_reporting, token_store};
#[cfg(target_os = "windows")]
use crate::sidecar_job;
#[cfg(target_os = "linux")]
use crate::sidecar_anchor;

/// Built by `sidecar_url!` (lib.rs) from the same host and port the spawn site
/// exports, so it cannot drift from `MCP_PORT` / `SIDECAR_BIND_HOST` (#1825).
/// Must use 127.0.0.1, not `localhost` — `isHostAllowed` (api-routes.ts) narrowed
/// out the bare `localhost` hostname in #477 PR 2, so a `Host: localhost:3479`
/// request returns 403 Forbidden and the supervisor's health-poll times out.
pub(crate) const HEALTH_URL: &str = sidecar_url!("/health");

/// Graceful-shutdown endpoint on the sidecar (#1088). POSTing here triggers
/// the Node shutdown sequence (dirty-doc flush + session save) before exit.
/// Keep in sync with API_SHUTDOWN in src/shared/api-paths.ts.
const SHUTDOWN_URL: &str = sidecar_url!("/api/shutdown");

const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(200);
/// How long each `start_sidecar` attempt waits for `/health` before declaring
/// the sidecar dead.
///
/// This times a wait that HAPPENS INSIDE the sidecar: `waitForPort` in
/// `src/server/platform.ts` polls for the TCP port to release (15s default)
/// before Hocuspocus/MCP can bind and answer `/health`. So this constant must
/// stay comfortably above that one — at 15s each, a sidecar that legitimately
/// waited out a slow Windows TIME_WAIT release would be killed by its own
/// shell, which is the post-update failure this pairing exists to prevent.
///
/// It is NOT universal margin. The store-lock acquisition in
/// `src/server/index.ts` retries for up to a further 30s when a genuinely live
/// process holds `store.lock` (a stray `tandem start`, a second app-data dir).
/// That case is a different failure with its own deadline and its own error
/// message; we deliberately do not size this constant for it.
pub(crate) const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);
/// How long `wait_for_health_at` holds out for a `pid` before accepting a 2xx
/// that carries none (#1812 review).
///
/// A bounded degradation, not a loophole: the body must still be an old
/// Tandem's (`health_body_is_legacy_tandem`), and a *current* sidecar always
/// reports its pid, so only a Tandem that predates the identity check can reach
/// this arm, and a different CURRENT process still mismatches and is still rejected
/// for the full `HEALTH_TIMEOUT`. Without it, a Tauri shell paired with an
/// older Node `dist` — every developer's stale `target/debug/dist`, and any
/// release build whose two halves drifted — never starts at all: four attempts
/// of `HEALTH_TIMEOUT`, then a "Retry Server Start" dialog that retries into
/// the same wall.
///
/// Sized well under `HEALTH_TIMEOUT` so the identity check still gets the first
/// word, and well over `HEALTH_POLL_INTERVAL` so a slow-but-current sidecar
/// answering with its pid is never beaten to it by the grace.
pub(crate) const PIDLESS_HEALTH_GRACE: Duration = Duration::from_secs(5);
pub(crate) const HTTP_CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long to wait for the sidecar to exit after POST /api/shutdown before
/// hard-killing it. The Node shutdown's disk flush is 5s-bounded
/// (src/server/index.ts), so 6s covers the flush plus the session save in the
/// common case while keeping the restart button responsive (#1088).
pub(crate) const GRACEFUL_SHUTDOWN_DEADLINE_SECS: u64 = 6;
/// How long `perform_install` waits for the killed sidecar to stop answering
/// `/health` before starting the update download/install anyway.
///
/// Note what this actually observes: `wait_for_port_release` polls the HTTP
/// endpoint, so it detects "the server is gone", NOT "the OS has released the
/// TCP port" — a socket in TIME_WAIT is invisible to it. The rename would be
/// `wait_for_server_gone`; the name is kept for churn reasons but do not read a
/// port-state guarantee into it.
///
/// 15s rather than 5s because the machine is at its slowest exactly here —
/// mid-update, with antivirus scanning freshly written files — and a kill that
/// takes longer than the deadline means we start overwriting files while the
/// old process may still be alive. The polling loop returns the instant the
/// server stops answering, so a wider ceiling costs a healthy machine nothing.
pub(crate) const POST_KILL_PORT_RELEASE_SECS: u64 = 15;
/// How long `perform_install` waits for Windows to release the sidecar exe's
/// file handle so the NSIS installer can overwrite it. Same reasoning, same
/// budget as POST_KILL_PORT_RELEASE_SECS — TerminateProcess returns before the
/// OS drops the handle.
///
/// Compiled on every platform, like `UnlockOutcome` and `unlock_warning` below
/// and for the same reason: `unlock_warning_never_reports_a_timeout_that_did
/// _not_run` asserts the timeout copy names *the deadline it actually waited*,
/// which is only a real assertion against this constant rather than a literal
/// retyped in the test. `#[cfg(target_os = "windows")]` here made that test
/// compile on Windows alone and broke the ubuntu and macOS `rust-test` legs.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const SIDECAR_UNLOCK_DEADLINE_SECS: u64 = 15;
/// How long `port_holder_for_dialog` waits for `describe_port_holder`'s
/// `netstat`/`tasklist` calls before giving up and showing the generic
/// message. Unlike the deadlines above, this isn't coupled to another
/// timeout elsewhere — it only bounds a best-effort diagnostic on the
/// terminal failure dialog, so a wedged lookup fails toward "less detail",
/// never toward blocking the dialog itself.
#[cfg(target_os = "windows")]
const PORT_HOLDER_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESTARTS: u32 = 3;

/// How many steady-state crash restarts are allowed inside
/// `CRASH_RESTART_WINDOW` before the breaker trips (#1809).
///
/// **The window is the point, not the count.** A lifetime counter would make a
/// day-long session permanently unrecoverable after three unrelated crashes
/// hours apart; a sliding window self-heals in five minutes and still refuses
/// to spin on a sidecar that cannot stay up.
///
/// Two consequences are accepted rather than engineered around, recorded here
/// so a reviewer does not re-derive them as bugs:
///
/// - **The window is never reset by a successful manual recovery.** Clearing
///   the history when the user presses Restart server would put a reset on a
///   path that has no idea whether the underlying fault is fixed.
/// - **The budget is consumed before `restart_sidecar` reports anything.** It
///   early-returns on a failed `RestartGate::try_acquire()` and again on
///   `!spawn_allowed()`, and threading those verdicts back would make the
///   decision impure and untestable.
const MAX_CRASH_RESTARTS: usize = 3;
/// The sliding window `MAX_CRASH_RESTARTS` is counted over. See its docblock.
const CRASH_RESTART_WINDOW: Duration = Duration::from_secs(300);

/// Timestamps of the steady-state crash restarts inside the current window.
///
/// A `std::sync::Mutex` (const-constructible since Rust 1.63), not a tokio one:
/// every access is a short, non-awaiting prune-and-push, and the call site
/// binds and DROPS the guard before its `match` for exactly that reason.
static CRASH_RESTARTS: Mutex<Vec<std::time::Instant>> = Mutex::new(Vec::new());

/// What to do about a `CommandEvent::Terminated` that arrived after boot.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CrashRestartDecision {
    /// Not our business: a superseded child, or a crash the boot loop is
    /// already retrying.
    Ignore,
    /// A real post-boot crash that arrived while spawns are suppressed. Not a
    /// spawn now, but a debt: `DEFERRED_CRASH` is latched and the code that
    /// releases the suppression owes a `recover_deferred_crash`.
    Deferred,
    /// Respawn through `restart_sidecar`.
    Restart,
    /// Too many crashes in the window — stop trying and surface it.
    BreakerTripped,
}

/// Should a post-boot sidecar termination be restarted?
///
/// Pure, so `cargo test` reaches every arm without an `AppHandle`. The three
/// guards run in this order and each one is load-bearing:
///
/// 1. **`!was_current_child` -> `Ignore`, history untouched. FIRST, and not
///    optional.** `Terminated` is delivered per spawn attempt over a
///    `channel(1)` behind `child.wait()`, drain tasks are never cancelled, and
///    the drain loop logs every stdout/stderr line before reaching `Terminated`
///    — so child A's event can land after child B is already in the slot and
///    already healthy (see `terminated_clears_slot`, and the live "leaving it
///    (newer child)" arm in `clear_terminated_slot`). Without this input the
///    decision would see `healthy = true, spawn_allowed = true`, return
///    `Restart`, and `restart_sidecar` would read `owns_child` off a slot still
///    holding the live child B — POSTing `/api/shutdown` at a healthy sidecar
///    and then hard-killing it.
/// 2. **`!healthy` -> `Ignore`, history untouched.** During boot the same drain
///    task fires `Terminated` while `start_sidecar`'s `0..=MAX_RESTARTS` loop is
///    still retrying; respawning there double-spawns into the slot that loop is
///    about to fill. `SIDECAR_HEALTHY` is precisely "the boot loop already
///    returned `Started`". `restart_sidecar` clears it via
///    `clear_healthy_under_lock` *before* stopping, so a user-initiated restart
///    also lands here. The history must not be touched before this check, or
///    the boot retries would burn the steady-state budget.
/// 3. **`!spawn_allowed` -> `Deferred`, history untouched.** Covers `EXITING`
///    (Quit) and `SIDECAR_SHUTTING_DOWN` — which, since #1808, is held across
///    the update DOWNLOAD as well as the install. No spawn happens now: a fresh
///    child must not land in the slot the installer is about to overwrite on
///    disk. But `Terminated` is one-shot per spawn and there is no health
///    watchdog anywhere in this crate, so returning `Ignore` here *discarded*
///    the crash — and a download that then failed returned to an app whose
///    backend was gone, which is the very state #1808 exists to prevent,
///    reached through a narrower door. So the verdict is a debt rather than a
///    dismissal: it latches `DEFERRED_CRASH`, and whoever releases the
///    suppression calls [`recover_deferred_crash`]. The history is still
///    untouched — nothing was spawned, so nothing was spent.
///
/// **Every termination past those three is treated as a crash, deliberately.**
/// The caller binds `CommandEvent::Terminated(status)` and this function never
/// reads `status.code`: an outside `POST /api/shutdown` and a Task-Manager kill
/// produce the same event with `SIDECAR_HEALTHY` still true, and the desktop app
/// owns this sidecar. The two deliberate stops that matter — Quit and an update
/// install — are already covered by guard 3.
fn crash_restart_decision(
    was_current_child: bool,
    healthy: bool,
    spawn_allowed: bool,
    history: &mut Vec<std::time::Instant>,
    now: std::time::Instant,
) -> CrashRestartDecision {
    if !was_current_child || !healthy {
        return CrashRestartDecision::Ignore;
    }
    if !spawn_allowed {
        return CrashRestartDecision::Deferred;
    }
    history.retain(|t| now.duration_since(*t) < CRASH_RESTART_WINDOW);
    history.push(now);
    if history.len() <= MAX_CRASH_RESTARTS {
        CrashRestartDecision::Restart
    } else {
        CrashRestartDecision::BreakerTripped
    }
}

/// A post-boot crash arrived while `spawn_allowed()` was false and still owes a
/// restart. Set by the `Deferred` arm of the drain loop, consumed exactly once
/// by [`take_deferred_crash`].
///
/// Why a latch rather than "nothing, the crash was during an install anyway":
/// `CommandEvent::Terminated` is delivered once per spawn and the drain loop
/// `break`s straight after handling it, and this crate has no periodic health
/// watchdog (`UPDATE_CHECK_INTERVAL` and `COWORK_HEAL_INTERVAL` are the only
/// timers). So nothing ever re-examined the dropped crash, and the update
/// download's `Err` arm — offline, a proxy, a 403, a signature mismatch —
/// returned to an app with no backend, every tab Disconnected and no toast.
static DEFERRED_CRASH: AtomicBool = AtomicBool::new(false);

/// Take the deferred-crash debt, clearing it. `true` means a post-boot crash was
/// observed while spawns were suppressed and has not been acted on yet.
///
/// Public to the crate because the update path both *pays* the debt (the
/// download-failure arm, via [`recover_deferred_crash`]) and *writes it off*
/// (once the install's deliberate stop has run, the sidecar being down is
/// intentional and no longer this latch's business).
pub(crate) fn take_deferred_crash() -> bool {
    DEFERRED_CRASH.swap(false, Ordering::AcqRel)
}

/// Restart the sidecar if it crashed while spawns were suppressed.
///
/// Call after releasing `SIDECAR_SHUTTING_DOWN` on any path where the app keeps
/// running. A no-op when no crash was deferred, and `restart_sidecar` re-checks
/// `spawn_allowed()` itself, so a racing exit or a second install still
/// declines. `RestartCause::PostBootCrash`: the user did not ask for this, so a
/// buffered cold-start rejection must survive it (see `clear_startup_rejection`).
pub(crate) fn recover_deferred_crash(app: &tauri::AppHandle) {
    if !take_deferred_crash() {
        return;
    }
    // `warn`, not `info`: on an installed build `info` is below the release
    // `LevelFilter::Warn` floor, and this is the only trace that the backend
    // went away and came back on its own.
    log::warn!("[sidecar] restarting a sidecar that crashed while spawns were suppressed");
    restart_sidecar_for(app.clone(), RestartCause::PostBootCrash);
}

/// The two TCP ports the sidecar binds. Used by the port-holder diagnostic on
/// the exhausted-restarts path; keep in sync with DEFAULT_WS_PORT /
/// DEFAULT_MCP_PORT in src/shared/constants.ts. `MCP_PORT` and the URL
/// constants expand from one macro (`sidecar_mcp_port!`, lib.rs), so they agree
/// by construction (#1825); `port_constants_match_urls` still pins the result.
pub(crate) const WS_PORT: u16 = 3478;
pub(crate) const MCP_PORT: u16 = sidecar_mcp_port!();
/// The interface the sidecar is told to bind. Keep in sync with
/// DEFAULT_BIND_HOST in src/shared/constants.ts. The URL constants above take
/// their host from the same macro (`sidecar_bind_host!`, lib.rs), #1825.
///
/// Passed explicitly at the spawn site because the child inherits this process's
/// environment (see the spawn-site comment), so an ambient `TANDEM_BIND_HOST`
/// would otherwise move the sidecar off loopback under a shell that still polls
/// 127.0.0.1.
pub(crate) const SIDECAR_BIND_HOST: &str = sidecar_bind_host!();

/// The sidecar binary's name as it exists on disk at RUNTIME.
///
/// The `-<triple>` suffix is a **build-time** convention only:
/// `externalBin` requires `src-tauri/binaries/node-sidecar-<triple>[.exe]`, and
/// tauri-build strips the triple when it copies the binary into the bundle (and
/// into `target/<profile>/` for `cargo tauri dev`). Measured on both: the
/// installed app dir and the dev target dir hold `node-sidecar.exe`; the
/// triple-suffixed name exists nowhere outside `src-tauri/binaries/`.
///
/// So this is the only name runtime code may use, and it is a const rather than
/// two literals because divergence between the spawn name and a reconstructed
/// path is exactly what #1762 was: `sidecar_exe_path` rebuilt the triple form,
/// never matched a real file, and `wait_for_sidecar_unlock` reported "unlocked"
/// having never found the file to check.
pub(crate) const SIDECAR_BIN_NAME: &str = "node-sidecar";

/// Total wall-clock budget for the graceful stop attempted from
/// `RunEvent::Exit` (#1756), in seconds.
///
/// **The arithmetic is not `deadline + 1`.** `wait_for_port_release` checks its
/// own deadline only at the top of the loop, and the `check_health` inside the
/// last iteration can itself block for the full `HTTP_CLIENT_TIMEOUT`; the POST
/// to `/api/shutdown` that precedes it can also take the full client timeout
/// (a listener on the port that accepts and never answers). So the true worst case of
/// `stop_sidecar_gracefully` is `deadline + 2 x HTTP_CLIENT_TIMEOUT`, and the
/// outer timeout has to sit above that or it becomes the binding constraint and
/// truncates a flush that was still making progress. The `+ 1` is slack.
///
/// Pinned to the literal 17 by `shutdown_guard_tests` — a bare restatement of
/// this expression would be a tautology.
const EXIT_GRACEFUL_BUDGET_SECS: u64 =
    GRACEFUL_SHUTDOWN_DEADLINE_SECS + 2 * HTTP_CLIENT_TIMEOUT.as_secs() + 1;
const EXIT_GRACEFUL_BUDGET: Duration = Duration::from_secs(EXIT_GRACEFUL_BUDGET_SECS);

/// Set once, on the way out, by `shutdown_sidecar_on_exit`. **One-way: nothing
/// ever clears it.** Read by `spawn_allowed`, so a spawn producer that wakes up
/// during the exit budget declines instead of orphaning a child.
///
/// Deliberately separate from `SIDECAR_SHUTTING_DOWN`: the updater clears that
/// one on its failure arm (the app keeps running), and an update that fails
/// *during* an exit must not re-permit spawns.
static EXITING: AtomicBool = AtomicBool::new(false);

/// Set by `perform_install` around its pre-install graceful stop and released by
/// `ShuttingDownGuard`'s `Drop`. Unlike `EXITING` this one is meant to be
/// bounded — **and only the guard makes that true.** Held across
/// `download(..).await` and `install(..)`, a panic or a dropped task would otherwise
/// latch it for the process lifetime, leaving `restart_sidecar` and "Retry
/// Server Start" permanent silent no-ops.
pub(crate) static SIDECAR_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

/// RAII latch for `SIDECAR_SHUTTING_DOWN`.
///
/// `Drop` runs on the normal return, on an unwind, and when the enclosing future
/// is dropped mid-await — which is the whole point: the flag is held across
/// `download(..).await` and `install(..)`, and the failure arm's explicit clear
/// covered only the path that reaches it.
///
/// `Drop` keeps the `compare_exchange(true, false)` rather than a bare store,
/// and that CAS is the `EXITING` interlock: if an exit began while the install
/// ran, `EXITING` is already latched and `spawn_allowed()` stays false whatever
/// this releases. On the success arm the process exits inside the updater
/// (`std::process::exit` on Windows) or via `app.restart()`, which returns `!` —
/// so `Drop` simply never runs there, which is correct.
///
/// **Acquisition is a CAS, not a bare store, for the same reason
/// `RestartGate`'s is.** `install_update` is a plain `#[tauri::command]` with no
/// re-entrancy gate of its own, so two clicks on "Restart to install" run two
/// `perform_install` futures. Under a bare store the first to finish would
/// `Drop` its guard, that `Drop`'s CAS would succeed, and
/// `SIDECAR_SHUTTING_DOWN` would go false while the second is still inside
/// `download(..).await` — re-permitting Restart-server and Retry
/// Server Start to spawn a child into a slot whose binary is being overwritten
/// on disk. A `None` here means an install already holds the latch, and the
/// second caller must bail rather than proceed unguarded.
pub(crate) struct ShuttingDownGuard(());

impl ShuttingDownGuard {
    /// `None` when an install already holds the latch.
    pub(crate) fn try_acquire() -> Option<Self> {
        SIDECAR_SHUTTING_DOWN
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| ShuttingDownGuard(()))
    }
}

impl Drop for ShuttingDownGuard {
    fn drop(&mut self) {
        let _ =
            SIDECAR_SHUTTING_DOWN.compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire);
    }
}

/// May a sidecar child be spawned right now?
///
/// Three producers can reach a spawn while the app is stopping the sidecar:
/// `restart_sidecar` (Settings -> Server -> Restart server), `start_sidecar`'s
/// own retry loop, and the "Retry Server Start" dialog. A child that lands after
/// the exit-path kill is orphaned on macOS/Linux (on Windows the job object at
/// the spawn site still reaps it).
fn spawn_allowed() -> bool {
    !EXITING.load(Ordering::Acquire) && !SIDECAR_SHUTTING_DOWN.load(Ordering::Acquire)
}

/// Is the application on its way out?
///
/// The distinction a `SpawnOutcome::Declined` consumer needs: an update install
/// declined the spawn and the user should be told, an exit declined it and there
/// is nowhere to tell them. `spawn_allowed()` alone cannot separate the two.
pub(crate) fn is_exiting() -> bool {
    EXITING.load(Ordering::Acquire)
}

/// Tracks the sidecar child process so we can kill it on shutdown.
pub(crate) struct SidecarState(pub(crate) Mutex<Option<tauri_plugin_shell::process::CommandChild>>);

/// Guards against concurrent `restart_sidecar` invocations. The command
/// returns immediately (stop + respawn run on the async runtime), so the
/// WebView's restart button re-enables while a restart is still in flight; a
/// second click used to race two stop/start tasks (two spawned children, one
/// orphaned out of `SidecarState`). The graceful-stop wait (#1088) widens
/// that window to ~6s, so gate it explicitly: while a restart is in flight,
/// further requests are logged no-ops.
pub(crate) static RESTART_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// RAII holder for `RESTART_IN_PROGRESS`.
///
/// The gate has to be released on **every** way out of a restart attempt —
/// success, failure, and (since #1756) a decline. Three call sites each ending
/// in a hand-written `store(false)` is three chances to add a fourth exit that
/// forgets one, and a forgotten release is invisible: `RESTART_IN_PROGRESS`
/// latches for the process lifetime and both the Restart button and "Retry
/// Server Start" become permanent no-ops that look like they worked.
///
/// A dropped release is now a deleted `Drop` impl, which
/// `restart_gate_releases_on_drop` catches.
pub(crate) struct RestartGate(());

impl RestartGate {
    /// `None` when a restart is already in flight.
    pub(crate) fn try_acquire() -> Option<Self> {
        RESTART_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| RestartGate(()))
    }
}

impl Drop for RestartGate {
    fn drop(&mut self) {
        RESTART_IN_PROGRESS.store(false, Ordering::Release);
    }
}

/// Who asked for this restart.
///
/// The only thing it decides is whether a buffered cold-start rejection is
/// dropped — see the `clear_startup_rejection` call below. An enum rather than a
/// bool so the two callers read as what they are at the call site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RestartCause {
    /// The user pressed Restart server (or the Retry Server Start dialog).
    UserInitiated,
    /// The #1809 crash handler, or the deferred-crash recovery that pays its
    /// debt. No user action to attribute anything to.
    PostBootCrash,
}

/// Payload-free nudge: a sidecar that crashed after boot has been restarted and
/// is coming back. Listened for in `src/client/utils/sidecar-restart-toast.ts`;
/// the two literals are pinned against each other in
/// `tests/docs/startup-open-failure-wiring-claims.test.ts`.
pub(crate) const EVENT_SIDECAR_RESTARTED: &str = "sidecar-restarted";

/// Whether a SUCCESSFUL restart with this cause announces itself to the user.
///
/// Only a crash does. A user-initiated restart already has feedback at the
/// click site (`NetworkSettings.svelte`), so announcing it again would toast
/// "restarted after a crash" at someone who pressed the button themselves.
/// A pure function so the gate is testable without an `AppHandle`.
pub(crate) fn announces_successful_restart(cause: RestartCause) -> bool {
    matches!(cause, RestartCause::PostBootCrash)
}

/// Gracefully stop the sidecar (flush dirty docs + save session, #1088),
/// hard-kill as fallback, then spawn it again.
#[tauri::command]
pub(crate) fn restart_sidecar(app: tauri::AppHandle) {
    restart_sidecar_for(app, RestartCause::UserInitiated);
}

/// `restart_sidecar` with its cause made explicit. The Tauri command above is
/// the user-initiated entry point; #1809's crash handler is the other caller.
pub(crate) fn restart_sidecar_for(app: tauri::AppHandle, cause: RestartCause) {
    let Some(gate) = RestartGate::try_acquire() else {
        log::warn!("restart_sidecar ignored — a restart is already in flight");
        return;
    };
    // Reset healthy flag FIRST so any RunEvent::Opened arriving mid-restart
    // queues instead of POSTing to a dying server. Must clear under the
    // PendingOpens mutex (see clear_healthy_under_lock) — a bare atomic store
    // here would race a concurrent producer that read flag=true a moment ago.
    // `start_sidecar` will set it back to true after the next successful
    // `wait_for_health`.
    let pending: tauri::State<'_, PendingOpens> = app.state();
    clear_healthy_under_lock(&pending);
    // Drop any buffered cold-start rejection so a stale reason from the previous
    // launch can't be replayed against the freshly restarted sidecar on the next
    // init-time drain. See the STARTUP_REJECTION doc comment (#630 risk note).
    //
    // USER-INITIATED ONLY. That note accepts discarding a still-undrained LIVE
    // rejection because it "needs the user to hit Relaunch in the same breath as
    // a rejected open" — an action they performed and can reason about. #1809's
    // automatic crash restart has no such alibi: a sidecar crashing in the few
    // hundred ms between `surface_startup_rejection` and `App.svelte`'s
    // take-once drain would silently eat the only surface that explains why the
    // file the user double-clicked never opened, because the nudge event is
    // payload-free by design and resolves to `None` on its own.
    if cause == RestartCause::UserInitiated {
        clear_startup_rejection();
    }
    let client = app.state::<reqwest::Client>().inner().clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Moved into the task, so the gate is released on every way out of it —
        // including the early return below and a panic. See `RestartGate`.
        let _gate = gate;
        // The shutdown check belongs HERE, not in the command body above: the
        // command returns immediately and the WebView's click can land long
        // before this task is polled, so a check up there is stale by the time
        // it matters. #1756.
        if !spawn_allowed() {
            log::warn!("restart_sidecar ignored — the sidecar is shutting down");
            return;
        }
        // Graceful stop before the hard kill (#1088): POST /api/shutdown so
        // the Node shutdown sequence flushes up to ~60s of unsaved edits and
        // persists the session, then wait up to 6s for exit. A bare kill()
        // here discarded those edits and made server/WebView histories
        // diverge on every restart.
        //
        // The report is not droppable (`StopReport` is `#[must_use]`): a
        // restart that discarded unsaved edits has to say so, and this path
        // never reaches the exit verdict line.
        if let Some(msg) = stop_sidecar_gracefully(&handle, &client, GRACEFUL_SHUTDOWN_DEADLINE_SECS)
            .await
            .unflushed_warning("restart_sidecar")
        {
            log::warn!("{msg}");
        }
        // Restart never re-injects the cold-start file: the original `setup()`
        // invocation already opened it and registered it in `openDocuments`.
        match start_sidecar(&handle, &client, None).await {
            Ok(SpawnOutcome::Started) => {
                // The success arm, NOT the `CrashRestartDecision::Restart`
                // decision site: that arm runs before the graceful stop and the
                // respawn, so emitting there would announce a restart that can
                // still fail or be declined — and both of those arms below emit
                // `sidecar-restart-failed`, so the user would get "restarted"
                // followed by "failed to restart".
                //
                // One accepted false positive, DEBUG BUILDS ONLY:
                // `SpawnOutcome::Started` also covers "an external
                // `dev:standalone` server was already answering /health". A
                // release build always spawns, so this cannot reach a user.
                if announces_successful_restart(cause) {
                    if let Err(emit_err) = handle.emit(EVENT_SIDECAR_RESTARTED, ()) {
                        log::error!("[restart_sidecar] failed to emit restarted event: {emit_err}");
                    }
                }
            }
            // A decline is not a restart. By this point the command body has
            // already run `clear_healthy_under_lock` (and, on a user-initiated
            // restart, `clear_startup_rejection`),
            // so `SIDECAR_HEALTHY` is false with no sidecar coming back: exactly
            // #1416's condition (opens queue into a queue with no consumer) with
            // a Restart button that looks like it worked — `NetworkSettings.svelte`
            // only sees a resolved command and no error. So surface it the same
            // way the failure arm does, with its own code.
            //
            // Except while EXITING: the app is quitting, a toast has nowhere to
            // land, and `report_pending_opens_with(.., true, ..)` would latch a
            // give-up verdict for a session that is ending anyway.
            Ok(SpawnOutcome::Declined) => {
                if EXITING.load(Ordering::Acquire) {
                    // `warn`, not `info`, for the same release-log-floor reason
                    // as its sibling arm below: a user pressed Restart server
                    // and got nothing, and at `info` an installed build recorded
                    // no trace of why. "Nothing to surface" is about the toast,
                    // not about the log.
                    log::warn!(
                        "[restart_sidecar] declined — the app is exiting; nothing to surface"
                    );
                } else {
                    log::warn!(
                        "[restart_sidecar] declined — the sidecar is shutting down (update install in flight)"
                    );
                    report_pending_opens_with(handle.state::<PendingOpens>().inner(), true, |code| {
                        surface_startup_rejection(&handle, code)
                    });
                    // Same event as the failure arm, because the same toast is
                    // the right surface: the button did not restart the server.
                    // The distinct payload code is a log-side distinction only —
                    // `App.svelte`'s listener ignores the payload and hardcodes
                    // its message, so do not read this as a different toast.
                    if let Err(emit_err) =
                        handle.emit("sidecar-restart-failed", "SIDECAR_RESTART_DECLINED")
                    {
                        log::error!("[restart_sidecar] failed to emit decline event: {emit_err}");
                    }
                }
            }
            Err(e) => {
                // The emitted event carries a stable code, no error detail, so
                // the WebView's toast can never leak paths, env vars, errno
                // text, or the auth token.
                //
                // NB: "the detail stays in the log sink" is not the same as "the
                // detail is not user-visible" — `tauri-plugin-log` registers
                // `TargetKind::Webview` at LevelFilter::Warn in release, so this
                // `log::error!` is forwarded to the WebView as a `log://log`
                // event (nothing in src/client currently listens). The emit
                // below is what carries the contract; the log line is not a
                // second, quieter channel. Keep sensitive detail out of both.
                log::error!("[restart_sidecar] failed to restart sidecar: {e}");
                eprintln!("[restart_sidecar] failed to restart sidecar: {e}");
                // Terminal: nothing retries automatically from here. The queue
                // is retained (Settings -> Server -> Restart server still
                // delivers it), but until someone tries again a further open
                // must fail fast rather than join a queue with no consumer.
                // #1416
                report_pending_opens_with(handle.state::<PendingOpens>().inner(), true, |code| {
                    surface_startup_rejection(&handle, code)
                });
                if let Err(emit_err) =
                    handle.emit("sidecar-restart-failed", "SIDECAR_RESTART_FAILED")
                {
                    log::error!("[restart_sidecar] failed to emit failure event: {emit_err}");
                }
            }
        }
    });
}

/// Look up the port holder for the error dialog, off the reactor and bounded.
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
pub(crate) async fn port_holder_for_dialog() -> Option<PortHolder> {
    describe_port_holder(&[WS_PORT, MCP_PORT])
}

#[cfg(target_os = "windows")]
pub(crate) async fn port_holder_for_dialog() -> Option<PortHolder> {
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

/// What a graceful stop actually achieved. Carried out of
/// `stop_sidecar_gracefully` and into the single exit-path verdict line, because
/// the release log floor is `Warn` (`lib.rs`'s `tauri_plugin_log` builder) and
/// every step-by-step `info!` below it is invisible on an installed build — the
/// build the smoke checklist is run against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GracefulStop {
    /// No owned child, so nothing was POSTed. **Unsaved edits are not flushed.**
    Skipped,
    /// The POST **provably** never reached the shutdown handler, so the
    /// sequence certainly did not start. Exactly two causes, and the narrowness
    /// is the whole point: a connect-level failure (`is_connect()` — nothing was
    /// ever delivered), and a non-2xx (`src/server/mcp/routes/shutdown.ts`
    /// writes its 403s at lines 45 and 60, strictly *before* the
    /// `res.once("close", …)` registration at line 75). Every other error is
    /// `PostUnconfirmed`, not this one.
    PostFailed,
    /// The server was still answering `/health` at the deadline, whether the
    /// POST was accepted or unconfirmed. The hard kill follows.
    TimedOut,
    /// The POST neither succeeded nor provably failed to arrive, and the server
    /// then stopped answering `/health` inside the deadline.
    ///
    /// Covers a client timeout, a connection reset, an incomplete message, a
    /// protocol error — anything where the request may have reached the handler
    /// before the transport broke. `shutdown.ts:75` registers
    /// `res.once("close", …)` with its own comment noting that close fires "also
    /// when the connection terminates prematurely", so every one of these is a
    /// case where `autoSaveAllToDisk` may already be running. Classifying them
    /// as `PostFailed` skips the port wait and hard-kills the flush mid-write —
    /// which is #1756 surviving inside its own fix, one error class over.
    ///
    /// Distinct from `Flushed` because no 202 was read: `alreadyInProgress` is
    /// unknown, and so is whether the sequence finished or the process merely
    /// went away.
    PostUnconfirmed,
    /// POST accepted (202) and the server stopped answering — the flush ran.
    Flushed,
}

impl GracefulStop {
    /// The token that appears in the verdict line, and therefore in
    /// `docs/release-smoke-checklist.md`. Pinned by
    /// `verdict_line_carries_the_substrings_the_smoke_checklist_greps`.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            GracefulStop::Skipped => "Skipped",
            GracefulStop::PostFailed => "PostFailed",
            GracefulStop::TimedOut => "TimedOut",
            GracefulStop::PostUnconfirmed => "PostUnconfirmed",
            GracefulStop::Flushed => "Flushed",
        }
    }
}

/// The verdict plus the one field the 202 body carries.
///
/// **`#[must_use]`, because two of the three call sites are not the exit path.**
/// `restart_sidecar` and `perform_install` both stop the sidecar for their own
/// reasons and neither reaches `exit_verdict_line`; `perform_install`'s stop is
/// the *only* flush on the Windows update path (`install` ends in
/// `std::process::exit(0)`, so `RunEvent::Exit` never fires). A dropped report
/// there means the update proceeds having discarded unsaved edits while the
/// dialogs say it worked.
#[must_use = "a graceful stop that did not flush must be surfaced — see StopReport::unflushed_warning"]
pub(crate) struct StopReport {
    pub(crate) verdict: GracefulStop,
    /// `data.alreadyInProgress` from the 2xx body
    /// (`src/server/mcp/routes/shutdown.ts`): something else had already invoked
    /// the shutdown sequence. Worth carrying because it is the difference
    /// between "our POST started the flush" and "we joined one already running",
    /// which changes what a `TimedOut` means.
    ///
    /// **`None` means we did not read it, for ANY reason** — no POST was made,
    /// the POST did not succeed, or the 2xx body was truncated or carried no
    /// such field. Deliberately not a list of causes: every previous phrasing
    /// named some of them and a `false` promptly reappeared on one that was not
    /// named.
    pub(crate) already_in_progress: Option<bool>,
}

impl StopReport {
    /// A human-readable warning when the stop did not demonstrably flush, for a
    /// caller that has somewhere to put it — `Some` for every verdict except
    /// `Flushed`, which is the only one that saw a 202 *and* the port release.
    ///
    /// `PostUnconfirmed` is deliberately included: the port went away, but
    /// nothing confirms the save loop finished before it did.
    pub(crate) fn unflushed_warning(&self, context: &str) -> Option<String> {
        if self.verdict == GracefulStop::Flushed {
            return None;
        }
        Some(format!(
            "{context}: the graceful sidecar stop ended {} — unsaved edits may not have been flushed",
            self.verdict.as_str()
        ))
    }
}

/// Graceful-then-hard sidecar stop (#1088).
///
/// When we own a sidecar child, POST `/api/shutdown` so the Node shutdown
/// sequence runs (unwatchAll → stopAutoSave → autoSaveAllToDisk (5s-bounded)
/// → saveCurrentSession) and wait up to `deadline_secs` for the port to
/// release. Always finishes with `kill_sidecar`: when the server did stop, that
/// just clears the stored child handle (killing an already-exited child is a
/// logged no-op); when it is still up, or the POST provably never reached the
/// handler, it is the hard-kill fallback — the old behavior. Note that a POST
/// which merely failed to answer is NOT in that second set: it waits for the
/// port first and reports `PostUnconfirmed` if the server goes away. See
/// `GracefulStop`.
///
/// When no child is owned (debug builds running against an external
/// `dev:standalone` server) this never POSTs — we must not shut down a server
/// we did not spawn.
pub(crate) async fn stop_sidecar_gracefully(
    handle: &tauri::AppHandle,
    client: &reqwest::Client,
    deadline_secs: u64,
) -> StopReport {
    let state: tauri::State<'_, SidecarState> = handle.state();
    let owned_child_pid = match state.0.lock() {
        Ok(guard) => guard.as_ref().map(|child| child.pid()),
        Err(poisoned) => poisoned.into_inner().as_ref().map(|child| child.pid()),
    };
    let owns_child = owned_child_pid.is_some();
    let report = graceful_stop_request(
        client,
        deadline_secs,
        Endpoints::PRODUCTION,
        owns_child,
        owned_child_pid,
        SIDECAR_SHUTTING_DOWN.load(Ordering::Acquire),
    )
    .await;
    kill_sidecar_inner(handle);
    report
}

/// Bound on the pre-shutdown identity GET (#1812).
///
/// Well under `EXIT_GRACEFUL_BUDGET`: the same call runs inside
/// `graceful::attempt`'s `tokio::time::timeout(budget, ...)`, so an unbounded
/// probe against a listener that accepts and never answers could consume the
/// budget and reach the hard kill with no flush attempted.
const IDENTITY_PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// Positive foreign-identity check for the `/api/shutdown` target (#1812).
///
/// `Some(observed)` ONLY when `/health` answered a 2xx whose body carries a
/// parseable `pid` that differs from ours — the one outcome that proves the POST
/// would flush a server we do not own.
///
/// **Every other outcome is `None`, i.e. "POST exactly as before":** a transport
/// error, the 1 s timeout, a non-2xx, an unparseable body, or a 2xx body with no
/// `pid` key. The last is not an edge case — `/health` gains `pid` in the same
/// change, so every previously-built sidecar answers without one, and treating
/// that as foreign would hard-kill the flush on every Quit against a pre-change
/// sidecar. A health GET that stalls after connecting is likewise not evidence
/// of a foreign process.
async fn foreign_health_pid(
    client: &reqwest::Client,
    health_url: &str,
    child_pid: u32,
) -> Option<u32> {
    let probe = tokio::time::timeout(IDENTITY_PROBE_TIMEOUT, async {
        let resp = client.get(health_url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.text().await.ok()
    })
    .await;

    let body = match probe {
        Ok(Some(body)) => body,
        Ok(None) => {
            log::warn!(
                "Shutdown-target identity check inconclusive (no readable 2xx from {health_url}) — POSTing anyway"
            );
            return None;
        }
        Err(_) => {
            log::warn!(
                "Shutdown-target identity check timed out after {}s — POSTing anyway",
                IDENTITY_PROBE_TIMEOUT.as_secs()
            );
            return None;
        }
    };

    match health_body_pid(&body) {
        Some(observed) if observed != child_pid => Some(observed),
        Some(_) => None,
        None => {
            log::warn!(
                "Shutdown target reported no pid — a sidecar older than the identity check; POSTing anyway"
            );
            None
        }
    }
}

/// The two sidecar URLs a graceful stop touches, kept together so a test can
/// swap both at once and neither can be forgotten.
///
/// `PRODUCTION` holds the `sidecar_url!`-derived constants (#1825); this only
/// makes them injectable, which is what lets a unit test observe a real POST
/// and a real port-release wait.
#[derive(Clone, Copy)]
struct Endpoints<'a> {
    shutdown: &'a str,
    health: &'a str,
}

impl Endpoints<'static> {
    const PRODUCTION: Self = Endpoints {
        shutdown: SHUTDOWN_URL,
        health: HEALTH_URL,
    };
}

/// The network half of the graceful stop, with no `AppHandle` and no kill.
///
/// Split out for two reasons. It is what `graceful::attempt` runs under the exit
/// budget (the kill there is `kill_sidecar_on_exit`, which needs the witness
/// token), and it is the only shape a unit test can drive — `AppHandle` is not
/// constructible outside a running Tauri app, which is why the `owned_child`
/// read and the URL are parameters rather than reads of module state.
///
/// `skip_expected` is the same kind of parameter: it says whether an
/// already-empty child slot is a *known-good* state rather than a lost flush.
/// It is read from `SIDECAR_SHUTTING_DOWN` at the call site (see the `Skipped`
/// arm for what it suppresses) rather than here, for the reason above.
///
/// **It is only ever true on the exit path and inside `perform_install`.**
/// `restart_sidecar` *can* reach the `owns_child == false` arm — a crashed
/// sidecar is cleared by `clear_terminated_slot`, and a failed cold start is
/// cleared by `start_sidecar`'s own `kill_sidecar_inner` — so it does emit the
/// loud "unsaved edits are NOT flushed" line, which after a failed cold start is
/// a false positive (there was never a server). Passing `skip_expected` there
/// would buy almost nothing: `restart_sidecar` returns early when
/// `!spawn_allowed()`, so `SIDECAR_SHUTTING_DOWN` is false **at that check** and
/// only racily true after it — the check and the load in `stop_sidecar_gracefully`
/// are two unsynchronised reads with no lock across the gap, so a Quit that
/// calls `try_acquire()` inside that window does make it true. Not "always
/// false": that was the previous absolute, replaced rather than fixed.
/// Narrowing that line properly is the half of #1812 that stays open — the identity check below is positive-only,
/// so it cannot tell "nothing was ever there" from "something unidentified is".
/// Neither is this parameter's job.
async fn graceful_stop_request(
    client: &reqwest::Client,
    deadline_secs: u64,
    endpoints: Endpoints<'_>,
    owns_child: bool,
    owned_child_pid: Option<u32>,
    skip_expected: bool,
) -> StopReport {
    let Endpoints {
        shutdown: shutdown_url,
        health: health_url,
    } = endpoints;
    // Log the gate both ways with its target: after #1756 this decides whether a
    // Quit flushes the user's edits or silently skips the flush, and
    // `owns_child` is now pid-keyed (see `on_child_terminated_in`) so a crashed
    // sidecar reads as "not owned" rather than as a live handle.
    //
    // NB: `SHUTDOWN_URL` (and `HEALTH_URL`, which `wait_for_port_release` polls)
    // name a fixed :3479 and **the shell never verifies it owns what answers there**.
    // Two consequences, and #1756 widened the second from two explicit user
    // actions (Restart server, Install update) to every Quit:
    //   - with a non-default `TANDEM_MCP_PORT` the POST misses. Nothing is
    //     listening, so it comes back a connect error — `Posted::Refused`, the
    //     port wait skipped, the hard kill immediate. (If it instead burns the
    //     full client timeout with no connect error, that is `Unconfirmed` now,
    //     and it pays one extra `/health` poll before the same kill.);
    //   - with a FOREIGN Tandem on :3479 (a `tandem start`, a second app-data
    //     instance) the POST hits *that* server, which flushes and exits, while
    //     this log line claims a graceful stop. `owns_child` only says we hold a
    //     child handle, never that the child is what is listening.
    // The second case had a window nobody has to misconfigure anything to reach:
    // `start_sidecar` stores the child into `SidecarState` BEFORE the health
    // poll (up to 30s), so for that whole window `owns_child` is true while a
    // *different* process may still be the one answering :3479 — a Quit there
    // POSTed at, waited on and reported a flush of someone else's server.
    //
    // #1812 now narrows that: `owned_child_pid` carries the pid of the child we
    // hold, and the identity GET below skips the POST when `/health` positively
    // names a DIFFERENT process. What it deliberately does NOT do is fail
    // closed — a pid-less body (every sidecar built before this change), an
    // unreachable or stalling `/health`, a non-2xx or an unparseable body all
    // POST exactly as before, because the POST is what flushes the user's
    // unsaved edits and this function's own history (see the `is_timeout()`
    // note below) is of a safe arm keyed one error class too wide.
    // `wait_for_port_release` polls `/health` with no identity check at all,
    // which is correct there — it asks "is anything still on the port".
    // The spawn site pins `TANDEM_MCP_PORT` / `TANDEM_PORT` / `TANDEM_BIND_HOST`
    // explicitly, and the URLs expand from the same macros as those values
    // (#1825), which removes the first case for our own child but nothing of the
    // second.
    if owns_child {
        log::info!("Graceful stop: we own the sidecar child — POSTing {shutdown_url}");
        // Three POST outcomes, and `Refused` is the NARROW one — an allowlist of
        // two provable causes, not a catch-all. `shutdown.ts:75` registers
        // `res.once("close", () => requestShutdown(...))` and says in its own
        // comment that close fires "also when the connection terminates
        // prematurely", so ANY failure after the request was delivered leaves
        // `autoSaveAllToDisk` running: a client timeout, a reset, an incomplete
        // message, a protocol error, an idle keep-alive socket the server closed
        // as the POST landed. None of those is `is_timeout()`; only two things
        // prove nothing started — a connect-level failure (`is_connect()`) and a
        // non-2xx, because both 403 writes (`shutdown.ts:45,60`) precede the
        // registration at :75.
        //
        // Keying the safe arm on `is_timeout()` was the first fix repeating the
        // defect one error class over: it skipped the port wait and hard-killed
        // the flush for every non-timeout transport failure, while logging a
        // verdict that read as "the shutdown never started".
        // Pair the observation with the pid it was compared against, so the log
        // line below names the expected pid from the same value the comparison
        // used rather than re-unwrapping an `Option` that cannot be `None` here.
        let foreign = match owned_child_pid {
            Some(child_pid) => foreign_health_pid(client, health_url, child_pid)
                .await
                .map(|observed| (observed, child_pid)),
            None => None,
        };
        // Positive foreign identity: the flush would land on someone else's
        // server. `Posted::Refused` is the load-bearing half of the verdict — it
        // is the ONLY arm that returns without `wait_for_server_gone`, and a
        // foreign process does not exit, so any other verdict would burn the
        // whole `deadline_secs` inside `graceful::attempt`'s budget and then
        // report a `TimedOut` that is simply false.
        let posted = if let Some((observed, expected)) = foreign {
            log::warn!(
                "shutdown target is not our child (pid {observed}, expected {expected}) — skipping the flush request"
            );
            Posted::Refused
        } else {
            match client.post(shutdown_url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    Posted::Accepted(read_already_in_progress(resp).await)
                }
                Ok(resp) => {
                    log::warn!(
                        "Graceful shutdown POST answered HTTP {} — not a 2xx, so this route registered no shutdown; falling back to hard kill",
                        resp.status()
                    );
                    Posted::Refused
                }
                Err(e) if e.is_connect() => {
                    // Nothing was ever delivered. Note that reqwest's `is_timeout()`
                    // is NOT the discriminator: it walks the source chain for its own
                    // `TimedOut` marker, a hyper timeout, or any
                    // `io::ErrorKind::TimedOut`, so it is also true for a
                    // connect-phase stall — while being false for every
                    // post-delivery break we most need to treat as unconfirmed.
                    // `is_connect()` (hyper-util legacy `Error::is_connect`) is the
                    // one that actually means "never reached the handler".
                    log::warn!(
                        "Graceful shutdown POST never connected ({e}) — falling back to hard kill"
                    );
                    Posted::Refused
                }
                Err(e) => {
                    // Measured on Windows: refusing a closed loopback port takes ~2s
                    // of SYN retransmits, inside the 5s client timeout, so an
                    // ordinary "nothing is listening" carries a connect error and
                    // takes the arm above. What lands here is a request whose fate is
                    // genuinely unknown, and the cost of assuming the worse case is
                    // one extra `/health` poll against a port that is not answering
                    // — well inside `EXIT_GRACEFUL_BUDGET`.
                    log::warn!(
                        "Graceful shutdown POST failed after connecting ({e}) — the server may have started the flush anyway; waiting for the port instead of killing"
                    );
                    Posted::Unconfirmed
                }
            }
        };
        // `already_in_progress` can only be `Some` on the `Accepted` arm, and
        // even there only when `read_already_in_progress` actually READ the
        // field — it returns the `Option` rather than defaulting, so no arm here
        // constructs a `Some`. That is the rule rather than a list of
        // exceptions: the field reports what the body said, and every path that
        // did not read one is `None`. Enumerating the "unknown" cases instead is
        // how `Some(false)` kept reappearing one scope over, three rounds
        // running, which is the thing this field was widened to stop.
        let (verdict, already_in_progress) = match posted {
            Posted::Refused => (GracefulStop::PostFailed, None),
            Posted::Accepted(already) => {
                let verdict = if wait_for_server_gone(client, deadline_secs, health_url).await {
                    log::info!("Sidecar exited gracefully after /api/shutdown");
                    GracefulStop::Flushed
                } else {
                    log::warn!(
                        "Sidecar still up {deadline_secs}s after /api/shutdown — falling back to hard kill"
                    );
                    GracefulStop::TimedOut
                };
                // NOT `Some(already)`: a 2xx whose body never arrived or carried
                // no such field is still "we never found out", and wrapping it
                // here would have re-created `Some(false)` one function down
                // from the rule below. `read_already_in_progress` owns that.
                (verdict, already)
            }
            Posted::Unconfirmed => {
                let verdict = if wait_for_server_gone(client, deadline_secs, health_url).await {
                    log::warn!(
                        "Sidecar stopped answering after an unconfirmed /api/shutdown POST — the flush most likely ran, but nothing confirmed it"
                    );
                    GracefulStop::PostUnconfirmed
                } else {
                    log::warn!(
                        "Sidecar still up {deadline_secs}s after an unconfirmed /api/shutdown POST — falling back to hard kill"
                    );
                    GracefulStop::TimedOut
                };
                (verdict, None)
            }
        };
        StopReport {
            verdict,
            already_in_progress,
        }
    } else if skip_expected {
        // A stop we already performed: `perform_install` runs a graceful stop,
        // which empties the slot, and then (off Windows) `app.restart()` reaches
        // `RunEvent::Exit` with the guard still held. The exit path finding an
        // empty slot there is the expected end state, not a lost flush, so the
        // warning below would be a false alarm on a path that just flushed.
        log::info!(
            "Graceful stop: no owned sidecar child, and a shutdown is already in progress — nothing left to flush"
        );
        StopReport {
            verdict: GracefulStop::Skipped,
            // `None`, not `Some(false)`: no 202 was read here either, and this
            // is the one arm reached BECAUSE a shutdown is in progress — the
            // exact meaning `false` was widened to stop carrying.
            already_in_progress: None,
        }
    } else {
        // `warn`, not `info`: in release the log floor is Warn, and this is the
        // branch on which a Quit silently loses work. Naming the consequence is
        // the point — "skipping POST" alone reads like a tidy no-op.
        log::warn!(
            "Graceful stop: no owned sidecar child — skipping the graceful stop; unsaved edits are NOT flushed (would have POSTed {shutdown_url})"
        );
        StopReport {
            verdict: GracefulStop::Skipped,
            // Nothing was POSTed, so nothing was read. See the `Some`-on-one-arm
            // rule above.
            already_in_progress: None,
        }
    }
}

/// What the `/api/shutdown` POST actually told us. Three states, because
/// "did not succeed" splits into one case where the flush certainly never began
/// and one where it may already be running — and only the first may be killed.
enum Posted {
    /// 2xx. Carries `data.alreadyInProgress` when the body actually yielded it,
    /// and `None` when it did not — a truncated body (the handler's `close` can
    /// exit the process before the body lands) or a 2xx from something else on
    /// :3479 with no such field. Never collapsed to `false`: that is the
    /// substitution the `Option` exists to prevent.
    Accepted(Option<bool>),
    /// Delivered (or possibly delivered) and then the transport broke. The
    /// handler's `res.once("close", …)` may already have fired.
    Unconfirmed,
    /// Provably never registered server-side: a connect-level failure, or a
    /// non-2xx returned before the `close` handler is installed.
    Refused,
}

/// Read `data.alreadyInProgress` out of the 2xx body. `None` means we did not
/// read it — **never** that the server answered `false`.
///
/// The `Option` runs all the way down for the reason it exists at the top: a
/// `false` returned for an unread body is "the server said no" standing in for
/// "we never found out", and the only trace of that substitution was a
/// `log::debug!`, below the release `Warn` floor and therefore invisible on an
/// installed build. Two ordinary paths reach it — the server writes the 2xx
/// headers, its `res.once("close", …)` fires and `requestShutdown` exits the
/// process before the body lands; and a 2xx from a *foreign* process on :3479
/// that has no such field at all (`owns_child` never established what is
/// listening — see the block in `graceful_stop_request`).
///
/// Still deliberately total: an unreadable body is not a shutdown failure — the
/// 2xx already said the sequence was accepted — so this costs a `None`, never a
/// changed verdict.
async fn read_already_in_progress(resp: reqwest::Response) -> Option<bool> {
    match resp.json::<serde_json::Value>().await {
        Ok(body) => {
            let field = body
                .get("data")
                .and_then(|d| d.get("alreadyInProgress"))
                .and_then(serde_json::Value::as_bool);
            if field.is_none() {
                log::debug!(
                    "Graceful shutdown 2xx body carried no boolean data.alreadyInProgress — reporting unknown"
                );
            }
            field
        }
        Err(e) => {
            log::debug!("Graceful shutdown 2xx body unreadable ({e}) — reporting unknown");
            None
        }
    }
}

/// Kill the sidecar process if one is running.
///
/// Private on purpose. Three functions in this module call it —
/// `stop_sidecar_gracefully` (on both arms of its `owns_child` gate),
/// `start_sidecar`'s health-failure arm, and `kill_sidecar_on_exit` — and the
/// first two have already done their own graceful work or are killing a child
/// that never became healthy. Everything on the application's exit path goes
/// through `kill_sidecar_on_exit`, which cannot be called without a
/// `graceful::GracefulAttempted` token. See #1756.
///
/// `try_state`, not `state()`. The panicking accessor is what `prepare_inner`
/// deliberately avoids, and this runs on the same exit path — inside tao's
/// `applicationWillTerminate:` on macOS, where an unwind aborts rather than
/// skipping the rest. `SidecarState` is managed unconditionally before `.run()`,
/// so `None` is unreachable in practice; what it buys is that the unreachable
/// case degrades to a logged no-op instead of taking the exit verdict line with it.
fn kill_sidecar_inner(handle: &tauri::AppHandle) {
    let Some(state) = handle.try_state::<SidecarState>() else {
        log::warn!("Sidecar kill requested but SidecarState is unmanaged — nothing to kill");
        return;
    };
    let mut guard = match state.0.lock() {
        Ok(g) => g,
        Err(poisoned) => {
            log::error!("Sidecar state mutex poisoned — forcing access to kill child");
            poisoned.into_inner()
        }
    };
    if let Some(child) = guard.take() {
        log::info!("Killing sidecar process");
        // Since tauri-plugin-shell 2.5, `kill()` also blocks until the child is
        // reaped, with this lock held. The drain task's `on_child_terminated`
        // takes the same lock but the reap does not depend on it, so this is
        // a bounded wait, not a deadlock.
        if let Err(e) = child.kill() {
            log::error!("Failed to kill sidecar: {e}");
        }
    }
}

/// The hard kill, as the exit path's fallback. Takes a token that only
/// `graceful::attempt` can mint.
///
/// **What the witness actually constrains, stated without overclaiming.** It
/// constrains an author who keeps calling `kill_sidecar_on_exit`: they cannot
/// reach it without going through `graceful::attempt` first. It does **not**
/// make dropping the graceful stop a compile error — `kill_sidecar_inner` is
/// private to this same module and callable directly, so an edit that swaps the
/// exit path onto it compiles, leaving `kill_sidecar_on_exit` and
/// `GracefulAttempted` behind as a `dead_code` *warning* (there is no
/// `deny(warnings)` and neither CI nor pre-push runs clippy).
///
/// **And the token proves `attempt` was called, not that the call meant
/// anything**: `attempt` invoked with a zero budget still hands one back. Two
/// things do detect that now — `graceful_attempt_posts_and_waits_for_the_reply`
/// (a real POST against a loopback listener, which a `timeout(1ms)` or a skipped
/// POST fails), and the single exit verdict line, where a neutered attempt reads
/// as `elapsed ≈ 1ms` with `timed_out=true`. `#[must_use]` would be inert here —
/// the token is consumed as an argument — so it is deliberately absent.
fn kill_sidecar_on_exit(handle: &tauri::AppHandle, _proof: graceful::GracefulAttempted) {
    kill_sidecar_inner(handle);
}

/// Decide whether a `Terminated` event for `terminated_pid` should clear a
/// `SidecarState` slot currently holding `slot_pid`.
///
/// Extracted so it is testable: `CommandChild` has no public constructor, so a
/// populated slot cannot be built out of the real payload type.
///
/// **A bare `take()` here would be a bug with teeth.** Drain tasks are per spawn
/// attempt and are never cancelled, and `Terminated` is delivered over a
/// `channel(1)` behind `child.wait()` plus a join on both pipe-reader threads
/// (`tauri-plugin-shell` 2.5 `process/mod.rs`), so child A's `Terminated` can land
/// *after* child B has been stored. Clearing the slot then would orphan B and
/// make the next Quit skip the flush — #1756 reintroduced by its own fix.
///
/// **Accepted residual: OS pid reuse.** The key is the pid alone, so a recycled
/// pid — child A dies, the OS hands its number to child B, then A's `Terminated`
/// finally lands — would clear a live slot, and the next Quit would read "not
/// owned" and skip the flush. It takes a pid reused inside one delivery window
/// on a machine that just respawned the sidecar; noted rather than engineered
/// around, since the alternative (a spawn generation counter alongside the pid)
/// buys nothing else.
fn terminated_clears_slot(slot_pid: Option<u32>, terminated_pid: u32) -> bool {
    slot_pid == Some(terminated_pid)
}

/// A slot payload that can name its pid.
///
/// Exists so `clear_terminated_slot`'s `take()` branch is reachable from a test.
/// `CommandChild` has no public constructor, so before this a populated slot
/// could not be built at all and inverting the predicate stayed green.
trait SlotPid {
    fn slot_pid(&self) -> u32;
}

impl SlotPid for tauri_plugin_shell::process::CommandChild {
    fn slot_pid(&self) -> u32 {
        self.pid()
    }
}

/// The pid-keyed clear itself, generic over the slot payload so both branches
/// are drivable from a unit test.
/// Returns the `terminated_clears_slot` verdict, which is also the
/// `was_current_child` input `crash_restart_decision` needs (#1809). Sourced
/// from the identity test that already runs on every termination rather than a
/// second predicate that could drift out of sync with this one.
fn clear_terminated_slot<T: SlotPid>(slot: &Mutex<Option<T>>, pid: u32) -> bool {
    let mut guard = match slot.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let slot_pid = guard.as_ref().map(SlotPid::slot_pid);
    let was_current_child = terminated_clears_slot(slot_pid, pid);
    if was_current_child {
        guard.take();
        // `warn`, not `info`: this clear is what makes the NEXT Quit read
        // "no owned child" and skip the flush, and in release the log floor is
        // Warn — so at `info` the decision left no trace on the build the smoke
        // checklist is run against. The `else` arm below stays `info`: leaving a
        // newer child in place is the routine bookkeeping of a restart and
        // changes nothing about whether work is flushed.
        log::warn!("Sidecar pid {pid} terminated — cleared the owned-child slot; a Quit from here has nothing to flush");
    } else {
        log::info!(
            "Sidecar pid {pid} terminated — slot holds {slot_pid:?}, leaving it (newer child)"
        );
    }
    was_current_child
}

/// Clear the owned-child slot when the child we stored has died.
///
/// Nothing else does this: before #1756 the drain task's `Terminated` arm set a
/// local flag only, so after a sidecar crash the slot kept a dead handle and
/// `owns_child` stayed true. That mattered once Quit started POSTing:
/// `SHUTDOWN_URL` names a fixed :3479, so we would have shut down whatever now
/// listens there (a `tandem start`, a second app-data instance).
///
/// Deliberately does NOT kill anything — the child is already gone, and a kill
/// attached to this aliasing window is the bug above with a weapon.
fn on_child_terminated_in(state: &SidecarState, pid: u32) -> bool {
    clear_terminated_slot(&state.0, pid)
}

/// `AppHandle` wrapper for `on_child_terminated_in`. The drain task is
/// `'static`, so it cannot hold a `State<'_, SidecarState>`; it holds a cloned
/// handle and resolves the state here.
/// Returns whether the terminated pid was the child we currently own — the
/// `was_current_child` input to `crash_restart_decision` (#1809). An unmanaged
/// `SidecarState` answers `false`: we cannot show this was our live child, and
/// the restart decision must fail toward not touching anything.
fn on_child_terminated(handle: &tauri::AppHandle, pid: u32) -> bool {
    match handle.try_state::<SidecarState>() {
        Some(state) => on_child_terminated_in(state.inner(), pid),
        None => {
            log::warn!("Sidecar pid {pid} terminated — SidecarState unmanaged, nothing to clear");
            false
        }
    }
}

/// The graceful stop attempted from `RunEvent::Exit`, and the token that proves
/// it was attempted.
///
/// A private submodule, not a bare struct in `sidecar.rs`: a witness defined in
/// the parent module is constructible by the parent, which is exactly the code
/// it is supposed to constrain. Privacy runs downward, so `GracefulAttempted`'s
/// private field is unreachable from `shutdown_sidecar_on_exit`.
mod graceful {
    use super::{
        build_http_client, graceful_stop_request, Endpoints, GracefulStop, SidecarState,
        HTTP_CLIENT_TIMEOUT,
    };
    use std::panic::AssertUnwindSafe;
    use std::time::Duration;
    use tauri::Manager;

    /// Unconstructible outside this module: the field is private and there is no
    /// public constructor.
    pub(super) struct GracefulAttempted(());

    /// What the attempt actually did — rendered into the single exit verdict
    /// line, so "0 ms, verdict=Skipped, owned_child=false" is distinguishable
    /// from a real flush. A smoke check that greps static banner strings is
    /// defeated by any edit that keeps the strings (#1746); the verdict is the
    /// half that cannot be kept while changing what happened.
    pub(super) struct Outcome {
        pub(super) attempted: bool,
        pub(super) timed_out: bool,
        pub(super) owned_child: bool,
        /// True when EITHER `prepare` or the attempt body panicked. Threading
        /// the prepare half through matters because a panicked `prepare`
        /// degrades to `Prep { owned_child: false, client: None }`, which the
        /// clientless early return below used to report as `panicked=false` —
        /// byte-identical to "there was simply no HTTP client", on exactly the
        /// run where the cause needs to be visible.
        pub(super) panicked: bool,
        /// `None` when no `StopReport` came back: the outer budget fired
        /// mid-flight, the body panicked, or there was no HTTP client to try
        /// with. Rendered as `verdict=none`.
        pub(super) verdict: Option<GracefulStop>,
        /// What the 2xx body said, and `None` whenever we did not read it — for
        /// any reason, including a successful POST whose body was truncated or
        /// carried no such field. Rendered as `already_in_progress=unknown`.
        /// Stated as one rule rather than a list of unknown cases, because every
        /// enumeration so far has let `Some(false)` come back on a case it did
        /// not name.
        pub(super) already_in_progress: Option<bool>,
    }

    /// Everything the attempt needs off the `AppHandle`, read **before** the
    /// attempt so that `attempt` itself is `AppHandle`-free and therefore
    /// unit-testable. Windows are hidden here too — see `prepare`.
    pub(super) struct Prep {
        pub(super) owned_child: bool,
        /// The owned child's pid, for the shutdown target's identity check
        /// (#1812). `None` means "no check" — today's behaviour — which is what
        /// a panicked `prepare` and an unmanaged `SidecarState` both degrade to.
        pub(super) owned_child_pid: Option<u32>,
        /// `None` only when there is no managed client and building one failed.
        pub(super) client: Option<reqwest::Client>,
        /// `prepare`'s `catch_unwind` fired. Carried so the verdict line cannot
        /// claim `panicked=false` about a run that panicked before the attempt.
        pub(super) panicked: bool,
        /// `SIDECAR_SHUTTING_DOWN` at exit time — an update install's
        /// pre-install stop already emptied the slot and is still holding the
        /// latch, so an empty slot here is expected rather than a lost flush.
        /// See `graceful_stop_request`'s `skip_expected`.
        pub(super) skip_expected: bool,
    }

    /// Hide the windows and read what the attempt needs off the handle.
    ///
    /// Hide every window BEFORE blocking: `cleanup_before_exit` — which is what
    /// hides them on Windows — runs AFTER this callback returns (`tauri`
    /// `app.rs`, the `RuntimeRunEvent::Exit` arm), so without this a tray Quit
    /// leaves a live, unresponsive window on screen for the whole budget and
    /// Windows paints "Not Responding" past HungAppTimeout. `hide()` from the
    /// main thread is handled inline, so it still works with the loop being
    /// destroyed.
    ///
    /// Every read here is a `try_state` or a poison-tolerant lock, so none of
    /// them panics on unmanaged state. It still carries its own `catch_unwind`
    /// for the same reason `attempt` does — on macOS this whole callback runs
    /// inside tao's `applicationWillTerminate:`, where an unwind is abort/UB
    /// rather than "skips the rest", and `webview_windows()` takes a lock this
    /// code does not own. A panic here degrades to "no client, nothing owned",
    /// which `attempt` reports as `attempted=false, verdict=none, panicked=true`
    /// — the last field is carried on `Prep` precisely so that line is not
    /// indistinguishable from a clean run that simply had no client.
    pub(super) fn prepare(handle: &tauri::AppHandle) -> Prep {
        std::panic::catch_unwind(AssertUnwindSafe(|| prepare_inner(handle))).unwrap_or_else(
            |payload| {
                log::error!(
                    "Exit: preparing the graceful stop panicked ({}) — skipping to the hard kill",
                    panic_detail(payload.as_ref())
                );
                Prep {
                    owned_child: false,
                    owned_child_pid: None,
                    client: None,
                    panicked: true,
                    // Unknown; assume the loud branch. A false "unsaved edits
                    // are NOT flushed" alongside a panic line is the harmless
                    // direction — silence next to a panic is not.
                    skip_expected: false,
                }
            },
        )
    }

    fn prepare_inner(handle: &tauri::AppHandle) -> Prep {
        for window in handle.webview_windows().values() {
            if let Err(e) = window.hide() {
                // `warn`, not `debug`: `debug` is below the floor in EVERY build
                // (dev is Info, release is Warn), so this line existed nowhere.
                log::warn!("Exit: could not hide window before shutdown: {e}");
            }
        }

        let owned_child_pid = handle
            .try_state::<SidecarState>()
            .and_then(|state| match state.0.lock() {
                Ok(guard) => guard.as_ref().map(|child| child.pid()),
                Err(poisoned) => poisoned.into_inner().as_ref().map(|child| child.pid()),
            });
        let owned_child = owned_child_pid.is_some();

        // Reuse the managed client so the exit path inherits the same 5s timeout
        // the budget arithmetic assumes. Never `unwrap()` the fallback build: a
        // failure there must skip to the kill, not abort inside an ObjC frame.
        let client = match handle.try_state::<reqwest::Client>() {
            Some(client) => Some(client.inner().clone()),
            None => match build_http_client(HTTP_CLIENT_TIMEOUT) {
                Ok(client) => Some(client),
                Err(e) => {
                    log::warn!("Exit: no HTTP client ({e}) — skipping the graceful stop");
                    None
                }
            },
        };

        Prep {
            owned_child,
            owned_child_pid,
            client,
            panicked: false,
            skip_expected: super::SIDECAR_SHUTTING_DOWN.load(std::sync::atomic::Ordering::Acquire),
        }
    }

    /// Run the bounded graceful stop on the calling (main) thread.
    ///
    /// `block_on` is safe here: `tauri::async_runtime` is a never-dropped
    /// multi-thread tokio runtime and `main` is a plain `fn main` with no
    /// runtime `enter()` guard, so there is no "cannot block the current thread
    /// from within a runtime" panic and nothing in the awaited path touches the
    /// event loop (every await is tokio IO/time; no lock is held across one).
    ///
    /// The `catch_unwind` is not defensive tidiness. On macOS this runs inside
    /// tao's `applicationWillTerminate:`, i.e. inside an ObjC frame, where an
    /// unwind is abort/UB rather than "skips the rest".
    ///
    /// **No `AppHandle` on purpose.** `owned_child` and the `Endpoints` are
    /// parameters rather than reads of module state precisely so this function
    /// can be driven by a unit test against a loopback listener — which is what
    /// catches the neutered attempt (zero budget, `timeout(1ms)`, a skipped
    /// POST) that the witness token cannot. The budget and deadline are
    /// interpolated from the PARAMETERS, never from `EXIT_GRACEFUL_BUDGET_SECS`:
    /// logging the constant while running a different value is exactly how a
    /// neutered call site would print "budget 17s".
    pub(super) fn attempt(
        prep: Prep,
        budget: Duration,
        deadline_secs: u64,
        endpoints: Endpoints<'_>,
    ) -> (Outcome, GracefulAttempted) {
        let Prep {
            owned_child,
            owned_child_pid,
            client,
            panicked: prep_panicked,
            skip_expected,
        } = prep;
        let Some(client) = client else {
            return (
                Outcome {
                    attempted: false,
                    timed_out: false,
                    owned_child,
                    // A panicked `prepare` also arrives here, with no client.
                    // Reporting `false` made the two indistinguishable.
                    panicked: prep_panicked,
                    verdict: None,
                    // No 202 was read here either — same one-arm rule.
                    already_in_progress: None,
                },
                GracefulAttempted(()),
            );
        };
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let budget_secs = budget.as_secs_f64();
            log::info!("Exit: stopping sidecar gracefully (budget {budget_secs}s, deadline {deadline_secs}s)");
            // **`timeout()` is constructed INSIDE the async block, not passed
            // into `block_on` as an argument.** `tokio::time::timeout` builds a
            // `Sleep`, and `Sleep::new_timeout` calls `scheduler::Handle::
            // current()` eagerly — which panics with "there is no reactor
            // running" when there is no runtime on the calling thread. An
            // argument is evaluated BEFORE `block_on` enters the runtime, and
            // this runs on the tao main thread, so the argument form panicked
            // every time: `catch_unwind` swallowed it, the outcome came back
            // `panicked`, and the hard kill ran with no flush — #1756 intact
            // behind a fix that looked right. Wrapping it in an `async` block
            // defers construction to the first poll, which is inside the
            // runtime. `graceful_attempt_posts_and_waits_for_the_reply` is what
            // found this and is what keeps it found.
            match tauri::async_runtime::block_on(async {
                tokio::time::timeout(
                    budget,
                    graceful_stop_request(
                        &client,
                        deadline_secs,
                        endpoints,
                        owned_child,
                        owned_child_pid,
                        skip_expected,
                    ),
                )
                .await
            }) {
                Ok(report) => Outcome {
                    attempted: true,
                    timed_out: false,
                    owned_child,
                    panicked: prep_panicked,
                    verdict: Some(report.verdict),
                    already_in_progress: report.already_in_progress,
                },
                Err(_) => {
                    log::warn!(
                        "Exit: graceful sidecar stop exceeded its {budget_secs}s budget — hard kill follows"
                    );
                    Outcome {
                        attempted: true,
                        timed_out: true,
                        owned_child,
                        panicked: prep_panicked,
                        verdict: None,
                        // The budget fired mid-flight: the POST may or may not
                        // have been answered, so this is unknown, not false.
                        already_in_progress: None,
                    }
                }
            }
        }));
        let outcome = result.unwrap_or_else(|payload| {
            // Carry the payload into the line. On the Windows GUI subsystem
            // stderr is a closed handle and no `panic::set_hook` is installed,
            // so the default hook's message goes nowhere — dropping the payload
            // here (`|_|`) meant a panicking exit logged no cause at all.
            let detail = panic_detail(payload.as_ref());
            log::error!(
                "Exit: graceful sidecar stop panicked ({detail}) — falling back to the hard kill"
            );
            Outcome {
                // The attempt WAS made — it panicked partway. Reporting
                // `attempted: false` here manufactured the exact "nothing
                // happened" line the verdict is supposed to distinguish.
                attempted: true,
                timed_out: false,
                owned_child,
                panicked: true,
                verdict: None,
                // Unwound partway through; whether the 202 was read is unknown.
                already_in_progress: None,
            }
        });
        (outcome, GracefulAttempted(()))
    }

    /// The two payload shapes `panic!` produces in practice.
    fn panic_detail(payload: &(dyn std::any::Any + Send)) -> String {
        if let Some(s) = payload.downcast_ref::<&'static str>() {
            (*s).to_string()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        }
    }
}

/// `RunEvent::Exit` handler (#1756).
///
/// `RunEvent::Exit` rather than `ExitRequested` because it is the one event
/// every quit gesture reaches: macOS ⌘Q / Dock Quit go through
/// `applicationWillTerminate:` -> `LoopDestroyed` and never raise
/// `ExitRequested`, the Linux no-tray window close raises `ExitRequested`
/// twice, and `prevent_exit()` is a no-op for a restart-coded exit.
///
/// Before this, Quit was a bare `kill_sidecar`, discarding up to ~60s of
/// unsaved edits, the tab set, and leaving the store lock behind.
pub(crate) fn shutdown_sidecar_on_exit(app: &tauri::AppHandle) {
    let started = std::time::Instant::now();
    let (outcome, proof) = exit_sequence(|| graceful::prepare(app), Endpoints::PRODUCTION);
    // The verdict goes out BEFORE the kill, not after. `kill_sidecar_inner`
    // carries no `catch_unwind` of its own, and on macOS this whole function
    // runs inside an ObjC frame where an unwind aborts rather than skipping the
    // rest — so a verdict logged after it would be lost on precisely the run
    // that most needs it. `elapsed` therefore measures the graceful attempt,
    // which is the number the smoke row is reading anyway.
    log::warn!("{}", exit_verdict_line(started.elapsed(), &outcome));
    // Unconditional, and outside the `catch_unwind` inside `attempt`, so a
    // panicked graceful stop still ends with the child dead.
    kill_sidecar_on_exit(app, proof);
}

/// The `AppHandle`-free middle of the exit sequence: latch `EXITING`, prepare,
/// then run the bounded graceful stop with the parameters a real Quit uses.
///
/// **Hoisted out of `shutdown_sidecar_on_exit` because that function's body is
/// reachable by no test** — it needs an `AppHandle` — and three edits inside it
/// re-break #1756 while the whole suite stays green: passing
/// `Duration::from_millis(1)` instead of `EXIT_GRACEFUL_BUDGET` (every Quit then
/// times out in 1 ms and hard-kills), forwarding a zero deadline, and deleting
/// the `EXITING` latch (the respawn race returns). `graceful::attempt` being
/// well covered does not help: the defect lives in what the caller HANDS it.
///
/// So `prepare` and `endpoints` are parameters, and nothing else is: pointed at
/// a loopback listener, the forwarded budget and deadline become *observable*
/// rather than merely asserted-equal at a call site. A 1 ms budget cannot await
/// a reply that arrives 200 ms later, and a zero deadline sends
/// `wait_for_server_gone` through a loop body that never runs, so
/// `exit_sequence_forwards_the_budget_and_deadline_a_real_quit_uses` reports
/// `timed_out` / `verdict=TimedOut` where a real Quit reports a flush. `prepare`
/// is a closure rather than a ready-made `Prep` so the `EXITING`-before-prepare
/// ordering is observable too, not just the flag's final value.
///
/// The residual is the two arguments bound at the call site above, alongside the
/// already documented `RunEvent::Exit` arm in `lib.rs`.
fn exit_sequence(
    prepare: impl FnOnce() -> graceful::Prep,
    endpoints: Endpoints<'_>,
) -> (graceful::Outcome, graceful::GracefulAttempted) {
    // One-way, and set BEFORE anything that takes the SidecarState lock — which
    // `prepare` does, to read `owned_child`. That ordering is what closes the
    // respawn race: either the store site sees the flag under the lock and kills
    // its fresh child, or the kill sees the stored child. The residual is a
    // child between `cmd.spawn()` and the lock at the instant the process exits
    // — unavoidable, and covered by the job object on Windows.
    EXITING.store(true, Ordering::Release);
    let prep = prepare();
    graceful::attempt(
        prep,
        EXIT_GRACEFUL_BUDGET,
        GRACEFUL_SHUTDOWN_DEADLINE_SECS,
        endpoints,
    )
}

/// The one line that has to reach `tandem.log` on an installed build.
///
/// **`warn`, and a single line, because of the release log floor.** `lib.rs`
/// builds `tauri_plugin_log` at `LevelFilter::Warn` in release, so every
/// `log::info!` on the graceful path — including "Sidecar exited gracefully
/// after /api/shutdown" — is invisible on exactly the build
/// `docs/release-smoke-checklist.md` is run against. Three greps over three
/// `info!` strings would have passed on a dev build and found nothing on an
/// installer.
///
/// Built as a pure function so the format can be pinned by
/// `verdict_line_carries_the_substrings_the_smoke_checklist_greps`: the
/// checklist's grep and this string must agree byte-for-byte, and a test is the
/// only thing that keeps them agreeing (#1746).
fn exit_verdict_line(elapsed: std::time::Duration, outcome: &graceful::Outcome) -> String {
    format!(
        "Exit: sidecar shutdown complete (elapsed={}ms, verdict={}, attempted={}, timed_out={}, owned_child={}, already_in_progress={}, panicked={})",
        elapsed.as_millis(),
        outcome.verdict.map_or("none", GracefulStop::as_str),
        outcome.attempted,
        outcome.timed_out,
        outcome.owned_child,
        // `unknown` is a third value on purpose: `false` here used to be
        // indistinguishable from "we read a 202 that said false".
        outcome
            .already_in_progress
            .map_or("unknown", |v| if v { "true" } else { "false" }),
        outcome.panicked
    )
}

/// The one HTTP client the shell uses, and **every URL it touches is
/// `127.0.0.1` by construction** — health polls, `/api/open`, and the
/// `/api/shutdown` POST that #1756 put on the data-loss path.
///
/// `.no_proxy()` is load-bearing, not tidiness. reqwest 0.12 leaves
/// `auto_sys_proxy` on by default and hyper-util's proxy matcher has **no
/// loopback exemption** — a host is bypassed only through an explicit
/// `NO_PROXY`. So on a machine that exports `http_proxy=http://proxy.corp:8080`
/// into the app's environment, `POST http://127.0.0.1:3479/api/shutdown` is sent
/// to the corporate proxy, the sidecar never sees it, and the Quit flush
/// silently does not happen while the verdict line still reads plausibly.
pub(crate) fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))
}

/// What a `start_sidecar` success actually was.
///
/// **Never overload `Ok(())`.** A decline is not a start, and the two consumers
/// that used to read it as one both misreported: "Retry Server Start" logged
/// "Server-start retry succeeded" and ran an update check on the one dialog
/// whose job is to say the server did not start, and `restart_sidecar` — which
/// has already cleared `SIDECAR_HEALTHY` and the startup rejection in its
/// command body — left the Restart button looking like it worked while opens
/// queued into a queue with no consumer (#1416's condition).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SpawnOutcome {
    /// A healthy sidecar is available: we spawned one, or (debug builds only) an
    /// external `dev:standalone` server was already answering `/health`.
    Started,
    /// `spawn_allowed()` was false — an exit or an update install is in flight —
    /// so no child was spawned and none will be. **Not a failure and not a
    /// success**; the caller decides what to surface, and during an exit the
    /// answer is "nothing".
    Declined,
}

/// The unconditional environment the sidecar child is launched with.
///
/// Extracted from `start_sidecar`'s builder chain so the one line that carries
/// the app-data separation is observable by a test (#1787). The `Option`-gated
/// pairs (`TANDEM_AUTH_TOKEN`, `TANDEM_CHANNEL_DIST`, `TANDEM_STDIO_BRIDGE_DIST`)
/// stay at the call site.
///
/// `TANDEM_DATA_DIR` and `TANDEM_APP_DATA_DIR` take the SAME value and mean
/// different things: the first names the *resource/sample* base, the second the
/// *state* root that `resolveAppDataDir()` actually reads. Only the first was
/// ever set, so the desktop sidecar and an npm `tandem` shared one state root —
/// sessions, `last-seen-version`, `integrations.json`, the annotation envelope
/// dir, doc backups and (once the gate is live) the license files (#1787).
/// `strip_win_prefix` is applied by the caller; keep it.
///
/// Pinning the listening addresses is separate and older. **`tauri-plugin-shell`
/// DOES inherit the parent environment**: `Command::new`
/// (`tauri-plugin-shell-2.3.5/src/process/mod.rs:162-179`) never calls
/// `env_clear()`; `env_clear` (`:205-208`) runs only when the caller asks;
/// `spawn` (`:305-320`) hands a plain `std::process::Command` to
/// `SharedChild::spawn`, which inherits by default. So an ambient
/// `TANDEM_MCP_PORT` in the environment that launched the desktop app reached
/// the child and moved it off :3479, after which the shell missed its own child
/// on every health poll and — after #1756 — POSTed `/api/shutdown` at whatever
/// else answered :3479 on **every Quit**. Setting these explicitly makes the
/// child's addresses the ones `HEALTH_URL` / `SHUTDOWN_URL` / `WS_PORT` /
/// `MCP_PORT` name, and since #1825 those expand from one macro pair. The
/// POST's identity check now exists (#1812) but is positive-only: a pid-less
/// body or an unreachable `/health` still POSTs.
///
/// That same inheritance is why `TANDEM_TAURI_SIDECAR` is NOT the provenance
/// discriminant — it reaches every descendant. The `--tauri-sidecar` argv flag
/// beside `server_js_str` is (#1758, #1787); this variable is kept unchanged
/// for its existing consumers.
///
/// **`NODE_ENV=production` on release builds only (#1822 item 6).** Without it
/// Express and `finalhandler` default to `development` and put `err.stack` in
/// their HTML error pages. A debug / `cargo tauri dev` build gets no `NODE_ENV`
/// from here, so the server's dev-only paths (`supervisor.ts`'s
/// `reaper/target/release` fallback) keep working there. The server's
/// `childEnv` strips it again before spawning the launched Claude Code, where
/// it would make an `npm install` skip devDependencies.
fn sidecar_env_pairs(app_data_dir: &str, release_build: bool) -> Vec<(&'static str, String)> {
    let mut pairs = vec![
        ("TANDEM_TAURI_SIDECAR", "1".to_string()),
        ("TANDEM_DATA_DIR", app_data_dir.to_string()),
        ("TANDEM_APP_DATA_DIR", app_data_dir.to_string()),
        ("TANDEM_PORT", WS_PORT.to_string()),
        ("TANDEM_MCP_PORT", MCP_PORT.to_string()),
        ("TANDEM_BIND_HOST", SIDECAR_BIND_HOST.to_string()),
    ];
    if release_build {
        pairs.push(("NODE_ENV", "production".to_string()));
    }
    pairs
}

/// The Linux sidecar command (#1988): `tandem-reaper --exec-with-pdeathsig
/// <this pid> <node-sidecar> <server.js> --tauri-sidecar`, or plain
/// `node-sidecar <server.js> --tauri-sidecar` when the bundled reaper cannot be
/// the trampoline (missing, an empty stub, or too old — `trampoline_available`
/// probes until it answers yes and logs the first no). Both paths come from the
/// plugin's own sidecar resolution, so the program the trampoline execs is
/// byte-identical to the one a direct spawn would run.
#[cfg(target_os = "linux")]
async fn linux_sidecar_command(
    handle: &tauri::AppHandle,
    server_js: &str,
) -> Result<tauri_plugin_shell::process::Command, String> {
    let sidecar = || {
        handle
            .shell()
            .sidecar(SIDECAR_BIN_NAME)
            .map_err(|e| format!("Failed to create sidecar command: {e}"))
    };
    let direct = sidecar()?.args([server_js, "--tauri-sidecar"]);
    let reaper_path = match handle.shell().sidecar(sidecar_anchor::REAPER_BIN_NAME) {
        Ok(c) => std::path::PathBuf::from(std::process::Command::from(c).get_program()),
        Err(e) => {
            log::warn!("tandem-reaper unresolved ({e}) — starting the sidecar directly (#1988)");
            return Ok(direct);
        }
    };
    if !sidecar_anchor::trampoline_available(&reaper_path).await {
        return Ok(direct);
    }
    let node_path = std::process::Command::from(sidecar()?).get_program().to_owned();
    let trampoline = handle
        .shell()
        .sidecar(sidecar_anchor::REAPER_BIN_NAME)
        .map_err(|e| format!("Failed to create the reaper command: {e}"))?
        .args(sidecar_anchor::pdeathsig_exec_args(
            std::process::id(),
            &node_path,
            server_js,
        ));
    Ok(trampoline)
}

/// Spawn the Node.js sidecar and wait for the health endpoint.
/// Retries up to MAX_RESTARTS times with exponential backoff on crash.
///
/// **Returns `Ok(SpawnOutcome::Declined)` when the app is shutting down**
/// (#1756), rather than the terminal `Err` after the retry loop: that `Err`
/// reaches `restart_sidecar`'s failure arm (`report_pending_opens_with(.., true,
/// ..)` plus an emitted `sidecar-restart-failed`) and the "Retry Server Start"
/// dialog, i.e. a user-facing rejection raised while the app is quitting.
/// `Declined` is neither, and every caller must match on it.
pub(crate) async fn start_sidecar(
    handle: &tauri::AppHandle,
    client: &reqwest::Client,
    cold_start_file: Option<&std::path::Path>,
) -> Result<SpawnOutcome, String> {
    // FIRST statement, before the debug fast path below returns: this call IS the
    // new attempt, so any earlier give-up verdict is withdrawn here. A clear
    // written after the fast path would never run on it. See `begin_start_attempt`.
    begin_start_attempt(handle.state::<PendingOpens>().inner());

    // Debug-only: skip spawn if a server is already running (e.g. `npm run dev:standalone`
    // alongside `cargo tauri dev`). In release builds the installed app must own its
    // sidecar exclusively — a stale `tsx watch` dev session, an older release process,
    // or any other listener on the MCP/WS ports can answer /health but be incompatible
    // with this app's auth token / session state, leaving the UI stuck on "Disconnected".
    // The sidecar's own `freePort()` step on start handles port conflicts cleanly.
    if cfg!(debug_assertions) && check_health(client).await {
        log::info!("Server already healthy — skipping sidecar spawn (debug build)");
        // Promote + drain here too, or this early return is a silent hole: the
        // server IS healthy, we just did not spawn it, so `SIDECAR_HEALTHY` would
        // stay false forever and every Apple-Event open would queue with no
        // consumer — no tab, no toast, and nothing above the release log floor.
        // Dev-only, but it is the one door in #1416 with nothing on screen at all.
        let drained = promote_healthy_and_drain(handle.state::<PendingOpens>().inner());
        post_batch_for_app("drain", handle.clone(), drained, RejectionBatch::default()).await;
        return Ok(SpawnOutcome::Started);
    }

    let resource_dir = handle
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to resolve resource dir: {e}"))?;
    let server_js = resource_dir.join("dist/server/index.js");
    let server_js_str = strip_win_prefix(&server_js);

    let app_data_dir = handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    let app_data_dir_str = strip_win_prefix(&app_data_dir);

    // Obtain or create the auth token before spawning — the Node sidecar
    // reads TANDEM_AUTH_TOKEN and skips its own generation when it's present.
    // Token-less is acceptable for now; PR b will enforce it.
    let auth_token: Option<String> = match token_store::get_or_create_token() {
        Ok(token) => Some(token),
        Err(e) => {
            log::error!("Failed to obtain auth token (sidecar will start token-less): {e}");
            None
        }
    };

    // Resolve the bundled channel-shim path and inject it as TANDEM_CHANNEL_DIST
    // so the Node server can register Claude Code's push transport from the
    // correct resource-dir path. On a desktop bundle the server's own
    // package-root derivation resolves OUTSIDE the resource dir, so without this
    // the channel shim silently fails to register (real-time push degrades to
    // polling). Replaces the /api/setup startup round-trip removed in #477 PR
    // 3c-ii-c. None = no built channel artifact (source dev) → server falls back
    // to its package-root derivation.
    let channel_dist: Option<String> = resolve_channel_dist(handle);
    // Warn once before the restart loop begins — not repeated on each restart attempt.
    if channel_dist.is_none() {
        log::warn!("Channel shim path unresolved — Claude Code push may fall back to polling");
    }

    // Same problem, different artifact: the `tandem` stdio entry Tandem writes
    // for Claude Desktop needs an absolute script path, or it falls back to a
    // bare `npx` the client cannot resolve on a GUI-launched PATH. Deliberately
    // a SEPARATE Option from `channel_dist` — a partial `dist/` can carry one
    // and not the other, and folding them together would let a missing channel
    // bundle silently disable the stdio fix.
    let stdio_bridge_dist: Option<String> = resolve_stdio_bridge_dist(handle);
    if stdio_bridge_dist.is_none() {
        log::warn!(
            "stdio-bridge path unresolved — the Claude Desktop MCP entry will fall back to npx"
        );
    }

    for attempt in 0..=MAX_RESTARTS {
        // Cheap early-out. This is the courtesy check, NOT the one that closes
        // the race — that one is under the SidecarState lock at the store site
        // below, because the flag can be set at any point between here and
        // there. #1756.
        if !spawn_allowed() {
            // `warn`, not `info`: the release log floor is Warn, and
            // `docs/release-smoke-checklist.md`'s respawn-guard row greps for
            // this string against a built install. It is also the LIKELY branch
            // of that row — a Quit during a restart usually finds
            // `spawn_allowed()` already false here, and the store-site `warn!`
            // below only fires in the sub-second race window. At `info` the
            // common case emitted no line at all and the row read as a failure.
            log::warn!("start_sidecar: shutdown in progress — not spawning");
            return Ok(SpawnOutcome::Declined);
        }
        if attempt > 0 {
            let backoff = Duration::from_secs(2u64.pow(attempt - 1));
            log::warn!(
                "Sidecar crashed — restarting (attempt {attempt}/{MAX_RESTARTS}, backoff {backoff:?})"
            );
            tokio::time::sleep(backoff).await;
        }

        // `--tauri-sidecar` is the provenance discriminant the server reads
        // (#1758, #1787). It is argv rather than an env var deliberately:
        // `TANDEM_TAURI_SIDECAR` below is inherited by every DESCENDANT of
        // this child, so an npm `tandem` run from an auto-launched Claude
        // Code session's own shell would otherwise claim the sidecar's
        // carve-outs. Argv is not inherited by grandchildren.
        #[cfg(not(target_os = "linux"))]
        let mut cmd = handle
            .shell()
            .sidecar(SIDECAR_BIN_NAME)
            .map_err(|e| format!("Failed to create sidecar command: {e}"))?
            .args([server_js_str.as_str(), "--tauri-sidecar"]);
        // Linux (#1988): the same node-sidecar argv, behind the reaper's
        // exec-in-place trampoline, so the sidecar dies with this shell. See
        // `sidecar_anchor.rs`. The env chain below applies unchanged: the
        // trampoline passes its environment straight through `execv`. Windows
        // has its job object (below). macOS has neither: a force-quit shell
        // leaves this child alive until the next launch's `freePort`, an
        // accepted gap whose bound is relaunch recovery (#1988).
        #[cfg(target_os = "linux")]
        let mut cmd = linux_sidecar_command(handle, server_js_str.as_str()).await?;
        let release_build = !cfg!(debug_assertions);
        for (key, value) in sidecar_env_pairs(app_data_dir_str.as_str(), release_build) {
            cmd = cmd.env(key, value);
        }

        if let Some(ref token) = auth_token {
            cmd = cmd.env("TANDEM_AUTH_TOKEN", token.as_str());
        }
        // Per-launch shared secret for desktop ACP control/permission endpoints
        // (ADR-060 D5): never written to disk, handed only to the sidecar env
        // and to the trusted WebView via `get_desktop_acp_token` IPC.
        cmd = cmd.env(desktop_acp_token::DESKTOP_ACP_TOKEN_ENV, desktop_acp_token::desktop_acp_token());

        if let Some(ref cd) = channel_dist {
            cmd = cmd.env("TANDEM_CHANNEL_DIST", cd.as_str());
        }

        if let Some(ref sb) = stdio_bridge_dist {
            cmd = cmd.env("TANDEM_STDIO_BRIDGE_DIST", sb.as_str());
        }

        // Crash reporting (#921): forward the opt-in DSN so the sidecar reports
        // to the SAME Sentry/GlitchTip project as the shell (separate event
        // source). Passed explicitly because the shell reads it from its OWN
        // process env and the child's copy must match this launch's opt-in
        // state, not whatever was ambient — the plugin does inherit the parent
        // env (see the port block above), so this is a pin, not a bridge.
        // Unset → not forwarded → sidecar reporting stays off (default posture).
        if let Ok(dsn) = std::env::var(sentry_reporting::SENTRY_DSN_ENV) {
            if !dsn.trim().is_empty() {
                cmd = cmd.env(sentry_reporting::SENTRY_DSN_ENV, dsn);
            }
        }

        // Autostart deferral (#1236). Read fresh on EVERY attempt — unlike
        // TANDEM_OPEN_FILE below, this must NOT be pinned to `attempt == 0`.
        // If the user has already opened the window, the latch is clear and a
        // restarted sidecar starts the launcher normally; if they haven't, the
        // restarted sidecar keeps holding it. Either way the restart inherits
        // current reality rather than a snapshot from boot.
        if LAUNCHER_DEFERRED.load(Ordering::Acquire) {
            cmd = cmd.env("TANDEM_DEFER_LAUNCHER", "1");
        }

        // Cold-start file open from OS file association (Windows/Linux argv).
        // Only set on the first spawn — sidecar restarts must not re-trigger
        // an open (the file has already been registered in openDocuments).
        if attempt == 0 {
            if let Some(p) = cold_start_file {
                cmd = cmd.env("TANDEM_OPEN_FILE", p.to_string_lossy().as_ref());
            }
        }

        #[cfg(not(target_os = "linux"))]
        let spawned = cmd.spawn().map_err(|e| e.to_string());
        // Linux (#1988): fork on the anchor thread, never on this tokio
        // worker — the parent-death signal follows the forking THREAD, and
        // tokio retires threads. See `sidecar_anchor.rs`. If the anchor thread
        // never started, `cmd` is the direct command (the trampoline needs a
        // probe the anchor ran) and is spawned here instead, so a missing
        // anchor never leaves the sidecar unstartable.
        #[cfg(target_os = "linux")]
        let spawned = sidecar_anchor::run_on_anchor_or_inline(move || {
            cmd.spawn().map_err(|e| e.to_string())
        })
        .await
        .and_then(|r| r);
        let (rx, child) = spawned.map_err(|e| format!("Failed to spawn sidecar: {e}"))?;

        // Windows-only (#987): bind this sidecar to the kill-on-job-close job
        // object so it dies with the shell even on an ungraceful parent exit
        // (taskkill / crash / dev-runner rebuild) where RunEvent::Exit never
        // fires. Best-effort: a failure here only logs and falls back to the
        // graceful kill path — it never blocks startup. Done before `child` is
        // moved into SidecarState; the job holds its own reference to the
        // process. A restarted sidecar (new PID) re-assigns to the same job.
        #[cfg(target_os = "windows")]
        {
            let job = handle.state::<sidecar_job::SidecarJob>();
            job.assign(child.pid());
        }

        // Shared flag: drain task sets true on Terminated, health poll bails early
        let sidecar_dead = Arc::new(AtomicBool::new(false));
        let dead_flag = sidecar_dead.clone();

        // Captured BEFORE `child` is moved into `SidecarState` below, and keyed
        // per spawn attempt: the drain task uses it to clear the slot only when
        // the child that died is the child the slot holds (#1756).
        let child_pid = child.pid();
        // The task is `'static`, so it cannot borrow a `State<'_, SidecarState>`.
        let terminated_handle = handle.clone();

        // Forward sidecar output to Tauri log system for diagnostics
        tauri::async_runtime::spawn(async move {
            use tauri_plugin_shell::process::CommandEvent;
            let mut rx = rx;
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stdout(line) => {
                        log::debug!("[sidecar] {}", String::from_utf8_lossy(&line));
                    }
                    CommandEvent::Stderr(line) => {
                        log::warn!("[sidecar] {}", String::from_utf8_lossy(&line));
                    }
                    CommandEvent::Error(err) => {
                        log::error!("[sidecar] error: {err}");
                    }
                    CommandEvent::Terminated(status) => {
                        log::warn!("[sidecar] terminated: {status:?}");
                        dead_flag.store(true, Ordering::Release);
                        // Clear the owned-child slot so a crashed sidecar stops
                        // reading as "we own :3479". Pid-keyed, and no kill —
                        // see `on_child_terminated_in`. #1756.
                        //
                        // Its return value is the identity verdict, which is
                        // also the first and most important input to the
                        // steady-state crash decision below (#1809).
                        let was_current = on_child_terminated(&terminated_handle, child_pid);
                        // Bind and DROP the guard before the match. A
                        // `MutexGuard` created in a match scrutinee lives to the
                        // end of the match body, and this block sits inside a
                        // `tauri::async_runtime::spawn` future whose loop awaits
                        // — so a scrutinee-held `!Send` guard compiles today
                        // only because no arm awaits, and would break with an
                        // error naming the spawn the moment one did. Poisoning
                        // is recovered the way `clear_terminated_slot` does it.
                        let decision = {
                            let mut history =
                                CRASH_RESTARTS.lock().unwrap_or_else(|p| p.into_inner());
                            crash_restart_decision(
                                was_current,
                                crate::sidecar_is_healthy(),
                                spawn_allowed(),
                                &mut history,
                                std::time::Instant::now(),
                            )
                        };
                        match decision {
                            CrashRestartDecision::Ignore => {}
                            CrashRestartDecision::Deferred => {
                                // `warn`: on an installed build `info` is below
                                // the release log floor, and a backend that went
                                // away mid-install is exactly what an operator
                                // reading `tandem.log` after a failed update
                                // needs to find.
                                log::warn!(
                                    "[sidecar] crashed while spawns are suppressed — deferring the restart"
                                );
                                DEFERRED_CRASH.store(true, Ordering::Release);
                            }
                            CrashRestartDecision::Restart => {
                                log::warn!(
                                    "[sidecar] crashed after boot — restarting (up to {MAX_CRASH_RESTARTS} in {}s)",
                                    CRASH_RESTART_WINDOW.as_secs()
                                );
                                restart_sidecar_for(
                                    terminated_handle.clone(),
                                    RestartCause::PostBootCrash,
                                );
                            }
                            CrashRestartDecision::BreakerTripped => {
                                log::warn!(
                                    "[sidecar] more than {MAX_CRASH_RESTARTS} crash restarts in {}s — giving up",
                                    CRASH_RESTART_WINDOW.as_secs()
                                );
                                // Make the flags agree with reality. This is the
                                // one arm that leaves NO sidecar and none coming,
                                // and `SIDECAR_HEALTHY` is still true from the
                                // last successful boot — it is cleared in exactly
                                // one place, `clear_healthy_under_lock`, which
                                // only `restart_sidecar` calls. Without this the
                                // app keeps believing a permanently dead sidecar
                                // is healthy: `try_queue_or_post` takes
                                // `OpenRoute::PostNow` and a Finder open POSTs at
                                // a dead :3479 instead of queueing for the next
                                // successful start (#1416's own condition), and
                                // `await_sidecar_healthy` returns `true`
                                // immediately, releasing the deferred launcher
                                // against nothing.
                                //
                                // ORDER IS LOAD-BEARING, and it is the same order
                                // `restart_sidecar`'s own failure arm uses:
                                // `clear_healthy_under_lock` also CLEARS
                                // `SIDECAR_GAVE_UP` (it means "a new attempt is
                                // starting"), so the latch has to be set AFTER
                                // it. `report_pending_opens_with(.., true, ..)`
                                // is what sets it; it surfaces nothing when the
                                // queue is empty, which is the usual case here
                                // precisely because a healthy sidecar POSTs
                                // rather than queues.
                                let pending = terminated_handle.state::<PendingOpens>();
                                clear_healthy_under_lock(&pending);
                                report_pending_opens_with(pending.inner(), true, |code| {
                                    surface_startup_rejection(&terminated_handle, code)
                                });
                                // The same event a failed manual restart emits:
                                // `App.svelte` ignores the payload and hardcodes
                                // its toast, so this code is a log-side
                                // distinction only.
                                if let Err(emit_err) = terminated_handle
                                    .emit("sidecar-restart-failed", "SIDECAR_CRASH_BREAKER_TRIPPED")
                                {
                                    log::error!(
                                        "[sidecar] failed to emit crash-breaker event: {emit_err}"
                                    );
                                }
                            }
                        }
                        break;
                    }
                    other => {
                        log::debug!("[sidecar] unhandled event: {other:?}");
                    }
                }
            }
        });

        {
            let state = handle.state::<SidecarState>();
            let mut guard = state.0.lock().map_err(|e| format!("Lock poisoned: {e}"))?;
            // The load-bearing half of the respawn guard (#1756), re-read under
            // the very lock the exit path's kill takes. `EXITING` is set before
            // that kill, so either we see the flag here or the kill sees the
            // child we just stored — the window between them cannot swallow a
            // spawn. `child.kill()` directly rather than `kill_sidecar_inner`,
            // which would re-take this lock; the child is not in the slot yet.
            if !spawn_allowed() {
                log::warn!(
                    "start_sidecar: shutdown began while spawning — killing the fresh child (pid {child_pid})"
                );
                if let Err(e) = child.kill() {
                    log::error!("Failed to kill sidecar spawned during shutdown: {e}");
                }
                return Ok(SpawnOutcome::Declined);
            }
            *guard = Some(child);
        }

        let started = std::time::Instant::now();
        match wait_for_health(client, &sidecar_dead, child_pid).await {
            Ok(()) => {
                log::info!("Sidecar healthy after {:.1}s", started.elapsed().as_secs_f64());

                // Promote SIDECAR_HEALTHY=true AND drain the pending queue in
                // a single critical section over `PendingOpens` mutex. Then
                // POST the drained paths outside the lock (we can't hold a
                // std::sync::Mutex across .await). See docs on
                // `promote_healthy_and_drain` and `try_queue_or_post` for the
                // ordering argument that proves no path is orphaned.
                let drained = promote_healthy_and_drain(handle.state::<PendingOpens>().inner());
                post_batch_for_app("drain", handle.clone(), drained, RejectionBatch::default())
                    .await;

                return Ok(SpawnOutcome::Started);
            }
            Err(e) => {
                log::error!("Health check failed: {e}");
                kill_sidecar_inner(handle);
                if !wait_for_port_release(client, 1).await {
                    log::warn!("Port still held 1s after kill — backoff will provide additional buffer");
                }
            }
        }
    }

    // #1414's abandoned-queue warn used to live here. It has moved to
    // `report_pending_opens_with`, called from every `start_sidecar` caller —
    // this block sat AFTER the retry loop, so the five `?` bail-outs above
    // (resource_dir, app_data_dir, `.sidecar()`, `.spawn()`, the SidecarState
    // lock) returned before it and produced no evidence at all. It also TOOK the
    // queue, which destroyed the very paths the "Retry Server Start" button
    // exists to deliver (#1416). The queue is now retained; the caller reports
    // cover every exit, including this one.
    Err(format!(
        "Server failed to start after {MAX_RESTARTS} restart attempts"
    ))
}

/// The `pid` a `/health` body reports, if it reports one at all.
///
/// `None` covers a non-JSON body, a body with no `pid` key, and a `pid` that is
/// not a `u32` — all of which mean "this responder did not identify itself",
/// never "this responder is ours". `/health` publishes `pid` to loopback
/// callers only, which is every caller here.
fn health_body_pid(body: &str) -> Option<u32> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("pid")?
        .as_u64()?
        .try_into()
        .ok()
}

/// Largest `/health` body worth reading. A real one is well under 1 KB; the cap
/// is for another program on the port, which is asked again on every poll.
const MAX_HEALTH_BODY_BYTES: usize = 64 * 1024;

/// Read a `/health` body, or an empty string when it cannot be read or is too
/// large to be Tandem's.
async fn read_health_body(mut resp: reqwest::Response) -> String {
    let mut bytes: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if bytes.len() + chunk.len() > MAX_HEALTH_BODY_BYTES {
            return String::new();
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Is this the `/health` body of a Tandem older than the identity check?
///
/// The pid-less grace exists for that server alone. Without this test any
/// program answering 2xx on the port was taken for our sidecar: the real one
/// then exited on the busy port, which read as a crash after start-up, and the
/// user saw "restarted after a crash" three times instead of the dialog that
/// names the port. `transport` is what sets the body apart from the common
/// `{"status":"ok","version":"…"}` health check.
fn health_body_is_legacy_tandem(body: &str) -> bool {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    json.get("pid").is_none()
        && json["status"] == "ok"
        && json["version"].is_string()
        && json["transport"] == "http"
}

/// Poll the health endpoint until the child we spawned answers it.
/// Bails early if `sidecar_dead` is set (process terminated before becoming healthy).
async fn wait_for_health(
    client: &reqwest::Client,
    sidecar_dead: &AtomicBool,
    child_pid: u32,
) -> Result<(), String> {
    wait_for_health_at(client, HEALTH_URL, sidecar_dead, child_pid, HEALTH_TIMEOUT).await
}

/// `wait_for_health` with the URL and the bound as parameters.
///
/// Same seam as `check_health_at`: the URL exists so a test listener can be
/// substituted. The `timeout` is a parameter for a second reason — the elapsed
/// check uses `std::time::Instant`, which `tokio::time::pause()` cannot
/// advance, so a test of the mismatch path would otherwise cost the full
/// `HEALTH_TIMEOUT` (30s) on every required `rust-test` leg and in the pre-push
/// hook.
///
/// A 2xx is accepted immediately when the body identifies `child_pid`. A
/// MISMATCH is not an error — it is recorded and polling continues, so the
/// timeout is what decides. Two distinct warn lines, each emitted once per
/// distinct observed state: repeating either every 250 ms would bury the log.
///
/// **A pid-less body from an older TANDEM is accepted after
/// `PIDLESS_HEALTH_GRACE`, loudly.** Any other body without a pid is another
/// program (`health_body_is_legacy_tandem`) and is handled like a mismatch. Holding
/// out for the whole `HEALTH_TIMEOUT` bricks any shell paired with a Node `dist`
/// older than the identity check: `start_sidecar` retries `0..=MAX_RESTARTS`
/// into the same failure and then shows "Retry Server Start", which retries into
/// it again — ~2 minutes and no in-product recovery. That is not hypothetical
/// for developers (`target/debug/dist` is not hot-reloaded, so every
/// pre-existing one is stale) and it would make `src-tauri` and the bundled
/// `dist` a hard same-commit coupling in release builds, with "the app never
/// starts" as the failure mode. The grace costs the identity guarantee only
/// against a responder that cannot answer it at all; a CURRENT sidecar always
/// carries a pid, so a *different* current process still mismatches and still
/// never takes this arm.
async fn wait_for_health_at(
    client: &reqwest::Client,
    health_url: &str,
    sidecar_dead: &AtomicBool,
    child_pid: u32,
    timeout: Duration,
) -> Result<(), String> {
    let start = std::time::Instant::now();
    // Never longer than the overall bound, so a short test timeout still
    // reaches the grace arm rather than expiring first.
    let grace = std::cmp::min(PIDLESS_HEALTH_GRACE, timeout / 2);
    let mut last_error: Option<String> = None;
    let mut warned_about: Option<u32> = None;
    let mut warned_unidentified = false;
    let mut warned_foreign = false;
    while start.elapsed() < timeout {
        if sidecar_dead.load(Ordering::Acquire) {
            return Err("Sidecar process terminated before becoming healthy".to_string());
        }
        match client.get(health_url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body = read_health_body(resp).await;
                // A missing or unparseable `pid` is never "assume ours": an
                // unidentified responder is exactly the previous-process case
                // this check exists to catch.
                match health_body_pid(&body) {
                    Some(observed) if observed == child_pid => return Ok(()),
                    Some(observed) => {
                        last_error =
                            Some(format!("answered by pid {observed}, expected {child_pid}"));
                        if warned_about != Some(observed) {
                            warned_about = Some(observed);
                            log::warn!(
                                "health answered by a different process (pid {observed}, expected {child_pid}) — still waiting"
                            );
                        }
                    }
                    None if !health_body_is_legacy_tandem(&body) => {
                        last_error = Some("answered by a program that is not Tandem".to_string());
                        if !warned_foreign {
                            warned_foreign = true;
                            log::warn!(
                                "health answered by a program that is not Tandem — still waiting"
                            );
                        }
                    }
                    None => {
                        if start.elapsed() >= grace {
                            // Grace expired: accept, and say why in one line a
                            // bug report can carry. See the docblock — the
                            // alternative is an app that never starts.
                            log::warn!(
                                "health body still carries no pid after {}s — accepting UNVERIFIED (this sidecar predates the identity check; rebuild `dist` to restore it)",
                                grace.as_secs()
                            );
                            return Ok(());
                        }
                        last_error = Some("health body carries no pid".to_string());
                        if !warned_unidentified {
                            warned_unidentified = true;
                            // Under `cargo tauri dev` this is a stale
                            // `target/debug/dist`: the shell's OWN child answers
                            // without a pid. The fix is to rebuild `dist`.
                            log::warn!(
                                "health body carries no pid — this sidecar predates the identity check; waiting up to {}s before accepting it unverified",
                                grace.as_secs()
                            );
                        }
                    }
                }
            }
            Ok(resp) => {
                last_error = Some(format!("HTTP {}", resp.status()));
            }
            Err(e) => {
                last_error = Some(e.to_string());
            }
        }
        tokio::time::sleep(HEALTH_POLL_INTERVAL).await;
    }
    Err(format!(
        "Health endpoint not ready after {}s (last error: {})",
        timeout.as_secs(),
        last_error.unwrap_or_else(|| "none".to_string())
    ))
}

/// Single health check — returns true if server is already responding.
async fn check_health(client: &reqwest::Client) -> bool {
    check_health_at(client, HEALTH_URL).await
}

async fn check_health_at(client: &reqwest::Client, health_url: &str) -> bool {
    if let Ok(resp) = client.get(health_url).send().await {
        return resp.status().is_success();
    }
    false
}

/// Poll until the health endpoint stops responding (port released).
/// Returns true if released within the deadline, false on timeout.
pub(crate) async fn wait_for_port_release(client: &reqwest::Client, deadline_secs: u64) -> bool {
    wait_for_server_gone(client, deadline_secs, HEALTH_URL).await
}

/// `wait_for_port_release` with the polled URL as a parameter.
///
/// The parameter exists so `graceful_stop_request` can be pointed at a test
/// listener; `wait_for_port_release` keeps the no-URL signature its four other
/// callers use. Production callers pass `HEALTH_URL`, which `sidecar_url!` derives
/// from the spawn site's host and port (#1825).
async fn wait_for_server_gone(
    client: &reqwest::Client,
    deadline_secs: u64,
    health_url: &str,
) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(deadline_secs);
    while tokio::time::Instant::now() < deadline {
        if !check_health_at(client, health_url).await {
            return true;
        }
        tokio::time::sleep(HEALTH_POLL_INTERVAL).await;
    }
    false
}

/// One parsed `netstat -ano` TCP row, reduced to the fields that decide whether
/// it contends with our bind.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
struct NetstatRow {
    local_port: u16,
    /// True when the row is a listening socket. Windows LOCALIZES the State
    /// column, so this is not just a string compare: a foreign address of
    /// `0.0.0.0:0` / `[::]:0` is the structural signature of a listener and no
    /// connected state produces it.
    listening: bool,
    pid: u32,
}

/// Parse one `netstat -ano` line, keeping only rows that could block a bind on
/// our loopback address.
///
/// Two subtleties, both regression-tested:
/// - The port is taken from the LAST `:` of the local-address column, not by
///   substring match — a substring match also hits `:34790` and the `[::]` prefix.
/// - A listener on a specific non-loopback interface (WSL/Hyper-V vEthernet,
///   Docker, a VPN adapter) does NOT prevent a `127.0.0.1` bind, so naming it
///   would blame an innocent process for a failure it did not cause.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_netstat_row(line: &str) -> Option<NetstatRow> {
    // Proto | Local Address | Foreign Address | State | PID
    let cols: Vec<&str> = line.split_whitespace().collect();
    if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
        return None;
    }
    let (local_addr, local_port_str) = cols[1].rsplit_once(':')?;
    if !matches!(local_addr, "127.0.0.1" | "0.0.0.0" | "[::]" | "[::1]") {
        return None;
    }
    let local_port = local_port_str.parse::<u16>().ok()?;
    let foreign_port = cols[2].rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok());
    // The PID is parsed as u32, which is what makes it safe to interpolate into
    // the tasklist filter later: a u32's Display output is `[0-9]+` by
    // construction, so no metacharacter can survive. This is the typed
    // equivalent of the `/^\d+$/` guard in src/server/platform.ts.
    let pid = cols[4].parse::<u32>().ok()?;
    Some(NetstatRow {
        local_port,
        listening: cols[3].eq_ignore_ascii_case("LISTENING") || foreign_port == Some(0),
        pid,
    })
}

/// Shared scan behind the three `parse_netstat_*` functions below: find the
/// first row on one of `ports` that `keep` accepts. The filter is applied
/// inside the scan, not after it, so a row `keep` rejects (a PID-0 listener on
/// 3478) never hides a later row it accepts (a named listener on 3479).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn find_netstat_row(
    output: &str,
    ports: &[u16],
    keep: impl Fn(&NetstatRow) -> bool,
) -> Option<NetstatRow> {
    output.lines().find_map(|line| {
        let row = parse_netstat_row(line)?;
        (ports.contains(&row.local_port) && keep(&row)).then_some(row)
    })
}

/// Parse `netstat -ano` output for a process LISTENING on one of `ports`.
/// Returns the first `(port, pid)` match in output order.
///
/// A listening row with PID 0 is skipped: no process can be named or ended
/// from it (#2343), and `parseNetstatListeningPids` in `src/server/platform.ts`
/// skips it for the same reason, so `freePort()` never targets it either.
/// `parse_netstat_hidden_listener_port` reports that population instead.
///
/// Kept out of the `cfg(windows)` block so its tests run on every CI platform;
/// the allow keeps a non-Windows release build warning-free.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_netstat_listening_pid(output: &str, ports: &[u16]) -> Option<(u16, u32)> {
    find_netstat_row(output, ports, |row| row.listening && row.pid != 0)
        .map(|row| (row.local_port, row.pid))
}

/// Find a port held by a LIVE listener whose owner Windows will not disclose:
/// a listening row with PID 0 (#2343). On the machine that found it, loopback
/// listeners are listed with PID 0 or not listed at all (`netstat -ano` and
/// `Get-NetTCPConnection` alike, unelevated), including one the caller itself
/// holds, while a system listener such as :135 keeps its real PID.
///
/// It must be checked BEFORE the lingering scan. A live listener's old
/// connections often sit in TIME_WAIT on the same port, and reporting the port
/// as `Lingering` would tell the user to wait out a delay while a program holds it.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_netstat_hidden_listener_port(output: &str, ports: &[u16]) -> Option<u16> {
    find_netstat_row(output, ports, |row| row.listening && row.pid == 0).map(|row| row.local_port)
}

/// Find a port held by a lingering CONNECTION rather than by a live listener —
/// the Windows TIME_WAIT case.
///
/// This is the failure that motivated the whole change and it is invisible to
/// the function above: a killed listener leaves no LISTENING row, but its
/// accepted connections sit in TIME_WAIT (owner PID 0) and Windows still
/// refuses a fresh bind on that port. Without this pass the dialog falls back
/// to generic text in exactly the headline scenario.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_netstat_lingering_port(output: &str, ports: &[u16]) -> Option<u16> {
    find_netstat_row(output, ports, |row| !row.listening).map(|row| row.local_port)
}

/// Parse the image name out of `tasklist /NH /FO CSV` output.
///
/// Returns None for the `INFO: No tasks are running which match…` line that
/// tasklist prints — on exit code 0 — when the PID no longer exists.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_tasklist_image_name(output: &str) -> Option<String> {
    for line in output.lines() {
        let line = line.trim();
        // CSV rows are quoted: `"node.exe","12345","Console","1","50,000 K"`.
        // Anything not starting with a quote is a header, an INFO line, or an
        // ERROR line — never a row.
        let Some(rest) = line.strip_prefix('"') else {
            continue;
        };
        let Some((name, _)) = rest.split_once('"') else {
            continue;
        };
        if !name.is_empty() {
            return Some(name.to_string());
        }
    }
    None
}

/// Run a Windows system binary and capture stdout, or None on any failure.
///
/// Anchored through [`system_paths::system32_exe`] rather than resolved by the
/// loader: `Command::new("netstat")` searches the application directory ahead of
/// System32, and both binaries are guaranteed at the fixed path. That module
/// carries the full search order, and why the anchor comes from
/// `GetSystemDirectoryW` rather than `%SystemRoot%` — an env var the launching
/// process controls, which as a mitigation is weaker than the bare name it
/// replaces. CREATE_NO_WINDOW keeps a GUI-subsystem app from flashing a console
/// window.
///
/// Fails CLOSED when the system directory cannot be resolved: falling back to
/// the bare name would do exactly the unanchored lookup this exists to avoid.
/// Every caller degrades to generic text on None, so a skipped diagnostic costs
/// nothing. (`freePortWindows` in src/server/platform.ts makes the opposite
/// call, deliberately — its lookup is load-bearing for startup rather than
/// cosmetic, and Node cannot reach `GetSystemDirectoryW` without a native
/// module.)
#[cfg(target_os = "windows")]
fn run_system32_tool(exe: &str, args: &[&str]) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let program = crate::system_paths::system32_exe(exe)?;
    let output = std::process::Command::new(program)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    // netstat/tasklist both report "nothing matched" on exit 0, so a non-zero
    // status is a genuine tool failure and the parsers handle the empty case.
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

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

/// Describe what is holding one of `ports`.
///
/// Three populations, and the last one is the headline case:
///
/// 1. **A live listener** — a stale sidecar, a `npm run dev:server`, an
///    unrelated app. Nameable, and `freePort()` will terminate it on retry.
/// 2. **A live listener Windows reports as PID 0** (#2343) — something holds
///    the port, but it can be neither named nor ended. Re-verification below is
///    skipped for it: there is no tasklist lookup for the PID to change across.
/// 3. **A lingering connection (Windows TIME_WAIT)** — the update case. The old
///    sidecar is gone, so there is no LISTENING row and no owning process, but
///    Windows still refuses the bind. Nothing to kill; the retry works because
///    the state expires. Reporting this honestly is the difference between "we
///    don't know" and "wait a moment and try again".
///
/// Best-effort and read-only: every failure returns None and the caller falls
/// back to generic text. Blocking (up to three `Command::output()` calls) — async
/// callers must wrap it in `spawn_blocking` AND bound it with a timeout, since a
/// wedged netstat would otherwise delay the error dialog indefinitely.
///
/// The wording is deliberately hedged. Between the netstat lookup and the
/// tasklist lookup the PID can be recycled, and `docs/troubleshooting.md` tells
/// users to `taskkill` what we name here — so we re-verify that the same PID
/// still holds the same port before reporting, and still say "appears to be"
/// rather than asserting it.
#[cfg(target_os = "windows")]
fn describe_port_holder(ports: &[u16]) -> Option<PortHolder> {
    let netstat = run_system32_tool("netstat.exe", &["-ano"])?;

    let Some(first) = parse_netstat_listening_pid(&netstat, ports) else {
        // No nameable listener. A listener Windows hides the owner of comes
        // before the TIME_WAIT check: see `parse_netstat_hidden_listener_port`.
        if let Some(port) = parse_netstat_hidden_listener_port(&netstat, ports) {
            return Some(PortHolder::HiddenListener { port });
        }
        let port = parse_netstat_lingering_port(&netstat, ports)?;
        return Some(PortHolder::Lingering { port });
    };
    let (port, pid) = first;

    let name = run_system32_tool(
        "tasklist.exe",
        &["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"],
    )
    .and_then(|out| parse_tasklist_image_name(&out));

    // Re-verify: if the holder changed while we were looking it up, anything we
    // print is about a process that no longer owns the port.
    let second = parse_netstat_listening_pid(&run_system32_tool("netstat.exe", &["-ano"])?, ports);
    if second != Some(first) {
        log::debug!("Port holder changed during lookup — not reporting");
        return None;
    }

    Some(PortHolder::Listener { port, pid, name })
}

/// macOS and Linux: say WHICH port is taken, not by whom. A bind attempt needs
/// no external tool, and std sets `SO_REUSEADDR` on Unix, so a connection left
/// over from a previous run does not count as taken. The probe socket is closed
/// before this returns.
#[cfg(not(target_os = "windows"))]
fn describe_port_holder(ports: &[u16]) -> Option<PortHolder> {
    ports.iter().copied().find_map(|port| {
        match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)) {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                Some(PortHolder::HiddenListener { port })
            }
            _ => None,
        }
    })
}

/// Resolve the sidecar executable path (alongside the main binary).
///
/// Windows-only since #477 PR 3c-ii-c removed `resolve_setup_paths` (the
/// cross-platform caller) — the sole remaining consumer is the Windows-gated
/// `wait_for_sidecar_unlock`. Gated to avoid a dead-code warning elsewhere.
#[cfg(target_os = "windows")]
fn sidecar_exe_path() -> Result<std::path::PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("current_exe failed: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "exe path has no parent dir".to_string())?
        .to_path_buf();
    // No inner `cfg!(target_os = ...)` split: the function already carries
    // `#[cfg(target_os = "windows")]`, so an `else` arm is unreachable and would
    // silently reintroduce a second naming rule if the gate were ever widened.
    let name = format!("{SIDECAR_BIN_NAME}.exe");
    Ok(exe_dir.join(name))
}

/// What the Windows pre-install exe-lock wait actually observed.
///
/// Three states rather than a bool because the caller turns this into a warning
/// the operator reads out of a failure dialog, and "we never found the file" is
/// not "the lock outlived the deadline". A single bool collapsed them and made
/// the missing-exe case report a 15 s timeout that never happened, pointing
/// diagnosis at a lock instead of at the packaging bug `wait_for_sidecar_unlock`
/// had just logged.
///
/// Cross-platform on purpose (outside the `#[cfg(target_os = "windows")]` gate)
/// so the ubuntu and macOS `rust-test` legs reach the tests that pin it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) enum UnlockOutcome {
    /// The exe's write lock was observed released (or this is a dev build with
    /// no bundled sidecar, where proceeding is correct).
    Released,
    /// The exe is on disk and was still locked when the deadline expired.
    TimedOut,
    /// The exe could not be found or its path could not be resolved, so no wait
    /// ran at all. A packaging bug in a release build.
    Missing,
}

/// What `wait_for_sidecar_unlock` reports when it cannot find or resolve the
/// sidecar exe.
///
/// Dev has no bundled sidecar in some layouts and must proceed; a release build
/// that cannot find it has a packaging bug and must NOT let that pass as
/// unlocked — reporting a non-`Released` outcome is what surfaces the bug
/// instead of letting the NSIS kill hook be the only layer by accident (#1762).
///
/// Cross-platform on purpose, same reason as [`UnlockOutcome`].
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn unlock_verdict_when_absent(is_debug: bool) -> UnlockOutcome {
    if is_debug {
        UnlockOutcome::Released
    } else {
        UnlockOutcome::Missing
    }
}

/// The pre-install warning an [`UnlockOutcome`] earns, or `None` when there is
/// nothing to say.
///
/// The two non-`Released` strings must stay distinct: they are the only thing
/// the operator sees in the update-failure dialog, and telling them a lock was
/// "not confirmed released within 15s" when the exe was never on disk sends
/// them hunting a timeout that did not occur. The `Missing` half is the
/// dialog-side twin of the `reporting still-locked (packaging bug)` log line
/// that `docs/release-smoke-checklist.md` greps for.
///
/// Pure and cross-platform so the ubuntu and macOS `rust-test` legs reach it.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn unlock_warning(outcome: UnlockOutcome, deadline_secs: u64) -> Option<String> {
    match outcome {
        UnlockOutcome::Released => None,
        UnlockOutcome::TimedOut => Some(format!(
            "Sidecar exe lock not confirmed released within {deadline_secs}s -- installer may prompt for retry"
        )),
        UnlockOutcome::Missing => Some(format!(
            "{SIDECAR_BIN_NAME}.exe was not found beside the app binary, so no unlock wait ran -- packaging bug; the installer may hit a locked file"
        )),
    }
}

/// Poll until the sidecar exe file is writable (OS released the handle).
#[cfg(target_os = "windows")]
pub(crate) async fn wait_for_sidecar_unlock(deadline_secs: u64) -> UnlockOutcome {
    let sidecar_path = match sidecar_exe_path() {
        Ok(p) if p.exists() => p,
        Ok(p) => {
            // Missing in release = packaging bug; in dev = normal (no bundled sidecar).
            if cfg!(debug_assertions) {
                log::debug!("Sidecar exe not on disk at {} — skipping unlock wait (dev mode)", p.display());
            } else {
                log::warn!("Sidecar exe not on disk at {} — reporting still-locked (packaging bug)", p.display());
            }
            return unlock_verdict_when_absent(cfg!(debug_assertions));
        }
        Err(e) => {
            if cfg!(debug_assertions) {
                log::debug!("Could not resolve sidecar exe path: {e} — skipping unlock wait (dev mode)");
            } else {
                log::warn!("Could not resolve sidecar exe path: {e} — reporting still-locked (packaging bug)");
            }
            return unlock_verdict_when_absent(cfg!(debug_assertions));
        }
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(deadline_secs);
    while tokio::time::Instant::now() < deadline {
        if std::fs::OpenOptions::new().write(true).open(&sidecar_path).is_ok() {
            log::info!("Sidecar exe file lock released");
            return UnlockOutcome::Released;
        }
        tokio::time::sleep(HEALTH_POLL_INTERVAL).await;
    }
    UnlockOutcome::TimedOut
}

/// #1809 — `MAX_RESTARTS` is a boot-window budget, so a sidecar that crashed
/// minutes in was never respawned. The decision is pure, so every arm is
/// reachable without an `AppHandle`.
///
/// **Build every `Instant` forward, never backward.** `Instant - Duration`
/// panics when the result precedes the monotonic origin, and on Windows
/// `Instant` is QPC-since-boot — so a backward-built instant would panic on a
/// runner with under ~301 s of uptime.
#[cfg(test)]
mod crash_restart_tests {
    use super::*;
    use std::time::Instant;

    /// Without this, an implementation that emits unconditionally from
    /// `restart_sidecar_for`'s success arm toasts "Tandem server restarted
    /// after a crash." at a user who just pressed Restart server (#1959).
    #[test]
    fn only_a_crash_restart_announces_itself() {
        assert!(announces_successful_restart(RestartCause::PostBootCrash));
        assert!(!announces_successful_restart(RestartCause::UserInitiated));
    }

    /// #1959 review — the announcement must stay in `restart_sidecar_for`'s
    /// `Ok(SpawnOutcome::Started)` arm, and nowhere else. The issue body
    /// proposed emitting from the `CrashRestartDecision::Restart` decision site
    /// instead, which runs BEFORE the graceful stop and the respawn: from there
    /// a declined respawn (`SpawnOutcome::Declined`, non-EXITING) or an `Err`
    /// would show "Tandem server restarted after a crash." immediately followed
    /// by "Tandem server failed to restart." — the exact outcome the emit site's
    /// own comment says it exists to prevent.
    ///
    /// Nothing else catches that move: `only_a_crash_restart_announces_itself`
    /// exercises the pure discriminant, the vitest specs drive an injected fake
    /// `listen`, and the cross-language pin in
    /// `tests/docs/startup-open-failure-wiring-claims.test.ts` greps the whole
    /// file. So the SITE is pinned structurally, the same way the two arm tests
    /// below are, and for the same reason: reaching it for real needs an
    /// `AppHandle` and a child process that crashes.
    ///
    /// The needle is `concat!`-ed so the verbatim sequence never appears in this
    /// test — that is what lets the uniqueness count read the entire file with
    /// no "production half" filter, exactly as
    /// `respawn_guard_lines_are_warns_and_match_the_smoke_checklist` does.
    #[test]
    fn the_restarted_event_is_announced_only_from_the_spawn_success_arm() {
        let src = include_str!("sidecar.rs");
        let emit = concat!(".emit(EVENT_SIDECAR", "_RESTARTED");
        assert_eq!(
            src.matches(emit).count(),
            1,
            "exactly one site may announce a successful restart"
        );

        let fn_start = src
            .find("pub(crate) fn restart_sidecar_for(")
            .expect("restart_sidecar_for must exist");
        let body = &src[fn_start..];
        let body = &body[..body
            .find("\n}\n")
            .expect("restart_sidecar_for's body must be delimited")];

        // Sliced out of the match rather than brace-counted, so a re-wrap
        // inside the arm cannot false-red this.
        let arm_start = body
            .find("Ok(SpawnOutcome::Started) => {")
            .expect("the spawn success arm must exist");
        let arm = &body[arm_start..];
        let arm = &arm[..arm
            .find("Ok(SpawnOutcome::Declined) => {")
            .expect("the declined arm must follow the success arm")];
        assert!(
            arm.contains(emit),
            "the emit must sit in the arm that saw a sidecar actually come back"
        );
        assert!(
            arm.contains("announces_successful_restart(cause)"),
            "and it must stay gated on the cause, or a user-initiated restart toasts too"
        );

        // And the decision site must not grow one of its own.
        let decision_start = src
            .find("CrashRestartDecision::Restart => {")
            .expect("the crash restart arm must exist");
        let decision = &src[decision_start..];
        let decision = &decision[..decision
            .find("CrashRestartDecision::BreakerTripped =>")
            .expect("the breaker arm must follow it")];
        assert!(
            !decision.contains(emit),
            "the decision site runs before the respawn — it cannot know a restart succeeded"
        );
    }

    /// The worst bug this guard prevents, so it goes first: a `Terminated` from
    /// a killed retry attempt landing after a newer child is healthy would
    /// otherwise gracefully stop and respawn a live sidecar, because
    /// `restart_sidecar` reads `owns_child` from the slot that still holds it.
    #[test]
    fn crash_restart_decision_ignores_a_terminated_event_for_a_superseded_child() {
        let mut history = Vec::new();
        let decision = crash_restart_decision(false, true, true, &mut history, Instant::now());
        assert_eq!(decision, CrashRestartDecision::Ignore);
        assert!(
            history.is_empty(),
            "a superseded child's event must not consume the crash budget"
        );
    }

    /// A crash while `start_sidecar`'s own `0..=MAX_RESTARTS` loop is still
    /// retrying belongs to that loop. Recording the attempt before checking
    /// `healthy` would burn the boot retries out of the steady-state budget.
    #[test]
    fn crash_restart_decision_ignores_a_crash_before_the_first_healthy_poll() {
        let mut history = Vec::new();
        let decision = crash_restart_decision(true, false, true, &mut history, Instant::now());
        assert_eq!(decision, CrashRestartDecision::Ignore);
        assert!(history.is_empty(), "boot retries must not touch the window");
    }

    /// Quit (`EXITING`) and an update install or download
    /// (`SIDECAR_SHUTTING_DOWN`, held across both since #1808) must never be
    /// respawned into — but the crash must not be thrown away either.
    /// `Terminated` is one-shot per spawn, the drain loop `break`s right after,
    /// and nothing in this crate polls the sidecar's health, so an `Ignore` here
    /// was permanent: the download-failure arm returned to an app with no
    /// backend, no toast and no `warn` line, which is #1808's own broken state
    /// reached through a narrower door.
    #[test]
    fn crash_restart_decision_defers_a_crash_while_a_spawn_is_disallowed() {
        let mut history = Vec::new();
        let decision = crash_restart_decision(true, true, false, &mut history, Instant::now());
        assert_eq!(decision, CrashRestartDecision::Deferred);
        assert!(
            history.is_empty(),
            "a refused spawn must not consume the crash budget"
        );
    }

    /// The deferral must lose to the two guards above it, both of which mean
    /// "this event is not evidence that the backend is gone": a superseded
    /// child's `Terminated` belongs to a process another child already
    /// replaced, and a pre-healthy crash belongs to `start_sidecar`'s own retry
    /// loop. Latching a debt for either would restart a live sidecar (or
    /// double-spawn into the boot loop's slot) the moment an install released
    /// the latch.
    #[test]
    fn crash_restart_decision_does_not_defer_events_the_earlier_guards_own() {
        let mut history = Vec::new();
        assert_eq!(
            crash_restart_decision(false, true, false, &mut history, Instant::now()),
            CrashRestartDecision::Ignore,
            "a superseded child is not a debt"
        );
        assert_eq!(
            crash_restart_decision(true, false, false, &mut history, Instant::now()),
            CrashRestartDecision::Ignore,
            "a crash the boot loop is already retrying is not a debt"
        );
        assert!(history.is_empty());
    }

    /// #1809 review — the automatic crash restart must not discard a buffered
    /// cold-start rejection. `clear_startup_rejection`'s docblock accepts
    /// discarding a LIVE one only because that "needs the user to hit Relaunch
    /// in the same breath as a rejected open"; a crash landing in the window
    /// between `surface_startup_rejection` and `App.svelte`'s take-once drain
    /// has no such alibi, and the `startup-file-rejected` nudge is payload-free,
    /// so the listener that fires next resolves `None` and renders nothing.
    ///
    /// Structural because `restart_sidecar_for` needs an `AppHandle` and the
    /// buffer lives behind a process-wide static — the same reason
    /// `perform_install`'s ordering is pinned this way.
    #[test]
    fn only_a_user_initiated_restart_clears_the_startup_rejection() {
        let src = include_str!("sidecar.rs");
        let start = src
            .find("pub(crate) fn restart_sidecar_for(")
            .expect("restart_sidecar_for must exist");
        let body = &src[start..];
        let end = body
            .find("\n}\n")
            .expect("restart_sidecar_for's body must be delimited");
        let body = &body[..end];

        let clear = body
            .find("clear_startup_rejection();")
            .expect("a user-initiated restart must still drop a stale rejection");
        let guard = body
            .find("if cause == RestartCause::UserInitiated {")
            .expect("the clear must be gated on the cause");
        assert!(
            guard < clear,
            "the clear must sit INSIDE the user-initiated branch, not before it"
        );

        // And the crash handler must be passing the other cause — a call site
        // that reverts to `RestartCause::UserInitiated` would leave the gate in
        // place and still eat the rejection. Sliced from the match arm rather
        // than matched as one rustfmt-shaped literal, so a re-wrap of the call
        // does not false-red it.
        let arm_start = src
            .find("CrashRestartDecision::Restart => {")
            .expect("the crash arm must exist");
        let arm = &src[arm_start..];
        let arm_end = arm
            .find("CrashRestartDecision::BreakerTripped =>")
            .expect("the breaker arm must follow it");
        let arm = &arm[..arm_end];
        assert!(
            arm.contains("restart_sidecar_for("),
            "the crash arm must go through the cause-carrying entry point"
        );
        assert!(
            arm.contains("RestartCause::PostBootCrash"),
            "the #1809 crash arm must restart with PostBootCrash"
        );
    }

    /// The breaker arm is the only exit from the crash handler that leaves no
    /// sidecar and none coming, so it is also where the give-up state has to be
    /// written. `SIDECAR_HEALTHY` is cleared in exactly one place
    /// (`clear_healthy_under_lock`, reached only from `restart_sidecar`), and
    /// this arm does not go through it — so without the pair below the app keeps
    /// routing opens to a dead :3479 and `await_sidecar_healthy` answers `true`
    /// for a server that is never coming back.
    ///
    /// Structural for the same reason as its sibling above: the arm needs an
    /// `AppHandle` and the flags are process-wide statics. The BEHAVIOUR of the
    /// pair — including why the order cannot be swapped — is pinned in
    /// `lib.rs`'s `the_breaker_sequence_leaves_the_app_in_the_gave_up_state`.
    #[test]
    fn the_breaker_arm_clears_healthy_before_latching_the_give_up() {
        let src = include_str!("sidecar.rs");
        let arm_start = src
            .find("CrashRestartDecision::BreakerTripped => {")
            .expect("the breaker arm must exist");
        let arm = &src[arm_start..];
        // The match is the last statement in the `Terminated` branch, which ends
        // in the drain loop's `break`. Slicing to it beats counting braces and
        // survives any re-wrap inside the arm.
        let arm_end = arm
            .find("break;")
            .expect("the drain loop's break must follow the match");
        // Comment lines dropped before any search: this arm's own docs NAME both
        // calls, and a prose mention would otherwise satisfy the assertions and
        // scramble the ordering check.
        let arm: String = arm[..arm_end]
            .lines()
            // A single `'/'` rather than the two-character literal: every line
            // in this arm that begins with a slash is a comment, and the
            // two-slash spelling is a false positive for the UNC-duplication
            // detector in `tests/shared/unc-check-duplication.test.ts`, which
            // matches a spelling rather than a semantic.
            .filter(|l| !l.trim_start().starts_with('/'))
            .collect::<Vec<_>>()
            .join("\n");
        let arm = arm.as_str();

        let clear = arm
            .find("clear_healthy_under_lock(")
            .expect("the breaker must clear SIDECAR_HEALTHY — nothing else on this path does");
        let latch = arm
            .find("report_pending_opens_with(")
            .expect("the breaker must latch SIDECAR_GAVE_UP so opens fail fast instead of queueing");
        assert!(
            clear < latch,
            "clear_healthy_under_lock also CLEARS the give-up latch, so it must run FIRST — \
             reversed, the breaker withdraws the verdict it just reached"
        );

        // ...and with `terminal = true`, which is the argument that latches.
        // Sliced up to the surface closure rather than matched as one
        // rustfmt-shaped literal.
        let call = &arm[latch..];
        let call_head = &call[..call
            .find('|')
            .expect("the report call must take a surface closure")];
        assert!(
            call_head.contains("true"),
            "the breaker must report as TERMINAL — `false` reports the queue without latching"
        );
    }

    /// The debt is take-once. A second consumer (the install path writes it off
    /// once the deliberate stop has run) must not find it still set and respawn
    /// a child over a binary the installer may be mid-write on.
    #[test]
    fn take_deferred_crash_is_one_shot() {
        DEFERRED_CRASH.store(true, Ordering::Release);
        assert!(take_deferred_crash(), "the first taker gets the debt");
        assert!(!take_deferred_crash(), "and it is gone afterwards");
    }

    /// Kills both a breaker that never trips and an off-by-one that allows a
    /// fourth restart.
    #[test]
    fn crash_restart_decision_allows_three_in_the_window_then_trips() {
        let mut history = Vec::new();
        let start = Instant::now();
        let outcomes: Vec<CrashRestartDecision> = (0..4)
            .map(|i| {
                crash_restart_decision(
                    true,
                    true,
                    true,
                    &mut history,
                    start + Duration::from_secs(i),
                )
            })
            .collect();
        assert_eq!(
            outcomes,
            vec![
                CrashRestartDecision::Restart,
                CrashRestartDecision::Restart,
                CrashRestartDecision::Restart,
                CrashRestartDecision::BreakerTripped,
            ]
        );
    }

    /// Kills a lifetime counter and a prune that drops nothing: a day-long
    /// session must not be permanently unrecoverable after three unrelated
    /// crashes hours apart.
    #[test]
    fn crash_restart_decision_forgets_crashes_older_than_the_window() {
        let old = Instant::now();
        let mut history = vec![old, old, old];
        let decision = crash_restart_decision(
            true,
            true,
            true,
            &mut history,
            old + CRASH_RESTART_WINDOW + Duration::from_secs(1),
        );
        assert_eq!(decision, CrashRestartDecision::Restart);
        assert_eq!(
            history.len(),
            1,
            "the three stale entries must be pruned, leaving only this crash"
        );
    }
}

#[cfg(test)]
mod sidecar_name_tests {
    use super::*;

    /// tauri-build strips the `-<triple>` when it copies `externalBin` into the
    /// bundle, so the reconstructed path must use the bare name. Before #1762
    /// this built `node-sidecar-<triple>.exe`, which exists nowhere outside
    /// `src-tauri/binaries/` — so the `Ok(p) if p.exists()` arm always missed
    /// and the unlock wait reported success having checked nothing.
    ///
    /// Scoped to the FILE NAME, not the whole path: `sidecar_exe_path` is
    /// `current_exe().parent().join(name)`, and a developer running
    /// `cargo test --target x86_64-pc-windows-msvc` would false-red a
    /// whole-path scan. (CI passes no `--target`.)
    #[cfg(target_os = "windows")]
    #[test]
    fn sidecar_exe_path_uses_the_installed_name_not_the_build_time_triple() {
        let p = sidecar_exe_path().expect("sidecar_exe_path must resolve in a test process");
        assert_eq!(
            p.file_name().and_then(|n| n.to_str()),
            Some("node-sidecar.exe"),
            "the unlock wait must probe the name tauri-build actually ships (#1762)"
        );
    }

    /// The half Track E's Done-when asks for: a missing sidecar path must not
    /// read as "unlocked" in a release build.
    #[test]
    fn a_missing_sidecar_exe_reports_still_locked_in_release() {
        assert_eq!(
            unlock_verdict_when_absent(true),
            UnlockOutcome::Released,
            "dev has no bundled sidecar in some layouts and must proceed"
        );
        assert_eq!(
            unlock_verdict_when_absent(false),
            UnlockOutcome::Missing,
            "a release build that cannot find the sidecar has a packaging bug (#1762)"
        );
    }

    /// The missing-exe arm returns BEFORE the polling loop, so describing it as
    /// a timeout is a false statement about what happened — and it is the only
    /// text the operator gets, in a dialog, while the real cause (no exe beside
    /// the app binary) is an unrelated line in the log.
    #[test]
    fn unlock_warning_never_reports_a_timeout_that_did_not_run() {
        assert_eq!(
            unlock_warning(UnlockOutcome::Released, SIDECAR_UNLOCK_DEADLINE_SECS),
            None,
            "a released lock is not a warning"
        );

        let timed_out = unlock_warning(UnlockOutcome::TimedOut, SIDECAR_UNLOCK_DEADLINE_SECS)
            .expect("a lock that outlived the deadline must warn");
        assert!(
            timed_out.contains(&format!("within {SIDECAR_UNLOCK_DEADLINE_SECS}s")),
            "the timeout warning must name the deadline it actually waited: {timed_out}"
        );

        let missing = unlock_warning(UnlockOutcome::Missing, SIDECAR_UNLOCK_DEADLINE_SECS)
            .expect("a release build with no sidecar exe must warn");
        assert!(
            !missing.contains(&format!("within {SIDECAR_UNLOCK_DEADLINE_SECS}s")),
            "no wait ran, so the missing-exe warning must not claim a deadline expired: {missing}"
        );
        assert!(
            missing.contains("packaging bug"),
            "the missing-exe warning must point at the packaging bug (#1762): {missing}"
        );
        assert!(
            missing.contains(SIDECAR_BIN_NAME),
            "it must name the file that was not found: {missing}"
        );
    }
}

/// Resolve the bundled channel-shim JS path, injected into the sidecar as
/// `TANDEM_CHANNEL_DIST` so the Node server registers Claude Code's push
/// transport from the correct resource-dir path. Replaces `resolve_setup_paths`
/// + the `/api/setup` round-trip removed in #477 PR 3c-ii-c.
///
/// Prefers `resource_dir/dist/channel/index.js` (always present in a release
/// bundle; `cargo tauri dev` materializes it under target/<profile>/). Falls
/// back to a cwd-relative path for non-Tauri dev layouts (cwd = repo root, e.g.
/// `dev:standalone`). `strip_win_prefix` drops the `\\?\` prefix resource_dir
/// can carry on Windows (Node can't resolve it). `None` when no built artifact
/// exists (running from source without a build) → the server falls back to its
/// own package-root derivation.
fn resolve_channel_dist(handle: &tauri::AppHandle) -> Option<String> {
    let resource_channel = handle
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("dist/channel/index.js"));
    if let Some(p) = resource_channel {
        if p.exists() {
            return Some(strip_win_prefix(&p));
        }
    }
    let cwd_channel = std::env::current_dir().ok()?.join("dist/channel/index.js");
    if cwd_channel.exists() {
        Some(strip_win_prefix(&cwd_channel))
    } else {
        None
    }
}

/// Resolve the bundled stdio-bridge JS path, injected into the sidecar as
/// `TANDEM_STDIO_BRIDGE_DIST` so the generated `mcpServers.tandem` entry for
/// Claude Desktop can name an absolute script instead of a bare `npx` the
/// client may not be able to resolve. Exact sibling of `resolve_channel_dist`
/// — same precedence, same `strip_win_prefix` (Node cannot resolve `\\?\`),
/// same `None`-means-fall-back-to-the-server's-own-derivation contract.
///
/// Deliberately not folded into `resolve_channel_dist` with a parameter: the
/// two are injected independently and their absence has different
/// consequences (degraded push vs an unspawnable tool surface), so they warn
/// separately at the call site.
fn resolve_stdio_bridge_dist(handle: &tauri::AppHandle) -> Option<String> {
    let resource_bridge = handle
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("dist/stdio-bridge/index.js"));
    if let Some(p) = resource_bridge {
        if p.exists() {
            return Some(strip_win_prefix(&p));
        }
    }
    let cwd_bridge = std::env::current_dir().ok()?.join("dist/stdio-bridge/index.js");
    if cwd_bridge.exists() {
        Some(strip_win_prefix(&cwd_bridge))
    } else {
        None
    }
}

#[cfg(test)]
mod port_holder_tests {
    use super::*;

    // Verbatim `netstat -ano` output shape (captured on Windows 11), trimmed to
    // the rows that matter. Fixture realism is the point: a hand-written table
    // would not have caught the `[::]:` prefix, which is why the parser splits
    // on the LAST colon rather than matching a substring.
    const NETSTAT: &str = "
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1520
  TCP    127.0.0.1:3479         0.0.0.0:0              LISTENING       12345
  TCP    [::]:445               [::]:0                 LISTENING       4
";

    #[test]
    fn finds_the_ipv4_listener_on_a_requested_port() {
        assert_eq!(parse_netstat_listening_pid(NETSTAT, &[3478, 3479]), Some((3479, 12345)));
    }

    #[test]
    fn finds_an_ipv6_listener() {
        let out = "  TCP    [::]:3479              [::]:0                 LISTENING       777\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), Some((3479, 777)));
        // The bracketed address contains colons of its own — a substring match
        // on ":3479" would work here but break on the negative cases below.
        assert_eq!(parse_netstat_listening_pid(out, &[3478]), None);
    }

    #[test]
    fn does_not_match_a_longer_port_with_the_same_prefix() {
        let out = "  TCP    127.0.0.1:34790        0.0.0.0:0              LISTENING       999\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), None);
    }

    #[test]
    fn ignores_non_listening_rows() {
        // An ESTABLISHED row on the same port is a client connection, not the
        // process holding the port against a fresh bind.
        let out = "  TCP    127.0.0.1:3479         127.0.0.1:5500         ESTABLISHED     42\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), None);
    }

    #[test]
    fn ignores_listeners_on_non_contending_interfaces() {
        // A WSL/Hyper-V/Docker adapter listening on its own address does not
        // prevent a 127.0.0.1 bind, so it is not the cause of our failure —
        // naming it would blame an innocent process, and the retry would kill it.
        let out = "  TCP    172.28.16.1:3479       0.0.0.0:0              LISTENING       777\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), None);
    }

    #[test]
    fn treats_a_wildcard_foreign_port_as_listening() {
        // Windows LOCALIZES the State column, so a non-English host never says
        // "LISTENING". A foreign address of *:0 is the structural signature of
        // a listening socket and no connected state produces it.
        let out = "  TCP    127.0.0.1:3479         0.0.0.0:0              ABIERTO         31\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), Some((3479, 31)));
    }

    #[test]
    fn finds_a_lingering_connection_when_there_is_no_listener() {
        // THE headline case: the old sidecar is gone (no LISTENING row) but its
        // connections sit in TIME_WAIT with owner PID 0, and Windows still
        // refuses the bind. Without this pass the dialog falls back to generic
        // text in exactly the scenario the feature was built for.
        let out = "  TCP    127.0.0.1:3479         127.0.0.1:52000        TIME_WAIT       0\n";
        assert_eq!(parse_netstat_listening_pid(out, &[3479]), None);
        assert_eq!(parse_netstat_lingering_port(out, &[3479]), Some(3479));
    }

    #[test]
    fn a_live_listener_is_not_reported_as_lingering() {
        assert_eq!(parse_netstat_lingering_port(NETSTAT, &[3479]), None);
    }

    // Some machines list loopback listeners with PID 0 to an unelevated caller
    // (#2343). Such a row must never be named (tasklist answers "System
    // Idle Process" for PID 0) and never be offered for termination.
    const HIDDEN_LISTENER: &str =
        "  TCP    127.0.0.1:3479         127.0.0.1:0            LISTENING       0\n";

    #[test]
    fn a_pid_zero_listener_is_hidden_not_named() {
        assert_eq!(parse_netstat_listening_pid(HIDDEN_LISTENER, &[3479]), None);
        assert_eq!(parse_netstat_hidden_listener_port(HIDDEN_LISTENER, &[3479]), Some(3479));
    }

    #[test]
    fn a_pid_zero_listener_does_not_hide_a_named_one_later_in_the_output() {
        let out = format!(
            "  TCP    127.0.0.1:3478         127.0.0.1:0            LISTENING       0\n{}",
            "  TCP    127.0.0.1:3479         0.0.0.0:0              LISTENING       12345\n"
        );
        assert_eq!(parse_netstat_listening_pid(&out, &[3478, 3479]), Some((3479, 12345)));
    }

    #[test]
    fn a_hidden_listener_with_time_wait_rows_is_found_by_the_hidden_scan() {
        // The live listener's old connections linger on the same port. The
        // lingering scan alone would match the TIME_WAIT row, which is why
        // `describe_port_holder` runs the hidden scan first.
        let out = format!(
            "{HIDDEN_LISTENER}{}",
            "  TCP    127.0.0.1:3479         127.0.0.1:52000        TIME_WAIT       0\n"
        );
        assert_eq!(parse_netstat_listening_pid(&out, &[3479]), None);
        assert_eq!(parse_netstat_hidden_listener_port(&out, &[3479]), Some(3479));
    }

    #[test]
    fn a_time_wait_row_is_not_a_hidden_listener() {
        let out = "  TCP    127.0.0.1:3479         127.0.0.1:52000        TIME_WAIT       0\n";
        assert_eq!(parse_netstat_hidden_listener_port(out, &[3479]), None);
    }

    /// Off Windows the dialog can still say WHICH port is taken.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn a_held_port_is_named_and_a_free_one_is_not() {
        let held = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = held.local_addr().expect("local_addr").port();
        let free = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let free_port = free.local_addr().expect("local_addr").port();
        drop(free);

        let holder = describe_port_holder(&[free_port, port]);
        assert_eq!(holder, Some(PortHolder::HiddenListener { port }));
        assert!(!holder.unwrap().message().contains("Windows"));

        drop(held);
        assert_eq!(describe_port_holder(&[port]), None);
    }

    #[test]
    fn a_hidden_listener_offers_nothing_to_end() {
        let holder = PortHolder::HiddenListener { port: 3479 };
        assert_eq!(holder.killable_process(), None);
        let message = holder.message();
        assert!(message.contains("Port 3479"), "{message}");
        assert!(!message.contains("PID"), "must not name a PID: {message}");
        assert!(message.contains("another program"), "must say something holds it: {message}");
    }

    #[test]
    fn returns_none_for_empty_or_garbage_output() {
        assert_eq!(parse_netstat_listening_pid("", &[3479]), None);
        assert_eq!(parse_netstat_listening_pid("not a table at all", &[3479]), None);
        assert_eq!(parse_netstat_lingering_port("", &[3479]), None);
        // Header row: rejected on the Proto column (it is not "TCP").
        assert_eq!(
            parse_netstat_listening_pid("  Proto  Local Address  Foreign Address  State  PID", &[3479]),
            None
        );
    }

    #[test]
    fn reads_the_image_name_from_a_tasklist_csv_row() {
        // Verbatim `tasklist /FI "PID eq 4" /NH /FO CSV` output.
        let out = "\"System\",\"4\",\"Services\",\"0\",\"5,060 K\"\n";
        assert_eq!(parse_tasklist_image_name(out), Some("System".to_string()));
    }

    #[test]
    fn returns_none_when_no_task_matches() {
        // tasklist prints this on EXIT CODE 0 for a PID that no longer exists,
        // so exit status cannot be used to detect the miss.
        let out = "INFO: No tasks are running which match the specified criteria.\n";
        assert_eq!(parse_tasklist_image_name(out), None);
    }

    // The parser tests above pin the pure logic against captured fixtures; this
    // one exercises the real pipeline — System32 resolution, CREATE_NO_WINDOW,
    // the live output format, and the re-verification pass — by holding a port
    // ourselves and asking who has it. Without it, a wrong argument vector or a
    // netstat output-format drift would pass every other test in this module.
    #[cfg(target_os = "windows")]
    #[test]
    fn describes_a_port_this_test_process_is_holding() {
        let listener =
            std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local_addr").port();

        // Which branch runs is decided by what THIS machine reports for a socket
        // we provably hold, read first and asserted on, never assumed. CI's
        // Windows runner lists it with our PID. On the maintainer's PC (#2343)
        // loopback listeners are either missing from the table or listed with
        // PID 0, in an unelevated terminal as much as in a sandbox, while a
        // system listener such as :135 keeps its real PID.
        let netstat = run_system32_tool("netstat.exe", &["-ano"]).expect("netstat must run");
        let row = find_netstat_row(&netstat, &[port], |row| row.listening);
        // On CI only the full branch counts: if a runner image started hiding
        // owners, the fallback branches would pass without ever running the
        // tasklist, `.exe` and re-verification assertions below.
        if std::env::var_os("CI").is_some() {
            assert!(
                row.as_ref().is_some_and(|r| r.pid == std::process::id()),
                "CI's netstat must list this test's listener with its PID:\n{netstat}"
            );
        }
        let Some(row) = row else {
            // Missing is accepted only alongside that machine's signature: some
            // other loopback listener parsed with PID 0. Output whose format
            // drifted parses no rows at all, so it still fails here.
            let hidden_signature =
                netstat.lines().filter_map(parse_netstat_row).any(|r| r.listening && r.pid == 0);
            assert!(
                hidden_signature,
                "netstat does not list the port this test is listening on:\n{netstat}"
            );
            // An unlisted holder cannot be described; the dialog's generic
            // text is the honest answer, and Lingering would not be.
            assert_eq!(describe_port_holder(&[port]), None);
            return;
        };
        let reported_pid = row.pid;
        if reported_pid == 0 {
            assert_eq!(
                describe_port_holder(&[port]),
                Some(PortHolder::HiddenListener { port }),
                "a listener whose owner Windows hides must be reported as hidden, never as \
                 Lingering (which tells the user to wait for Windows to release the port)"
            );
            return;
        }
        assert_eq!(
            reported_pid,
            std::process::id(),
            "netstat attributed our own listener to another process"
        );

        let holder = describe_port_holder(&[port]).expect("a held port must be described");
        let described = holder.message();

        assert!(
            described.contains(&format!("Port {port}")),
            "should name the port it was asked about: {described}"
        );
        assert!(
            described.contains(&format!("PID {}", std::process::id())),
            "should name this test process (pid {}): {described}",
            std::process::id()
        );
        // Without this the tasklist half could fail entirely and the test would
        // still pass on the PID-only fallback format.
        assert!(
            described.to_ascii_lowercase().contains(".exe"),
            "should resolve the image name via tasklist, not fall back to PID-only: {described}"
        );
        // A live listener is killable, so the dialog is allowed to say the
        // retry will try to end it. The TIME_WAIT branch must report None here.
        assert!(
            matches!(holder, PortHolder::Listener { .. }),
            "a live listener must be reported as the Listener variant"
        );
        assert!(
            holder.killable_process().is_some(),
            "a live listener must be reported as killable"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn describes_nothing_when_the_port_is_free() {
        let port = {
            let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
            probe.local_addr().expect("local_addr").port()
        }; // dropped — port released
        assert_eq!(describe_port_holder(&[port]), None);
    }

    #[test]
    fn returns_none_for_empty_or_malformed_output() {
        assert_eq!(parse_tasklist_image_name(""), None);
        assert_eq!(parse_tasklist_image_name("garbage without quotes"), None);
        assert_eq!(parse_tasklist_image_name("\"\",\"4\""), None);
        // Unterminated quote — never a real row.
        assert_eq!(parse_tasklist_image_name("\"node.exe"), None);
    }
}

/// Guards and arithmetic for the graceful-quit path (#1756).
///
/// A separate module from `port_holder_tests`, which is the netstat parser's.
///
/// **What these tests cannot see, stated plainly.** The `RunEvent::Exit`
/// handler itself cannot be driven without `tauri = { features = ["test"] }` and
/// making `shutdown_sidecar_on_exit` / `graceful::prepare` /
/// `kill_sidecar_on_exit` generic over `R: Runtime`; that is deliberately not
/// done here, so nothing pins that `RunEvent::Exit` is wired to
/// `shutdown_sidecar_on_exit` at all, nor that `graceful::prepare` hides the
/// windows before blocking.
///
/// What they DO now see, and did not before: `graceful::attempt` is
/// `AppHandle`-free, so `graceful_attempt_posts_and_waits_for_the_reply` drives
/// a real POST against a loopback listener and fails on a zero budget, a
/// `timeout(1ms)` or a skipped POST — the neutered attempt the
/// `GracefulAttempted` witness cannot catch. The witness's own limit is stated
/// on `kill_sidecar_on_exit`: it is not the compile error the first draft
/// claimed.
#[cfg(test)]
mod shutdown_guard_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// `EXITING` and `SIDECAR_SHUTTING_DOWN` are process-wide statics; serialize
    /// the tests that write them.
    static FLAG_LOCK: Mutex<()> = Mutex::new(());

    fn set_flags(exiting: bool, shutting_down: bool) {
        EXITING.store(exiting, Ordering::Release);
        SIDECAR_SHUTTING_DOWN.store(shutting_down, Ordering::Release);
    }

    #[test]
    fn spawn_allowed_over_all_four_flag_combinations() {
        let _guard = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);
        assert!(spawn_allowed(), "neither flag set — spawning is permitted");
        set_flags(true, false);
        assert!(!spawn_allowed(), "EXITING alone must block a spawn");
        set_flags(false, true);
        assert!(
            !spawn_allowed(),
            "SIDECAR_SHUTTING_DOWN alone must block a spawn"
        );
        set_flags(true, true);
        assert!(!spawn_allowed(), "both flags set must block a spawn");
        // An update that fails DURING an exit clears only its own flag; the
        // one-way EXITING must still hold the door shut.
        SIDECAR_SHUTTING_DOWN.store(false, Ordering::Release);
        assert!(
            !spawn_allowed(),
            "clearing the updater's flag must not re-permit spawns during an exit"
        );
        set_flags(false, false);
    }

    #[test]
    fn terminated_clears_only_the_slot_holding_that_pid() {
        assert!(
            terminated_clears_slot(Some(4242), 4242),
            "the slot holds the child that died — clear it"
        );
        assert!(
            !terminated_clears_slot(Some(4243), 4242),
            "a newer child is stored — clearing it would orphan the live sidecar"
        );
        assert!(
            !terminated_clears_slot(None, 4242),
            "an empty slot has nothing to clear"
        );
    }

    #[test]
    fn on_child_terminated_in_leaves_an_empty_slot_empty() {
        let state = SidecarState(Mutex::new(None));
        on_child_terminated_in(&state, 4242);
        assert!(state.0.lock().unwrap().is_none());
    }

    /// Stands in for `CommandChild`, which has no public constructor. Without
    /// it the `guard.take()` branch of `clear_terminated_slot` was executed by
    /// no test at all and inverting the predicate stayed green.
    struct FakeChild(u32);

    impl SlotPid for FakeChild {
        fn slot_pid(&self) -> u32 {
            self.0
        }
    }

    #[test]
    fn clear_terminated_slot_takes_a_matching_pid_and_keeps_a_newer_one() {
        let matching = Mutex::new(Some(FakeChild(4242)));
        clear_terminated_slot(&matching, 4242);
        assert!(
            matching.lock().unwrap().is_none(),
            "the slot holds the child that died — it must be taken"
        );

        let newer = Mutex::new(Some(FakeChild(4243)));
        clear_terminated_slot(&newer, 4242);
        assert_eq!(
            newer.lock().unwrap().as_ref().map(FakeChild::slot_pid),
            Some(4243),
            "a newer child is stored — taking it would orphan the live sidecar"
        );
    }

    /// The exact substrings `docs/release-smoke-checklist.md` greps for **on the
    /// Quit row only**. The sibling respawn-guard row's two strings are a
    /// different agreement, kept by
    /// `respawn_guard_lines_are_warns_and_match_the_smoke_checklist` — this test
    /// has never covered them, and reading it as though it did is what let those
    /// two sit at `info!` under a `Warn` floor through a whole review round.
    ///
    /// The checklist cannot read the code and the code cannot read the
    /// checklist, so this test is the whole of the agreement between them: a
    /// rename of any field, or a switch back to several `info!` lines, turns it
    /// red instead of turning a smoke row into a grep that silently matches
    /// nothing (#1746).
    #[test]
    fn verdict_line_carries_the_substrings_the_smoke_checklist_greps() {
        let flushed = graceful::Outcome {
            attempted: true,
            timed_out: false,
            owned_child: true,
            panicked: false,
            verdict: Some(GracefulStop::Flushed),
            already_in_progress: Some(false),
        };
        let line = exit_verdict_line(Duration::from_millis(1234), &flushed);
        for needle in [
            "Exit: sidecar shutdown complete",
            "elapsed=1234ms",
            "verdict=Flushed",
            "timed_out=false",
            "owned_child=true",
            "already_in_progress=false",
            "panicked=false",
            "attempted=true",
        ] {
            assert!(line.contains(needle), "verdict line lost {needle:?}: {line}");
        }

        // The other half of the point: a neutered or skipped attempt must not be
        // able to produce the string above.
        let skipped = graceful::Outcome {
            attempted: false,
            timed_out: false,
            owned_child: false,
            panicked: false,
            verdict: None,
            already_in_progress: None,
        };
        let line = exit_verdict_line(Duration::from_millis(0), &skipped);
        assert!(line.contains("verdict=none"), "{line}");
        assert!(!line.contains("verdict=Flushed"), "{line}");
        assert!(!line.contains("owned_child=true"), "{line}");
    }

    /// A one-shot loopback stand-in for the sidecar's `/api/shutdown`, returning
    /// its address and a handle yielding the request head it read.
    ///
    /// Shared by the two tests that need a REAL POST and a real port-release
    /// wait — `graceful::attempt` directly, and the whole `exit_sequence` — so
    /// that both observe the same 200 ms reply delay and the same
    /// closed-port-afterwards behaviour. Each runs in ~250 ms.
    fn stub_shutdown_endpoint() -> (std::net::SocketAddr, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        // Non-blocking accept with its own deadline, so a regression that stops
        // POSTing turns the caller RED instead of hanging the suite forever on
        // `join()` — a hung pre-push run is worse than a failing one.
        listener.set_nonblocking(true).expect("set_nonblocking");
        let server = std::thread::spawn(move || {
            let accept_by = std::time::Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if std::time::Instant::now() >= accept_by {
                            return "<no connection within 5s>".to_string();
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => return format!("<accept failed: {e}>"),
                }
            };
            // Stop listening the instant we have the connection. The health poll
            // that follows must hit a CLOSED port and fail fast; a listener still
            // accepting would leave that GET unanswered until the client's 5 s
            // timeout, which is the only way this test could get slow or flaky.
            drop(listener);
            stream.set_nonblocking(false).expect("blocking stream");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("read timeout");
            let mut buf = [0u8; 2048];
            let n = match stream.read(&mut buf) {
                Ok(n) => n,
                Err(e) => return format!("<read failed: {e}>"),
            };
            let head = String::from_utf8_lossy(&buf[..n]).to_string();
            // The delay is the assertion's teeth: `elapsed >= 200 ms` is only
            // reachable by actually awaiting this reply.
            std::thread::sleep(Duration::from_millis(200));
            let body = br#"{"data":{"shuttingDown":true,"alreadyInProgress":true}}"#;
            let resp = format!(
                "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(resp.as_bytes()).expect("write head");
            stream.write_all(body).expect("write body");
            stream.flush().expect("flush");
            head
        });
        (addr, server)
    }

    /// A real POST and a real port-release wait, against a loopback listener.
    ///
    /// This is what a `Duration::from_millis(1)` budget, a skipped POST or a
    /// zero deadline cannot survive — the three mutants the witness token waves
    /// through. It runs in ~250 ms.
    #[test]
    fn graceful_attempt_posts_and_waits_for_the_reply() {
        // Serialised against `the_http_client_ignores_an_ambient_proxy`, which
        // mutates the process environment: reqwest reads the proxy env at
        // `build()`, so an unserialised client build there would be diverted.
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let (addr, server) = stub_shutdown_endpoint();

        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let prep = graceful::Prep {
            owned_child: true,
            owned_child_pid: None,
            client: Some(build_http_client(HTTP_CLIENT_TIMEOUT).expect("build client")),
            panicked: false,
            skip_expected: false,
        };

        let started = std::time::Instant::now();
        let (outcome, _proof) = graceful::attempt(
            prep,
            EXIT_GRACEFUL_BUDGET,
            GRACEFUL_SHUTDOWN_DEADLINE_SECS,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
        );
        let elapsed = started.elapsed();

        let head = server.join().expect("server thread");
        assert!(
            head.starts_with("POST /api/shutdown "),
            "the graceful stop must POST /api/shutdown, got: {head:?}"
        );
        assert!(outcome.attempted, "the attempt must report itself attempted");
        assert!(!outcome.timed_out, "17s is not a binding budget here");
        assert!(!outcome.panicked);
        assert!(outcome.owned_child, "owned_child is passed in, not re-read");
        assert_eq!(
            outcome.verdict,
            Some(GracefulStop::Flushed),
            "the port stopped answering after the 202 — that is a flush"
        );
        assert_eq!(
            outcome.already_in_progress,
            Some(true),
            "the 202 body said alreadyInProgress; discarding it must be visible"
        );
        assert!(
            elapsed >= Duration::from_millis(200),
            "the reply was awaited, not skipped (elapsed {elapsed:?})"
        );
    }

    /// The same POST and port-release wait, but driven through `exit_sequence` —
    /// i.e. through the budget and deadline the exit path CHOOSES rather than the
    /// ones a test hands `graceful::attempt`.
    ///
    /// `graceful_attempt_posts_and_waits_for_the_reply` is green for every one of
    /// these mutants, because it supplies the constants itself. What this pins is
    /// what `exit_sequence` forwards, and both values are pinned by CONSEQUENCE
    /// rather than by an equality on a call site (which any literal substituted
    /// one line later would still satisfy):
    ///   - a `Duration::from_millis(1)` budget cannot await a reply that arrives
    ///     200 ms later — `timed_out` becomes true and `verdict` becomes `none`;
    ///   - a zero deadline sends `wait_for_server_gone` into a `while now <
    ///     deadline` loop whose body never runs, so the closed port is never
    ///     observed and the verdict is `TimedOut`, not `Flushed`.
    ///
    /// Either one hard-kills every Quit with the user's edits unflushed (#1756).
    #[test]
    fn exit_sequence_forwards_the_budget_and_deadline_a_real_quit_uses() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);
        let (addr, server) = stub_shutdown_endpoint();

        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        // Read INSIDE the closure: the flag's final value cannot tell a latch set
        // before the `SidecarState` lock from one set after it, and "before" is
        // the whole point of the latch.
        let latched_before_prepare = std::cell::Cell::new(false);

        let started = std::time::Instant::now();
        let (outcome, _proof) = exit_sequence(
            || {
                latched_before_prepare.set(EXITING.load(Ordering::Acquire));
                graceful::Prep {
                    owned_child: true,
                    owned_child_pid: None,
                    client: Some(build_http_client(HTTP_CLIENT_TIMEOUT).expect("build client")),
                    panicked: false,
                    skip_expected: false,
                }
            },
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
        );
        let elapsed = started.elapsed();

        assert!(
            latched_before_prepare.get(),
            "EXITING must be latched BEFORE the prepare that takes the SidecarState lock — \
             that ordering is what closes the respawn race"
        );
        assert!(
            EXITING.load(Ordering::Acquire),
            "and it must still be latched afterwards"
        );

        let head = server.join().expect("server thread");
        assert!(
            head.starts_with("POST /api/shutdown "),
            "the exit sequence must POST /api/shutdown, got: {head:?}"
        );
        assert!(!outcome.timed_out, "a 1ms budget is what makes this true");
        assert_eq!(
            outcome.verdict,
            Some(GracefulStop::Flushed),
            "a zero deadline never polls the closed port, and reports TimedOut here"
        );
        assert!(outcome.attempted);
        assert!(!outcome.panicked);
        assert!(
            elapsed >= Duration::from_millis(200),
            "the reply was awaited under the real budget (elapsed {elapsed:?})"
        );

        set_flags(false, false);
    }

    /// A `prepare` that yields no client must stay DISTINGUISHABLE from a real
    /// attempt, and must still latch `EXITING`.
    ///
    /// `graceful::prepare` itself is not reachable from a test — it needs an
    /// `AppHandle` — so a `prepare` neutered to return `client: None`
    /// unconditionally survives this suite. What does not survive is that
    /// surviving *silently*: the exit verdict line then reads `attempted=false,
    /// verdict=none`, which is the one string
    /// `verdict_line_carries_the_substrings_the_smoke_checklist_greps` proves a
    /// real flush cannot produce. The smoke checklist reads that line.
    #[test]
    fn exit_sequence_reports_a_clientless_prepare_as_no_attempt() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);

        // No client, so nothing is dialled and `Endpoints::PRODUCTION` is inert —
        // this test never touches :3479.
        let (outcome, _proof) = exit_sequence(
            || graceful::Prep {
                owned_child: true,
                owned_child_pid: None,
                client: None,
                panicked: false,
                skip_expected: false,
            },
            Endpoints::PRODUCTION,
        );

        assert!(EXITING.load(Ordering::Acquire), "the latch is unconditional");
        assert!(!outcome.attempted, "no client is not an attempt");
        assert_eq!(outcome.verdict, None);
        assert!(!outcome.timed_out);
        assert!(!outcome.panicked);
        assert!(
            outcome.owned_child,
            "owned_child comes from prepare and must survive the short-circuit — \
             otherwise 'we owned a child and flushed nothing' is unreportable"
        );

        let line = exit_verdict_line(Duration::from_millis(0), &outcome);
        assert!(line.contains("attempted=false"), "{line}");
        assert!(line.contains("verdict=none"), "{line}");

        set_flags(false, false);
    }

    /// The decline arm is not the only way out of `restart_sidecar`, and none of
    /// them may leave the gate held. `RESTART_IN_PROGRESS` latching is invisible:
    /// the Restart button and Retry Server Start both become no-ops that look
    /// like they worked.
    #[test]
    fn restart_gate_releases_on_drop() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        RESTART_IN_PROGRESS.store(false, Ordering::Release);
        {
            let gate = RestartGate::try_acquire().expect("a free gate is acquirable");
            assert!(RESTART_IN_PROGRESS.load(Ordering::Acquire));
            assert!(
                RestartGate::try_acquire().is_none(),
                "a held gate must refuse a second acquire"
            );
            drop(gate);
        }
        assert!(
            !RESTART_IN_PROGRESS.load(Ordering::Acquire),
            "Drop must release the gate"
        );
    }

    /// `SIDECAR_SHUTTING_DOWN` is held across `download(..).await` and `install(..)`.
    /// Before the guard, only the explicit clear on the `Err` arm released it, so
    /// a panic or a dropped task latched it for the process lifetime and made
    /// `spawn_allowed()` false forever.
    #[test]
    fn shutting_down_guard_releases_on_drop() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);
        {
            let _guard = ShuttingDownGuard::try_acquire().expect("a free latch is acquirable");
            assert!(SIDECAR_SHUTTING_DOWN.load(Ordering::Acquire));
            assert!(!spawn_allowed(), "the install must block spawns while held");
        }
        assert!(!SIDECAR_SHUTTING_DOWN.load(Ordering::Acquire));
        assert!(spawn_allowed(), "and re-permit them once the install is done");
    }

    /// The `Drop` keeps the `compare_exchange`, and that CAS is the `EXITING`
    /// interlock: an update that fails DURING an exit must not re-permit spawns.
    #[test]
    fn shutting_down_guard_drop_cannot_re_permit_spawns_during_an_exit() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);
        {
            let _guard = ShuttingDownGuard::try_acquire().expect("a free latch is acquirable");
            EXITING.store(true, Ordering::Release);
        }
        assert!(
            !spawn_allowed(),
            "releasing the updater's flag must not unlatch EXITING"
        );
        set_flags(false, false);
    }

    /// Two concurrent `perform_install` futures. Under the old bare store the
    /// first to finish released the latch out from under the second, which was
    /// still inside `download(..).await` — re-permitting a spawn
    /// into a slot whose binary was being overwritten.
    #[test]
    fn shutting_down_guard_refuses_a_second_concurrent_install() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        set_flags(false, false);
        {
            let first = ShuttingDownGuard::try_acquire().expect("a free latch is acquirable");
            assert!(
                ShuttingDownGuard::try_acquire().is_none(),
                "a held latch must refuse a second install"
            );
            drop(first);
        }
        assert!(spawn_allowed(), "and release once the only holder is gone");
        set_flags(false, false);
    }

    /// Every "grep this literal" a smoke row makes, and the LEVEL it is emitted
    /// at. Three pairs today: the respawn-guard row's two strings, and the
    /// pre-install flush line that the §1 updater row reads.
    ///
    /// The respawn-guard row asserts "Both are `warn!`, so both clear the
    /// release log floor" and nothing pinned that: the first sat at `info!`
    /// under a `Warn` floor for a whole review round, which is #1746 recreated
    /// on the row whose job is to catch it. `verdict_line_carries_…` covers only
    /// the Quit row's verdict line, so this is a separate agreement, not an
    /// extension of that one.
    ///
    /// **The anchor, stated exactly, because the previous version's docstring
    /// claimed more than it checked.** For each literal: it appears EXACTLY ONCE
    /// in its whole source file, and the text immediately before it is
    /// `log::warn!(` — opening quote, optional whitespace, then the macro. So the
    /// literal must be that macro's first argument.
    ///
    /// That is deliberately not "the nearest preceding `log::` token", which was
    /// the old rule and was an anchor failure rather than a matching one: it
    /// stayed green when the literal was hoisted to a `let` (the nearest `log::`
    /// was then some earlier `warn!`) and green when the call was deleted with
    /// the literal left behind in a comment. Both are red now, as is a second
    /// occurrence anywhere — including one added in a doc comment, which will
    /// look like a false positive and is the price of the uniqueness rule.
    ///
    /// **The needles are `concat!`-ed rather than written whole**, so the
    /// verbatim sequence never appears in this test. That is what lets the scan
    /// read the ENTIRE file with no "production half" filter: the previous
    /// version split at the first `#[cfg(test)]`, which is the test module in
    /// `sidecar.rs` but is line 32 in `lib.rs`, so the same filter that worked
    /// here silently excluded almost all of the other file. One fewer filter is
    /// one fewer thing to attack.
    ///
    /// What it still does not check: `log::warn!(target: …, "literal")`, and a
    /// comment interposed between the macro and its first argument. Neither
    /// appears here, and both fail CLOSED — they turn this red rather than
    /// letting a level change through.
    #[test]
    fn respawn_guard_lines_are_warns_and_match_the_smoke_checklist() {
        let sidecar_src = include_str!("sidecar.rs");
        let lib_src = include_str!("lib.rs");
        let checklist = include_str!("../../docs/release-smoke-checklist.md");

        // (literal, doc name, doc text, source name, source text, log macro).
        // The macro is `warn!` unless the line is worse than a warning; either
        // way it must clear the release `LevelFilter::Warn` floor.
        let pairs: [(&str, &str, &str, &str, &str, &str); 5] = [
            (
                concat!("start_sidecar: shutdown in progress", " — not spawning"),
                "release-smoke-checklist.md",
                checklist,
                "sidecar.rs",
                sidecar_src,
                "log::warn!(",
            ),
            (
                concat!(
                    "start_sidecar: shutdown began while spawning",
                    " — killing the fresh child"
                ),
                "release-smoke-checklist.md",
                checklist,
                "sidecar.rs",
                sidecar_src,
                "log::warn!(",
            ),
            (
                concat!("Pre-install: graceful sidecar", " shutdown complete"),
                "release-smoke-checklist.md",
                checklist,
                "lib.rs",
                lib_src,
                "log::warn!(",
            ),
            // #2359's no-tray row greps these two in an installed build.
            (
                concat!("System tray unavailable: no appindicator", " library could be loaded"),
                "release-smoke-checklist.md",
                checklist,
                "lib.rs",
                lib_src,
                "log::error!(",
            ),
            (
                concat!("No tray icon", " — exiting on window close"),
                "release-smoke-checklist.md",
                checklist,
                "lib.rs",
                lib_src,
                "log::warn!(",
            ),
        ];

        for (line, doc_name, doc, src_name, src, log_macro) in pairs {
            assert!(
                doc.contains(line),
                "{doc_name} no longer greps for {line:?} — the row and the code have drifted"
            );

            let hits: Vec<usize> = src.match_indices(line).map(|(i, _)| i).collect();
            assert_eq!(
                hits.len(),
                1,
                "{line:?} must appear exactly once in {src_name} (found {}), or this guard can \
                 anchor on a comment while the real call is gone",
                hits.len()
            );

            let at = hits[0];
            let before = &src[..at];
            assert!(
                before.ends_with('"'),
                "{line:?} in {src_name} is not the start of a string literal"
            );
            let before_quote = before[..before.len() - 1].trim_end();
            assert!(
                before_quote.ends_with(log_macro),
                "{line:?} must be the first argument of a {log_macro} in {src_name} — the release \
                 floor is LevelFilter::Warn and {doc_name} greps an installed build; found {:?}",
                &before_quote[before_quote
                    .char_indices()
                    .rev()
                    .nth(23)
                    .map_or(0, |(i, _)| i)..]
            );
            // …and that macro must not itself be commented out. Without this,
            // deleting the call and leaving `// was: log::warn!("…");` behind
            // satisfied every other rule here — measured, not reasoned: it was
            // the one survivor of the first four mutations this guard was
            // attacked with, and it is the exact anchor failure (guard pinned to
            // a comment, real call gone) that the previous mechanism died of.
            let macro_at = before_quote.len() - log_macro.len();
            let line_start = src[..macro_at].rfind('\n').map_or(0, |i| i + 1);
            assert!(
                !src[line_start..macro_at].contains("//"),
                "the {log_macro} carrying {line:?} in {src_name} is commented out — the literal is \
                 still present but nothing emits it"
            );
        }
    }

    /// A loopback stand-in that ACCEPTS the POST and then never answers, holding
    /// the connection open past the client timeout before closing the port.
    ///
    /// This is the shape the server presents when `/api/shutdown` registered its
    /// `res.once("close", …)` handler and then the reply did not make it back in
    /// time: the flush IS running. Returns the address.
    fn stub_that_accepts_and_never_replies(hold: Duration) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("set_nonblocking");
        std::thread::spawn(move || {
            let accept_by = std::time::Instant::now() + Duration::from_secs(5);
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        // Stop listening immediately so the /health poll that
                        // follows hits a CLOSED port and fails fast.
                        drop(listener);
                        std::thread::sleep(hold);
                        drop(stream);
                        return;
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if std::time::Instant::now() >= accept_by {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return,
                }
            }
        });
        addr
    }

    /// A POST that times out must NOT be classified `PostFailed`.
    ///
    /// `PostFailed` skips `wait_for_server_gone` and drops straight to the hard
    /// kill — which, on a request the handler already accepted, kills the flush
    /// partway through `autoSaveAllToDisk` while logging a verdict that reads as
    /// "the shutdown never started". Runs in ~400 ms on a shortened client
    /// timeout; the real one is 5 s.
    #[test]
    fn an_unconfirmed_post_waits_for_the_port_instead_of_reporting_post_failed() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let addr = stub_that_accepts_and_never_replies(Duration::from_millis(600));
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_millis(300)).expect("build client");

        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            2,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            // `None` = no identity check, i.e. the behaviour these five
            // cases were written against (#1812).
            None,
            false,
        ));

        assert_eq!(
            report.verdict,
            GracefulStop::PostUnconfirmed,
            "a timeout is not a refusal — the flush may already be running"
        );
        assert_ne!(report.verdict, GracefulStop::PostFailed);
        assert_eq!(
            report.already_in_progress, None,
            "no 202 body was read, so this is unknown rather than false"
        );
    }

    /// A loopback stand-in that refuses `/api/shutdown` with 403 and keeps
    /// answering `/health` with 200 for `lifetime`.
    ///
    /// The healthy `/health` is what makes the elapsed-time assertion below
    /// binding: a version that (wrongly) ran `wait_for_server_gone` after a
    /// refusal would burn the whole deadline here rather than returning at once.
    fn stub_that_refuses_shutdown_and_stays_healthy(lifetime: Duration) -> std::net::SocketAddr {
        use std::io::{Read, Write};
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("set_nonblocking");
        std::thread::spawn(move || {
            let until = std::time::Instant::now() + lifetime;
            while std::time::Instant::now() < until {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).expect("blocking stream");
                        let mut buf = [0u8; 1024];
                        let read = stream.read(&mut buf).unwrap_or(0);
                        let head = String::from_utf8_lossy(&buf[..read]).to_string();
                        let response = if head.starts_with("POST /api/shutdown") {
                            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        } else {
                            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                        };
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        addr
    }

    /// A loopback stand-in that breaks the POST connection AFTER reading the
    /// request, and answers everything else 404 so the port reads as released.
    ///
    /// `shutdown_reply` is written before the close: `""` gives EOF with no
    /// response at all, and a truncated 2xx head gives a body that never
    /// completes. Both are DELIVERED requests — the server got them, its
    /// `res.once("close", …)` would have fired — which is the class the whole
    /// `PostFailed`/`PostUnconfirmed` split exists for.
    fn stub_that_breaks_after_reading(
        shutdown_reply: &'static str,
        lifetime: Duration,
    ) -> std::net::SocketAddr {
        use std::io::{Read, Write};
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("set_nonblocking");
        std::thread::spawn(move || {
            let until = std::time::Instant::now() + lifetime;
            while std::time::Instant::now() < until {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).expect("blocking stream");
                        let mut buf = [0u8; 2048];
                        let read = stream.read(&mut buf).unwrap_or(0);
                        let head = String::from_utf8_lossy(&buf[..read]).to_string();
                        if head.starts_with("POST /api/shutdown") {
                            if !shutdown_reply.is_empty() {
                                let _ = stream.write_all(shutdown_reply.as_bytes());
                                let _ = stream.flush();
                            }
                        } else {
                            // 404: `check_health_at` requires a 2xx, so this
                            // reads as "the port is released" and the wait
                            // returns immediately instead of paying the OS's
                            // ~2s connect refusal on every poll.
                            let _ = stream.write_all(
                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            );
                            let _ = stream.flush();
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        addr
    }

    /// **The case the round-3 fix was written for, and the one nothing covered.**
    ///
    /// A POST that is delivered and then loses its connection is neither
    /// `is_timeout()` nor `is_connect()` — measured on this platform, an EOF
    /// before any response byte surfaces as
    /// `hyper::Error(IncompleteMessage)` with both predicates false. Round 3's
    /// predecessor keyed the waiting arm on `is_timeout() && !is_connect()`, so
    /// this fell through to the catch-all and hard-killed a sidecar that was
    /// (per `shutdown.ts:75`'s `res.once("close", …)`) already running
    /// `autoSaveAllToDisk`.
    ///
    /// The two POST tests that existed pinned neither direction of that split:
    /// one drove a client timeout, which BOTH predicates route to the wait, and
    /// the other drove a 403, which never reaches an `Err` arm at all. A full
    /// revert to the old predicate left the suite green. This test is red under
    /// it — verified by applying the revert, not by reading it.
    #[test]
    fn a_post_delivered_then_broken_is_unconfirmed_not_refused() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let addr = stub_that_breaks_after_reading("", Duration::from_secs(3));
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_secs(5)).expect("build client");

        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            3,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            // `None` = no identity check, i.e. the behaviour these five
            // cases were written against (#1812).
            None,
            false,
        ));

        assert_eq!(
            report.verdict,
            GracefulStop::PostUnconfirmed,
            "a delivered request whose transport broke may have started the flush — killing it \
             without waiting is #1756 inside its own fix"
        );
        assert_ne!(
            report.verdict,
            GracefulStop::PostFailed,
            "PostFailed is reserved for causes that PROVE nothing started"
        );
        assert_eq!(report.already_in_progress, None);
    }

    /// The narrowed side of the same split: a connect-level failure really does
    /// prove nothing was delivered, so it must classify `PostFailed`.
    ///
    /// Measured rather than assumed, because it is platform-shaped: on Windows
    /// the OS takes ~2s of SYN retransmits to refuse a closed loopback port, so
    /// the client timeout must be longer than that for the refusal to win. At
    /// the production 5s it does, and reqwest reports `is_connect() == true`; at
    /// 2s the request timeout wins first and reports `is_timeout()` instead —
    /// which is why the timeout here is explicit and generous.
    #[test]
    fn a_connect_failure_reports_post_failed() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        // Bind then drop: the port is dead but almost certainly unclaimed.
        let addr = {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            listener.local_addr().expect("local_addr")
        };
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_secs(8)).expect("build client");

        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            3,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            // `None` = no identity check, i.e. the behaviour these five
            // cases were written against (#1812).
            None,
            false,
        ));

        assert_eq!(
            report.verdict,
            GracefulStop::PostFailed,
            "nothing was ever delivered, so there is no flush to protect"
        );
        assert_eq!(report.already_in_progress, None);
    }

    /// A 2xx whose body never completes must report `already_in_progress`
    /// UNKNOWN, not `false`.
    ///
    /// This is not hypothetical: the handler's `res.once("close", …)` calls
    /// `requestShutdown`, which exits the process — so the server writing its
    /// 202 head and dying before the body lands is the ordinary success path
    /// racing itself. Measured: reqwest returns `Ok(resp)` with status 202 and
    /// then fails the body read with `IncompleteBody`.
    ///
    /// Until this, `read_already_in_progress` returned a bare `bool` and
    /// answered `false` here, which the verdict line printed as
    /// `already_in_progress=false` — "the server said no" for "we never found
    /// out", the exact substitution the `Option` was introduced to end, one
    /// function below where it was introduced.
    #[test]
    fn a_truncated_2xx_body_reports_unknown_not_false() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let addr = stub_that_breaks_after_reading(
            "HTTP/1.1 202 Accepted\r\nContent-Length: 100\r\n\r\n{\"data\":{\"shu",
            Duration::from_secs(3),
        );
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_secs(5)).expect("build client");

        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            3,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            // `None` = no identity check, i.e. the behaviour these five
            // cases were written against (#1812).
            None,
            false,
        ));

        assert_eq!(
            report.verdict,
            GracefulStop::Flushed,
            "the POST was accepted and the port then read as released"
        );
        assert_eq!(
            report.already_in_progress, None,
            "the body never arrived, so this is unknown — printing `false` here is the server \
             answering a question it was never asked"
        );
    }

    /// The other half of the timeout finding: a REFUSED POST really does mean
    /// the sequence never started — `src/server/mcp/routes/shutdown.ts` answers
    /// 403 before registering its `close` handler — so it must still skip the
    /// wait and drop to the hard kill.
    ///
    /// Pinned by elapsed time as well as by verdict: the stub keeps `/health`
    /// answering 200, so a version that waited would spend the full deadline.
    #[test]
    fn a_refused_post_reports_post_failed_without_waiting_for_the_port() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let addr = stub_that_refuses_shutdown_and_stays_healthy(Duration::from_secs(4));
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_secs(5)).expect("build client");

        let started = std::time::Instant::now();
        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            3,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            // `None` = no identity check, i.e. the behaviour these five
            // cases were written against (#1812).
            None,
            false,
        ));
        let elapsed = started.elapsed();

        assert_eq!(report.verdict, GracefulStop::PostFailed);
        assert_eq!(
            report.already_in_progress, None,
            "no 202 was read here either — Some is reserved for a successful POST"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "a refused POST must not pay the 3s port wait (elapsed {elapsed:?})"
        );
    }

    /// A `prepare` that panicked degrades to `Prep { client: None }`, which the
    /// clientless early return used to report as `panicked=false` — byte-identical
    /// to "there was simply no HTTP client", on the one run whose cause matters.
    #[test]
    fn a_panicked_prepare_reaches_the_verdict_line() {
        let (outcome, _proof) = graceful::attempt(
            graceful::Prep {
                owned_child: false,
                owned_child_pid: None,
                client: None,
                panicked: true,
                skip_expected: false,
            },
            EXIT_GRACEFUL_BUDGET,
            GRACEFUL_SHUTDOWN_DEADLINE_SECS,
            Endpoints::PRODUCTION,
        );
        assert!(
            outcome.panicked,
            "a prepare-panic must survive the clientless short-circuit"
        );
        let line = exit_verdict_line(Duration::from_millis(0), &outcome);
        assert!(line.contains("panicked=true"), "{line}");
    }

    /// `already_in_progress` has three states, and the third has to be legible:
    /// `false` used to mean both "the 202 said false" and "we never found out".
    #[test]
    fn an_unknown_already_in_progress_renders_as_unknown() {
        let unknown = graceful::Outcome {
            attempted: true,
            timed_out: true,
            owned_child: true,
            panicked: false,
            verdict: None,
            already_in_progress: None,
        };
        let line = exit_verdict_line(Duration::from_millis(0), &unknown);
        assert!(line.contains("already_in_progress=unknown"), "{line}");
        assert!(!line.contains("already_in_progress=false"), "{line}");
    }

    /// `StopReport` is `#[must_use]` so the two non-exit callers cannot drop it,
    /// and `unflushed_warning` is what they put in the log and the failure
    /// dialog. Only `Flushed` is silent.
    #[test]
    fn only_a_flush_produces_no_unflushed_warning() {
        for verdict in [
            GracefulStop::Skipped,
            GracefulStop::PostFailed,
            GracefulStop::TimedOut,
            GracefulStop::PostUnconfirmed,
        ] {
            let report = StopReport {
                verdict,
                already_in_progress: Some(false),
            };
            let msg = report
                .unflushed_warning("Pre-install")
                .unwrap_or_else(|| panic!("{verdict:?} must warn"));
            assert!(msg.contains("Pre-install"), "{msg}");
            assert!(msg.contains(verdict.as_str()), "{msg}");
        }
        let flushed = StopReport {
            verdict: GracefulStop::Flushed,
            already_in_progress: Some(false),
        };
        assert!(flushed.unflushed_warning("Pre-install").is_none());
    }

    /// Every URL this client dials is `127.0.0.1`, and hyper-util's proxy
    /// matcher has no loopback exemption — an ambient `http_proxy` would send
    /// the `/api/shutdown` POST off-box and #1756 would be silently unfixed
    /// there. `.no_proxy()` is what prevents it.
    ///
    /// Asserted by consequence, against a real ambient `http_proxy` pointed at a
    /// dead port: reqwest 0.12 builds its system matcher from the environment at
    /// `Client::build()` time, so a client without `.no_proxy()` cannot reach a
    /// live loopback listener while that variable is set. The control arm is the
    /// load-bearing half — without it, a green positive would also be produced
    /// by an environment reqwest never read.
    #[test]
    fn the_http_client_ignores_an_ambient_proxy() {
        let _serialise = FLAG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dead_proxy = {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            listener.local_addr().expect("local_addr")
        };
        // One stub serves BOTH arms, and it answers 403 rather than accepting a
        // single connection and stopping: a `stub_shutdown_endpoint()` per arm
        // would leave the control's listener waiting out its whole 5 s accept
        // deadline on a connection that is correctly never made, costing ~7 s
        // for no extra signal.
        let addr = stub_that_refuses_shutdown_and_stays_healthy(Duration::from_secs(3));

        // The environment is process-wide, so this test holds `FLAG_LOCK` and
        // every other test in this module that builds a reqwest client takes it
        // too — reqwest reads the proxy env at `build()` with no process-level
        // cache, so an unserialised build elsewhere would be diverted and fail
        // for a reason that looks like its own. Residual, and not fixable
        // in-process: `set_var` is still a data race against a `getenv` on any
        // thread this lock does not reach. Edition 2021, so it compiles; a
        // subprocess is the only true fix and is out of proportion here.
        let previous = std::env::var("http_proxy").ok();
        std::env::set_var("http_proxy", format!("http://{dead_proxy}"));
        // An ambient `no_proxy` listing loopback (a sandboxed CI runner or a
        // proxied dev container exports one) exempts 127.0.0.1 from the dead
        // proxy, so the control arm reaches the stub and the test fails for a
        // reason that is the environment's, not the client's. Clear both
        // spellings for the duration; restored below with `http_proxy`.
        let previous_no_proxy = [
            ("no_proxy", std::env::var("no_proxy").ok()),
            ("NO_PROXY", std::env::var("NO_PROXY").ok()),
        ];
        for (key, _) in &previous_no_proxy {
            std::env::remove_var(key);
        }

        // Control: the same builder WITHOUT `.no_proxy()` must be diverted.
        let proxied = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .expect("build client");
        // `send()` builds its timeout `Sleep` EAGERLY, so it must be constructed
        // inside the async block — as an argument it panics with "there is no
        // reactor running". Same trap as `graceful::attempt`'s `timeout()`.
        let control = tauri::async_runtime::block_on(async {
            proxied.post(format!("http://{addr}/api/shutdown")).send().await
        });

        let client = build_http_client(Duration::from_secs(2)).expect("build client");
        let direct = tauri::async_runtime::block_on(async {
            client.post(format!("http://{addr}/api/shutdown")).send().await
        });

        match previous {
            Some(v) => std::env::set_var("http_proxy", v),
            None => std::env::remove_var("http_proxy"),
        }
        for (key, value) in previous_no_proxy {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }

        assert!(
            control.is_err(),
            "the control must be diverted to the dead proxy — otherwise this test proves nothing"
        );
        assert!(
            direct.is_ok(),
            "build_http_client must reach loopback directly: {direct:?}"
        );
    }

    #[test]
    fn exit_budget_covers_the_deadline_plus_two_client_timeouts() {
        assert_eq!(
            EXIT_GRACEFUL_BUDGET_SECS,
            GRACEFUL_SHUTDOWN_DEADLINE_SECS + 2 * HTTP_CLIENT_TIMEOUT.as_secs() + 1
        );
        // The literal is the load-bearing half: restating the definition alone
        // would be a tautology that survives any change to the inputs.
        assert_eq!(GRACEFUL_SHUTDOWN_DEADLINE_SECS, 6);
        assert_eq!(HTTP_CLIENT_TIMEOUT.as_secs(), 5);
        assert_eq!(EXIT_GRACEFUL_BUDGET_SECS, 17);
        assert_eq!(EXIT_GRACEFUL_BUDGET, Duration::from_secs(17));
    }
}

/// #1812 — the health poll and the shutdown POST must know WHICH process is
/// answering :3479, not merely that something is.
#[cfg(test)]
mod health_identity_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener};
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    /// The pure extractor every identity check is keyed on. The last three
    /// cases are the discriminating ones: a missing `pid` must be `None` (a
    /// `serde` default or an `unwrap_or(child_pid)` would restore today's bug
    /// against every pre-fix server), and a non-JSON body must be `None` too (a
    /// `contains("pid")` string check would pass).
    #[test]
    fn health_body_pid_requires_a_numeric_pid() {
        assert_eq!(health_body_pid(r#"{"status":"ok","pid":4242}"#), Some(4242));
        assert_eq!(health_body_pid(r#"{"status":"ok","pid":4243}"#), Some(4243));
        assert_eq!(health_body_pid(r#"{"status":"ok"}"#), None);
        assert_eq!(health_body_pid("pid 4242, honest"), None);
        assert_eq!(health_body_pid(""), None);
    }

    /// Answer every request with one fixed 200 body.
    fn stub_health_body(body: &'static str, lifetime: Duration) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("set_nonblocking");
        std::thread::spawn(move || {
            let until = std::time::Instant::now() + lifetime;
            while std::time::Instant::now() < until {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).expect("blocking stream");
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        addr
    }

    /// The call-site test: the predicate existing and passing its own unit test
    /// pins nothing about anything consulting it.
    ///
    /// The explicit 1 s `timeout` is what keeps the mismatch case at ~1 s rather
    /// than `HEALTH_TIMEOUT`'s 30 s on all three required `rust-test` legs and
    /// in the pre-push hook — the cost that makes deleting this case attractive.
    #[test]
    fn wait_for_health_at_accepts_only_the_child_it_spawned() {
        let dead = AtomicBool::new(false);
        let client = build_http_client(Duration::from_secs(5)).expect("build client");

        let foreign = stub_health_body(r#"{"status":"ok","pid":999999}"#, Duration::from_secs(5));
        let foreign_url = format!("http://{foreign}/health");
        let result = tauri::async_runtime::block_on(wait_for_health_at(
            &client,
            &foreign_url,
            &dead,
            4242,
            Duration::from_secs(1),
        ));
        assert!(
            result.is_err(),
            "a 2xx from a DIFFERENT process must not be accepted as our sidecar"
        );

        let ours = stub_health_body(r#"{"status":"ok","pid":4242}"#, Duration::from_secs(5));
        let ours_url = format!("http://{ours}/health");
        let result = tauri::async_runtime::block_on(wait_for_health_at(
            &client,
            &ours_url,
            &dead,
            4242,
            Duration::from_secs(2),
        ));
        assert_eq!(
            result,
            Ok(()),
            "a 2xx naming our own pid must be accepted: {result:?}"
        );
    }

    /// The grace arm (#1812 review): a pid-LESS 2xx is accepted once
    /// `PIDLESS_HEALTH_GRACE` has elapsed, while a pid MISMATCH never is.
    ///
    /// Without the grace, a Tauri shell paired with a Node `dist` older than
    /// the identity check never starts — four `HEALTH_TIMEOUT` attempts into a
    /// "Retry Server Start" dialog that retries into the same wall. The second
    /// half is what keeps the grace from becoming "accept anything": both
    /// bodies are unverifiable-looking, and only the pid-less one is let
    /// through.
    ///
    /// The 2 s / 1 s timeouts keep this at ~3 s rather than `HEALTH_TIMEOUT`'s
    /// 30 s; `grace` is `min(PIDLESS_HEALTH_GRACE, timeout / 2)`, so the first
    /// call accepts at ~1 s.
    #[test]
    fn wait_for_health_at_accepts_a_pidless_body_after_the_grace() {
        let dead = AtomicBool::new(false);
        let client = build_http_client(Duration::from_secs(5)).expect("build client");

        let legacy = stub_health_body(
            r#"{"status":"ok","version":"0.1.0","transport":"http"}"#,
            Duration::from_secs(6),
        );
        let legacy_url = format!("http://{legacy}/health");
        let started = std::time::Instant::now();
        let result = tauri::async_runtime::block_on(wait_for_health_at(
            &client,
            &legacy_url,
            &dead,
            4242,
            Duration::from_secs(2),
        ));
        assert_eq!(
            result,
            Ok(()),
            "a pid-less 2xx must be accepted after the grace rather than bricking startup: {result:?}"
        );
        assert!(
            started.elapsed() >= Duration::from_millis(900),
            "the grace must actually be waited out, not skipped"
        );

        // The mismatch arm is untouched: a DIFFERENT current process still
        // fails for the full bound.
        let foreign = stub_health_body(r#"{"status":"ok","pid":999999}"#, Duration::from_secs(3));
        let foreign_url = format!("http://{foreign}/health");
        let result = tauri::async_runtime::block_on(wait_for_health_at(
            &client,
            &foreign_url,
            &dead,
            4242,
            Duration::from_secs(1),
        ));
        assert!(
            result.is_err(),
            "the grace must not extend to a body that names a different pid"
        );
    }

    /// The grace is for an old Tandem, not for whatever else answers 2xx. Each
    /// body here was accepted before, and the user was then told that Tandem
    /// had crashed instead of that the port was taken.
    #[test]
    fn wait_for_health_at_never_accepts_another_program() {
        let dead = AtomicBool::new(false);
        let client = build_http_client(Duration::from_secs(5)).expect("build client");
        for body in ["hello", "{}", r#"{"status":"ok","version":"3.1.0"}"#] {
            let other = stub_health_body(body, Duration::from_secs(3));
            let result = tauri::async_runtime::block_on(wait_for_health_at(
                &client,
                &format!("http://{other}/health"),
                &dead,
                4242,
                Duration::from_secs(1),
            ));
            let err = result.expect_err("another program must not be taken for our sidecar");
            assert!(err.contains("not Tandem"), "{body}: {err}");
        }
    }

    #[test]
    fn only_an_old_tandem_health_body_is_legacy() {
        let legacy = r#"{"status":"ok","version":"0.24.1","transport":"http"}"#;
        assert!(health_body_is_legacy_tandem(legacy));
        for other in [
            "",
            "hello",
            "[]",
            r#""ok""#,
            r#"{"status":"ok","version":"1"}"#,
            r#"{"status":"up","version":"1","transport":"http"}"#,
            r#"{"status":"ok","version":1,"transport":"http"}"#,
            // Names a pid, readable or not: the identity check decides.
            r#"{"status":"ok","version":"1","transport":"http","pid":"x"}"#,
        ] {
            assert!(!health_body_is_legacy_tandem(other), "{other}");
        }
    }

    #[test]
    fn an_oversized_health_body_reads_as_empty() {
        let big: &'static str =
            Box::leak("x".repeat(MAX_HEALTH_BODY_BYTES + 1).into_boxed_str());
        let addr = stub_health_body(big, Duration::from_secs(3));
        let client = build_http_client(Duration::from_secs(5)).expect("build client");
        let body = tauri::async_runtime::block_on(async {
            read_health_body(client.get(format!("http://{addr}")).send().await.unwrap()).await
        });
        assert_eq!(body, "");
    }

    #[derive(Clone, Copy)]
    enum FirstHealth {
        /// Answer the first `/health` with this 200 body.
        Body(&'static str),
        /// Accept the first `/health` and never answer it.
        Silent,
    }

    /// A loopback stand-in serving both `/health` and `/api/shutdown`.
    ///
    /// The FIRST health request takes `mode` — that is the identity GET.
    /// Subsequent ones answer 404, which `check_health_at` reads as "the port is
    /// released", so `wait_for_server_gone` returns immediately instead of
    /// paying a connect refusal per poll. Every connection is handled on its own
    /// thread so a silent health hold cannot block the shutdown POST.
    ///
    /// Returns the address and a counter of shutdown POSTs actually received —
    /// the assertion that the flush request was, or was not, issued.
    fn stub_identity_and_shutdown(
        mode: FirstHealth,
        lifetime: Duration,
    ) -> (SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("set_nonblocking");
        let shutdown_hits = Arc::new(AtomicUsize::new(0));
        let hits = shutdown_hits.clone();
        std::thread::spawn(move || {
            let health_seen = Arc::new(AtomicUsize::new(0));
            let until = std::time::Instant::now() + lifetime;
            while std::time::Instant::now() < until {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let hits = hits.clone();
                        let health_seen = health_seen.clone();
                        std::thread::spawn(move || {
                            stream.set_nonblocking(false).expect("blocking stream");
                            stream
                                .set_read_timeout(Some(Duration::from_secs(5)))
                                .expect("read timeout");
                            let mut buf = [0u8; 4096];
                            let read = stream.read(&mut buf).unwrap_or(0);
                            let head = String::from_utf8_lossy(&buf[..read]).to_string();
                            if head.starts_with("POST /api/shutdown") {
                                hits.fetch_add(1, Ordering::Release);
                                let body = br#"{"data":{"shuttingDown":true}}"#;
                                let resp = format!(
                                    "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = stream.write_all(resp.as_bytes());
                                let _ = stream.write_all(body);
                                let _ = stream.flush();
                                return;
                            }
                            let first = health_seen.fetch_add(1, Ordering::AcqRel) == 0;
                            if first {
                                match mode {
                                    FirstHealth::Body(body) => {
                                        let resp = format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        );
                                        let _ = stream.write_all(resp.as_bytes());
                                        let _ = stream.flush();
                                    }
                                    FirstHealth::Silent => {
                                        // Accept and never answer: the identity
                                        // GET must be bounded by its own timeout,
                                        // not by the client's.
                                        std::thread::sleep(Duration::from_secs(4));
                                    }
                                }
                                return;
                            }
                            let _ = stream.write_all(
                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            );
                            let _ = stream.flush();
                        });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        (addr, shutdown_hits)
    }

    fn run_stop(
        addr: SocketAddr,
        deadline_secs: u64,
        owned_child_pid: Option<u32>,
    ) -> (StopReport, Duration) {
        let shutdown = format!("http://{addr}/api/shutdown");
        let health = format!("http://{addr}/health");
        let client = build_http_client(Duration::from_secs(5)).expect("build client");
        let started = std::time::Instant::now();
        let report = tauri::async_runtime::block_on(graceful_stop_request(
            &client,
            deadline_secs,
            Endpoints {
                shutdown: &shutdown,
                health: &health,
            },
            true,
            owned_child_pid,
            false,
        ));
        (report, started.elapsed())
    }

    /// A POSITIVE foreign identity is the one case that skips the flush.
    ///
    /// The verdict assertion is as load-bearing as the "received nothing" one:
    /// only `Posted::Refused` → `PostFailed` returns without
    /// `wait_for_server_gone`, and a foreign process never exits, so a skip that
    /// fell into the wait would burn the whole `deadline_secs` and report a
    /// `TimedOut` that is false — while "the endpoint received nothing" stayed
    /// green.
    #[test]
    fn a_foreign_pid_skips_the_shutdown_post_without_waiting() {
        let (addr, hits) = stub_identity_and_shutdown(
            FirstHealth::Body(r#"{"status":"ok","pid":999999}"#),
            Duration::from_secs(6),
        );
        let (report, elapsed) = run_stop(addr, 5, Some(4242));

        assert_eq!(hits.load(Ordering::Acquire), 0, "the flush must not be sent");
        assert_eq!(report.verdict, GracefulStop::PostFailed);
        assert!(
            elapsed < Duration::from_secs(3),
            "the skip must return immediately, not wait out deadline_secs: {elapsed:?}"
        );
    }

    /// A pid-less body is the DEFAULT answer from every sidecar built before
    /// `/health` gained `pid`. Treating "unidentified" as "foreign" would
    /// hard-kill the flush on every Quit against one of those.
    #[test]
    fn a_pid_less_health_body_still_posts_the_flush() {
        let (addr, hits) = stub_identity_and_shutdown(
            FirstHealth::Body(r#"{"status":"ok"}"#),
            Duration::from_secs(6),
        );
        let (report, _elapsed) = run_stop(addr, 3, Some(4242));

        assert_eq!(
            hits.load(Ordering::Acquire),
            1,
            "an unidentified responder is not proof of a foreign process — POST anyway"
        );
        assert_ne!(report.verdict, GracefulStop::PostFailed);
    }

    /// A health GET that accepts and never answers is a transient stall, not
    /// evidence of a foreign process — and it must not eat the exit budget.
    #[test]
    fn a_stalling_identity_probe_still_posts_the_flush_and_stays_bounded() {
        let (addr, hits) =
            stub_identity_and_shutdown(FirstHealth::Silent, Duration::from_secs(10));
        let (report, elapsed) = run_stop(addr, 3, Some(4242));

        assert_eq!(
            hits.load(Ordering::Acquire),
            1,
            "a stalled identity probe must fail OPEN — the POST is what flushes unsaved edits"
        );
        assert_ne!(report.verdict, GracefulStop::PostFailed);
        assert!(
            elapsed < EXIT_GRACEFUL_BUDGET,
            "the identity probe is bounded at 1s; the whole stop must stay well inside the exit budget: {elapsed:?}"
        );
    }
}

/// #1787 — the sidecar's app-data separation is one line, so it gets a test.
#[cfg(test)]
mod sidecar_env_tests {
    use super::*;

    /// Spelled by `concat!` so the occurrence count in
    /// `start_sidecar_folds_the_env_pairs_onto_the_command` does not count this
    /// module's own uses of it.
    const APP_DATA_KEY: &str = concat!("TANDEM_APP_", "DATA_DIR");

    /// Dropping `TANDEM_APP_DATA_DIR` does not merely leave the bug: once the
    /// desktop has claimed the LEGACY directory as `flavor: "desktop"`, the next
    /// npm `tandem` hits the flavor refusal and exits. So this is a hard-failure
    /// guard, not a hygiene one.
    #[test]
    fn sidecar_env_pairs_exports_both_data_dir_variables() {
        let pairs = sidecar_env_pairs("/tmp/x", true);
        let get = |key: &str| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| v.as_str())
        };

        assert_eq!(get("TANDEM_DATA_DIR"), Some("/tmp/x"));
        assert_eq!(
            get(APP_DATA_KEY),
            Some("/tmp/x"),
            "`resolveAppDataDir()` reads TANDEM_APP_DATA_DIR; TANDEM_DATA_DIR alone leaves the \
             desktop sharing the npm install's state root"
        );
        assert_eq!(get("TANDEM_TAURI_SIDECAR"), Some("1"));
        assert!(get("TANDEM_PORT").is_some());
        assert!(get("TANDEM_MCP_PORT").is_some());
        assert!(get("TANDEM_BIND_HOST").is_some());
        assert_eq!(
            get("NODE_ENV"),
            Some("production"),
            "a release sidecar must run Express in production mode, or its error \
             pages carry err.stack (#1822 item 6)"
        );
    }

    /// A debug / `cargo tauri dev` build must NOT get `NODE_ENV=production`:
    /// the server gates dev-only paths on `NODE_ENV !== "production"`.
    #[test]
    fn sidecar_env_pairs_sets_no_node_env_on_a_debug_build() {
        let pairs = sidecar_env_pairs("/tmp/x", false);
        assert!(
            pairs.iter().all(|(k, _)| *k != "NODE_ENV"),
            "a debug build must leave NODE_ENV unset"
        );
    }

    /// The half the value assertion above cannot make: that `start_sidecar`
    /// actually consumes the helper.
    ///
    /// Without this, adding `sidecar_env_pairs`, passing its test and leaving
    /// the original inline `.env()` chain in place ships no fix at all. The
    /// occurrence count is what pins the ONE home of the literal.
    #[test]
    fn start_sidecar_folds_the_env_pairs_onto_the_command() {
        let src = include_str!("sidecar.rs");
        let start = src
            .find("pub(crate) async fn start_sidecar")
            .or_else(|| src.find("async fn start_sidecar"))
            .expect("start_sidecar must exist");
        // Bounded window: the next top-level `\n}` closes the function body far
        // past the builder chain, so scan a generous slice rather than the whole
        // file, which would match this test module itself.
        let tail = &src[start..];
        // Char-indexed, not byte-sliced: this file is full of em dashes.
        let end = tail
            .char_indices()
            .take(20_000)
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(tail.len());
        let body = &tail[..end];
        assert!(
            body.contains("let release_build = !cfg!(debug_assertions);")
                && body.contains("sidecar_env_pairs(app_data_dir_str.as_str(), release_build)"),
            "start_sidecar must fold sidecar_env_pairs onto the command builder, \
             with release_build derived from debug_assertions"
        );

        let needle = format!("\"{APP_DATA_KEY}\"");
        let occurrences = src.matches(needle.as_str()).count();
        assert_eq!(
            occurrences, 1,
            "the TANDEM_APP_DATA_DIR literal belongs in sidecar_env_pairs and nowhere else \
             (found {occurrences})"
        );
    }
}
