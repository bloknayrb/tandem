//! Removes the Windows Firewall rules an earlier version's Cowork setup added.
//!
//! Only `delete` runs here, pinned by `tests/build/no-cowork-setup.test.ts`. The desktop uninstall scrub is the only caller.
//!
//! The `netsh` invocation uses `Command::new(<absolute path>).args([...])` —
//! never `cmd.exe`, never string concatenation, never `--%` wrappers: no shell
//! is interposed, so nothing in an argument value can be re-read as a second
//! command.
//!
//! The program slot is an absolute path from `system_paths`, never a bare name.
//! A bare `"netsh"` is resolved by Rust before `CreateProcess` sees it, and that
//! search reaches the application directory — writable by the unelevated user,
//! since Tandem installs per-user — *ahead of* System32. Resolution failure
//! fails closed onto `NetshNotFound` rather than falling back to the bare name.
//!
//! Every invocation is logged with: argv, exit code, a stdout+stderr excerpt,
//! and wall-clock duration.
//!
//! Two rules govern every captured stream that leaves this module, and both
//! fail silently when broken:
//!
//! 1. **Redact, then truncate.** `redact_home` matches the home directory as a
//!    substring, so truncating first can slice through that prefix and leave a
//!    fragment that still spells the username while no longer matching. The
//!    redaction would then be active only where truncation was not.
//! 2. **Log and print the redacted excerpt, not the raw one.** Users attach logs
//!    and console output to bug reports.

#![cfg(target_os = "windows")]

use std::fmt;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

use crate::bounded_command::{output_with_timeout, BoundedOutcome};

use crate::sentry_reporting::{home_dir_string, redact_home};

/// Suppress the console window a GUI-subsystem parent would otherwise get when
/// it spawns a console-subsystem child. `Stdio::piped()` does NOT do this — the
/// window is allocated regardless, and flashes over the uninstaller.
///
/// This is a setter, not an OR: a second flag must be `A | B` in one call.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Absolute path to `netsh.exe`, or `None` when the system directory cannot be
/// resolved.
///
/// Callers map `None` onto [`FirewallError::NetshNotFound`] — fail closed. The
/// bare name would let the loader search the (user-writable) application
/// directory ahead of System32; see the `system_paths` module.
fn netsh_path() -> Option<PathBuf> {
    let resolved = crate::system_paths::system32_exe("netsh.exe");
    if resolved.is_none() {
        log::error!("[firewall] could not resolve the Windows system directory for netsh.exe");
    }
    resolved
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/// Errors that can arise from Windows Firewall operations.
///
/// The scrub prints it to stderr and carries on; nothing branches on it.
#[derive(Debug)]
pub enum FirewallError {
    /// `netsh.exe` was not found at its anchored System32 path — a damaged
    /// Windows install, or a system directory we could not resolve at all.
    /// Never a PATH problem: PATH is not consulted (see `netsh_path`).
    NetshNotFound,
    /// `netsh.exe` ran but returned a non-zero exit code.
    NetshFailure { exit_code: i32, stderr_tail: String, stdout_tail: String },
}

impl fmt::Display for FirewallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FirewallError::NetshNotFound => {
                write!(f, "netsh.exe not found — Windows Firewall management unavailable")
            }
            FirewallError::NetshFailure {
                exit_code,
                stderr_tail,
                stdout_tail,
            } => write!(
                f,
                "netsh.exe failed (exit {exit_code}): stdout={stdout_tail:?} stderr={stderr_tail:?}"
            ),
        }
    }
}

impl std::error::Error for FirewallError {}

// ---------------------------------------------------------------------------
// Firewall rule names
// ---------------------------------------------------------------------------

/// Budget for a single `netsh` invocation (#1371).
///
/// `netsh advfirewall` is normally sub-second, but it is an external process
/// that can wedge, and the scrub runs while the user watches an uninstaller. A
/// killed call can overshoot by up to `3 x KILL_GRACE` (see `bounded_command`).
const NETSH_TIMEOUT: Duration = Duration::from_secs(5);

/// The `exit_code` a timed-out `netsh` reports, kept distinct from the `-1`
/// that means the process never started.
///
/// #1371 gave the timeout `-1`, reusing this file's established "never
/// completed" marker. That is right about what they share (no exit status was
/// ever produced) and wrong about what separates them: a timeout is
/// ENVIRONMENTAL, while a spawn failure or a path resolving to a directory is
/// a real defect in the anchoring. Sharing one code made them
/// indistinguishable, and `the_anchored_netsh_is_reachable_and_runs`
/// consequently failed a CI run on a docs-only commit, reporting "netsh never
/// started from its anchored path" when netsh was merely slow on a loaded
/// runner. That test's own docblock had claimed a slow runner could not flake
/// it.
///
/// Still negative, which is the property #1371 actually needed: it keeps the
/// timeout clear of `is_no_rules_match`, which matches exit code 1 only.
const NETSH_TIMEOUT_EXIT_CODE: i32 = -2;

/// The `exit_code` reported when the OS refused to *start* `netsh`, distinct
/// from both the `-1` that means the spawn failed for an unknown reason and
/// the `-2` above.
///
/// An AppLocker / WDAC / SRP machine refuses to start a binary with OS error
/// 1260, and an elevation-required refusal with 740. That is a property of
/// the host, not of our anchoring: the path resolved correctly and a binary
/// is sitting at it. The code
/// keeps it apart from the generic `-1` spawn failure, so the anchoring test can
/// pass on such a host instead of wedging a developer's pre-push hook.
///
/// **Detected by raw OS code, not by `ErrorKind`.** Neither 1260 nor 740
/// decodes to `ErrorKind::PermissionDenied` on this toolchain -- both come
/// back `Uncategorized`, and only OS error 5 maps to `PermissionDenied`. A
/// guard written over the kind alone would therefore miss the exact machines
/// it names while silently looking correct. That is why
/// [`SPAWN_REFUSED_OS_ERRORS`] exists.
/// `a_refusal_is_recognised_by_os_code_not_by_kind` pins the decode facts so
/// the assumption cannot quietly come back.
///
/// Negative for the same reason as [`NETSH_TIMEOUT_EXIT_CODE`].
const NETSH_SPAWN_DENIED_EXIT_CODE: i32 = -3;

/// Whether the OS refused to *start* the binary, as opposed to failing for a
/// reason that implicates our anchoring.
///
/// Raw OS code first, `ErrorKind` only as a fallback. See [`NETSH_SPAWN_DENIED_EXIT_CODE`]
/// for why the kind alone is not enough.
fn is_spawn_refusal(e: &std::io::Error) -> bool {
    e.raw_os_error()
        .is_some_and(|code| SPAWN_REFUSED_OS_ERRORS.contains(&code))
        || e.kind() == std::io::ErrorKind::PermissionDenied
}

/// The error a refused `netsh` spawn reports.
fn netsh_spawn_denied_error(e: &std::io::Error) -> FirewallError {
    FirewallError::NetshFailure {
        exit_code: NETSH_SPAWN_DENIED_EXIT_CODE,
        stderr_tail: e.to_string(),
        stdout_tail: String::new(),
    }
}

const RULE_NAME_DENY: &str = "Tandem Cowork \u{2014} Deny (elevation refused)";
const RULE_NAME_PREFIX: &str = "Tandem Cowork";

/// Redact, then truncate — in that order, which is the control and not a style
/// choice.
///
/// The other order looks equivalent and is not. Truncation cuts a fixed number
/// of bytes off one end, and either end can slice through the home-directory
/// prefix `redact_home` matches on; after that `input.contains(home)` is false,
/// the redaction silently no-ops, and the surviving fragment still spells the
/// username in full. Redaction would then be active only in the cases where
/// truncation was not — i.e. never in the long outputs that most need it.
fn redact_and_truncate(s: &str, home: Option<&str>, limit: usize) -> String {
    let trimmed = s.trim();
    let redacted = match home {
        Some(h) => redact_home(trimmed, h),
        None => std::borrow::Cow::Borrowed(trimmed),
    };
    truncate_head(&redacted, limit).to_string()
}

/// How many bytes of a captured child-process stream survive into a log line
/// and the scrub's own output. One constant for every such stream, so the two
/// excerpts cannot drift apart.
///
/// Bytes, not characters: the cap exists to bound what leaves the process, and
/// a byte count is the thing that bounds it. Localized (CJK) output therefore
/// yields fewer characters than an ASCII one, deliberately.
const CAPTURED_STREAM_TAIL_LIMIT: usize = 200;

/// Windows error codes that mean "you are not allowed to start this", but that
/// Rust's `decode_error_kind` does not map to `PermissionDenied`.
///
/// AppLocker, WDAC and SRP report `ERROR_ACCESS_DISABLED_BY_POLICY` (1260), not
/// `ERROR_ACCESS_DENIED` (5), and Rust has no `ErrorKind` for it, so it arrives
/// as `Uncategorized`. 740 is `ERROR_ELEVATION_REQUIRED`, the same class.
///
/// Checked before `kind()` because the raw code is the more specific signal;
/// it is `None` on platforms that do not produce one, so the check is inert
/// rather than wrong off Windows.
const SPAWN_REFUSED_OS_ERRORS: [i32; 2] = [1260, 740];

// ---------------------------------------------------------------------------
// Firewall rule management
// ---------------------------------------------------------------------------

/// Is this the benign "there was nothing to delete" outcome?
///
/// "No rules match the specified criteria." is written to stdout (not stderr) by
/// netsh on Windows. Only exit code 1 WITH that confirmation counts — every other
/// exit-1 failure propagates.
///
/// Its own function so the contract is unit-testable,
/// and because #1371 gave `run_netsh` a timeout arm with a negative exit code:
/// a predicate that matched on the message alone, or on any failure, would
/// silently swallow a wedged netsh as "nothing to remove".
fn is_no_rules_match(err: &FirewallError) -> bool {
    matches!(
        err,
        FirewallError::NetshFailure { exit_code: 1, stdout_tail, .. }
            if stdout_tail.contains("No rules match")
    )
}

/// Remove the allow rule and the deny-on-decline variant.
///
/// Each rule is tried whatever happened to the other: a netsh that answers in
/// another language makes "no such rule" look like a failure, and that must not
/// leave the second rule behind. The first failure is reported.
pub fn remove_cowork_rules() -> Result<(), FirewallError> {
    log::info!("[firewall] removing all Tandem Cowork firewall rules");
    let allow = nothing_to_remove_is_ok(run_netsh(&[
        "advfirewall",
        "firewall",
        "delete",
        "rule",
        &format!("name={RULE_NAME_PREFIX}"),
    ]));
    let deny = nothing_to_remove_is_ok(run_netsh(&[
        "advfirewall",
        "firewall",
        "delete",
        "rule",
        &format!("name={RULE_NAME_DENY}"),
    ]));
    allow.and(deny)
}

/// "No such rule" is success for a removal.
fn nothing_to_remove_is_ok(result: Result<(), FirewallError>) -> Result<(), FirewallError> {
    result.or_else(|e| {
        if is_no_rules_match(&e) {
            log::debug!("[firewall] no matching Tandem Cowork rule to remove");
            Ok(())
        } else {
            Err(e)
        }
    })
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/// Execute `netsh` with the given argv-form arguments.
///
/// Logs the invocation (argv, exit code, stdout/stderr tail, elapsed time).
/// Never constructs a command string — each argument is passed separately.
fn run_netsh(args: &[&str]) -> Result<(), FirewallError> {
    let Some(program) = netsh_path() else {
        return Err(FirewallError::NetshNotFound);
    };
    let mut command = Command::new(&program);
    command.creation_flags(CREATE_NO_WINDOW);
    command.args(args);

    let start = Instant::now();
    let outcome = output_with_timeout(command, NETSH_TIMEOUT);
    let elapsed = start.elapsed();

    let output = match outcome {
        Ok(BoundedOutcome::Completed(o)) => o,
        Ok(BoundedOutcome::TimedOut { pid, partial_stdout_len, partial_stderr_len }) => {
            log::error!(
                "[firewall] netsh {args:?} exceeded {}s and was killed (pid {pid}, partial \
                 stdout {partial_stdout_len}B, stderr {partial_stderr_len}B)",
                NETSH_TIMEOUT.as_secs()
            );
            // The sentinel code keeps a wedged netsh from being swallowed by
            // `is_no_rules_match` as "nothing to remove".
            return Err(netsh_timeout_error());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            log::error!("[firewall] netsh.exe not found after {:.2}s", elapsed.as_secs_f64());
            return Err(FirewallError::NetshNotFound);
        }
        Err(e) if is_spawn_refusal(&e) => {
            log::error!(
                "[firewall] host refused to start netsh after {:.2}s: {e}",
                elapsed.as_secs_f64()
            );
            return Err(netsh_spawn_denied_error(&e));
        }
        Err(e) => {
            log::error!("[firewall] netsh spawn error after {:.2}s: {e}", elapsed.as_secs_f64());
            return Err(FirewallError::NetshFailure {
                exit_code: -1,
                stderr_tail: e.to_string(),
                stdout_tail: String::new(),
            });
        }
    };

    let exit_code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    // One lookup for both the log line and the returned error, so the two cannot
    // disagree about what was redacted (#1372).
    let home = home_dir_string();

    // The resolved program is logged, not just the argv: "which netsh actually
    // ran" is the question this file's anchoring exists to answer, and a bug
    // report from a machine with a planted binary would otherwise look identical
    // to a healthy one.
    log::debug!(
        "[firewall] netsh {:?} ({:?}): exit={exit_code}, elapsed={:.2}s, stdout={:?}, stderr={:?}",
        args,
        program,
        elapsed.as_secs_f64(),
        redact_and_truncate(&stdout, home.as_deref(), CAPTURED_STREAM_TAIL_LIMIT),
        redact_and_truncate(&stderr, home.as_deref(), CAPTURED_STREAM_TAIL_LIMIT),
    );

    if !output.status.success() {
        return Err(FirewallError::NetshFailure {
            exit_code,
            stderr_tail: redact_and_truncate(&stderr, home.as_deref(), CAPTURED_STREAM_TAIL_LIMIT),
            stdout_tail: redact_and_truncate(&stdout, home.as_deref(), CAPTURED_STREAM_TAIL_LIMIT),
        });
    }

    Ok(())
}

/// The error a killed `netsh` reports (#1371).
///
/// [`NETSH_TIMEOUT_EXIT_CODE`], not `-1`: see that constant. `-1` remains this
/// file's "the process never started" marker, and either is clear of
/// `is_no_rules_match`, which matches exit code 1 only.
fn netsh_timeout_error() -> FirewallError {
    FirewallError::NetshFailure {
        exit_code: NETSH_TIMEOUT_EXIT_CODE,
        stderr_tail: format!("netsh timed out after {}s", NETSH_TIMEOUT.as_secs()),
        stdout_tail: String::new(),
    }
}

/// Return the first `max_bytes` bytes of a string, cut at a UTF-8 char boundary.
///
/// The HEAD, not the tail, and for these streams that is the difference between
/// evidence and boilerplate: `netsh` states the failure first.
fn truncate_head(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut pos = max_bytes;
    while pos > 0 && !s.is_char_boundary(pos) {
        pos -= 1;
    }
    &s[..pos]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How an anchored-probe test should read a `netsh` failure.
    ///
    /// Extracted for the same reason [`is_no_rules_match`] was: the contract is
    /// then unit-testable. The probe tests below can only ever observe whatever
    /// the host happens to do, so the arm that classifies a timeout as
    /// environmental would otherwise be an untested claim on every machine where
    /// netsh answers promptly — which is every machine except the loaded CI
    /// runner this existed to survive.
    #[derive(Debug, PartialEq, Eq)]
    enum AnchorProbe {
        /// A real defect in the anchoring — the thing the probe exists to catch.
        Broken,
        /// The host or its firewall service was uncooperative. Not our bug.
        Environmental,
    }

    fn classify_netsh_probe(err: &FirewallError) -> AnchorProbe {
        match err {
            // Resolution produced a path with no binary at it.
            FirewallError::NetshNotFound => AnchorProbe::Broken,
            // Slow host. Not sharing the -1 arm's code is the whole fix; the
            // relative order of these two arms is NOT load-bearing, because -2
            // and -1 are disjoint literals. What does matter is that both stay
            // ahead of the wildcard below, which reads everything as
            // environmental. A real netsh that somehow exited -2 would land
            // here rather than in the wildcard — both answer Environmental, so
            // the sentinel is inert against that collision rather than immune
            // to it.
            FirewallError::NetshFailure { exit_code: NETSH_TIMEOUT_EXIT_CODE, .. } => {
                AnchorProbe::Environmental
            }
            // Policy refused to start it. The anchor resolved to a real binary;
            // the host declined to run it.
            FirewallError::NetshFailure { exit_code: NETSH_SPAWN_DENIED_EXIT_CODE, .. } => {
                AnchorProbe::Environmental
            }
            // Never completed: a failed spawn, or a path resolving to a directory.
            FirewallError::NetshFailure { exit_code: -1, .. } => AnchorProbe::Broken,
            // netsh ran and said something; that is all the probe needs.
            _ => AnchorProbe::Environmental,
        }
    }

    /// The distinction the probe depends on, tested without needing a slow host.
    ///
    /// Mutation check, measured rather than reasoned: restoring
    /// `netsh_timeout_error()`'s original `-1` fails this test and
    /// `a_killed_netsh_is_not_swallowed_as_nothing_to_remove`.
    ///
    /// It is the SECOND assertion that goes red, not the first — with both
    /// codes at `-1` the sentinel arm matches first, so a timeout still reads
    /// as environmental and the genuine spawn failure below is what gets
    /// misclassified. That asymmetry is the shape of the original bug: the
    /// collision was only ever visible from the *other* side.
    #[test]
    fn a_timeout_is_classified_apart_from_a_failed_spawn() {
        assert_eq!(
            classify_netsh_probe(&netsh_timeout_error()),
            AnchorProbe::Environmental,
            "a slow host must not read as a broken anchor"
        );
        assert_eq!(
            classify_netsh_probe(&FirewallError::NetshFailure {
                exit_code: -1,
                stderr_tail: "spawn failed".to_string(),
                stdout_tail: String::new(),
            }),
            AnchorProbe::Broken,
            "a process that never started is still a real defect"
        );
        assert_eq!(classify_netsh_probe(&FirewallError::NetshNotFound), AnchorProbe::Broken);
    }

    /// A host that refuses to run netsh has not told us anything about netsh.
    ///
    /// The three spawn outcomes below are the ones a managed Windows machine
    /// actually produces, and before this they were two: `PermissionDenied`
    /// shared the generic `-1` with the unknown-reason arm, so an AppLocker /
    /// WDAC policy read as a broken anchor and would have failed a developer's
    /// pre-push hook over something they cannot change.
    ///
    /// Mutation check: returning the plain `-1` failure from
    /// `netsh_spawn_denied_error` turns the first assertion red, and nothing
    /// else in this file notices -- which is exactly how the condition stayed
    /// invisible.
    ///
    /// This test goes through `is_spawn_refusal` deliberately rather than
    /// constructing the error directly: the first version of this fix guarded
    /// on `ErrorKind::PermissionDenied` alone, which does not match the
    /// machines it named. See `a_refusal_is_recognised_by_os_code_not_by_kind`.
    #[test]
    fn a_policy_refused_spawn_is_not_a_broken_anchor() {
        let denied = std::io::Error::from_raw_os_error(1260);
        assert!(is_spawn_refusal(&denied), "os error 1260 is a refusal");
        assert_eq!(
            classify_netsh_probe(&netsh_spawn_denied_error(&denied)),
            AnchorProbe::Environmental,
            "a policy that blocks execution is the host's verdict, not ours"
        );
        // The two spawn failures it must stay distinct from.
        assert_eq!(
            classify_netsh_probe(&FirewallError::NetshFailure {
                exit_code: -1,
                stderr_tail: "spawn failed".to_string(),
                stdout_tail: String::new(),
            }),
            AnchorProbe::Broken
        );
        assert_eq!(classify_netsh_probe(&FirewallError::NetshNotFound), AnchorProbe::Broken);
        // Three distinct codes, or one of these cases is being read as another.
        let codes = [NETSH_SPAWN_DENIED_EXIT_CODE, NETSH_TIMEOUT_EXIT_CODE, -1];
        let mut distinct = codes.to_vec();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), codes.len(), "spawn outcomes must not share a code");
    }

    /// The decode facts the refusal guard depends on, measured not assumed.
    ///
    /// The first version of this guard matched `ErrorKind::PermissionDenied`
    /// and a comment claiming that is "what an AppLocker / WDAC / SRP machine
    /// reports (OS errors 1260 and 740)". It is not. On rustc 1.94 both of
    /// those decode to `Uncategorized`; only OS error 5 becomes
    /// `PermissionDenied`. So the guard would have missed every machine it was
    /// written for while reading as a correct fix -- and no test would have
    /// noticed, because the two assertions above pass just as happily on an
    /// error hand-built with the wrong kind.
    ///
    /// `ErrorKind` is `#[non_exhaustive]` and its mapping is a std
    /// implementation detail that can change between toolchains. If a future
    /// rustc starts decoding 1260 to `PermissionDenied`, the first assertion
    /// here goes red -- which is the point: it forces someone to re-read the
    /// guard rather than letting the comment drift back into being wrong.
    #[test]
    fn a_refusal_is_recognised_by_os_code_not_by_kind() {
        for code in SPAWN_REFUSED_OS_ERRORS {
            let e = std::io::Error::from_raw_os_error(code);
            assert_ne!(
                e.kind(),
                std::io::ErrorKind::PermissionDenied,
                "os error {code} decoding to PermissionDenied would make the kind \n                 fallback sufficient -- re-read is_spawn_refusal before relaxing it"
            );
            assert!(is_spawn_refusal(&e), "os error {code} must read as a refusal");
        }
        // The one code that does decode to the kind, so the fallback is not dead.
        let access_denied = std::io::Error::from_raw_os_error(5);
        assert_eq!(access_denied.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(is_spawn_refusal(&access_denied));
        // A spawn failure that implicates the anchor must NOT read as a refusal.
        assert!(!is_spawn_refusal(&std::io::Error::from_raw_os_error(87)));
        assert!(!is_spawn_refusal(&std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "absent"
        )));
    }

    /// The anchored `netsh` actually runs.
    ///
    /// Every other test in this module is a pure function over captured text, so
    /// none of them would notice if `netsh_path` resolved somewhere no binary
    /// lives — the anchoring would fail closed and the scrub would silently
    /// leave the rules behind. `show rule` is read-only (no elevation, no state
    /// change), which makes it safe as a live positive control.
    ///
    /// Asserts on the failure MODE, not on success: a machine with no Tandem
    /// rules is the normal case, and an unelevated or busy firewall service is
    /// environmental. Two modes are NOT environmental and must fail the test —
    /// `NetshNotFound` (resolution produced a path with no binary at it) and
    /// `NetshFailure { exit_code: -1 }`, which is this file's marker for "the
    /// process never completed" and is what a path pointing at a *directory*
    /// would produce.
    ///
    /// A timeout is environmental and carries its own code, so a slow runner
    /// cannot fail this. See [`NETSH_TIMEOUT_EXIT_CODE`].
    #[test]
    fn the_anchored_netsh_is_reachable_and_runs() {
        let query = format!("name={RULE_NAME_PREFIX}");
        match run_netsh(&["advfirewall", "firewall", "show", "rule", &query]) {
            Ok(()) => {}
            Err(err) => {
                assert_eq!(
                    classify_netsh_probe(&err),
                    AnchorProbe::Environmental,
                    "the anchored netsh is broken, not merely uncooperative: {err:?}"
                );
                eprintln!("[test] anchored netsh ran and returned: {err:?}");
            }
        }
    }

    #[test]
    fn test_truncate_head() {
        assert_eq!(truncate_head("hello world", 5), "hello");
        assert_eq!(truncate_head("short", 100), "short");
    }

    // -----------------------------------------------------------------------
    // #1371: a killed netsh must not be mistaken for a benign outcome.
    // -----------------------------------------------------------------------

    #[test]
    fn no_rules_match_is_only_exit_1_with_the_confirming_stdout() {
        assert!(is_no_rules_match(&FirewallError::NetshFailure {
            exit_code: 1,
            stderr_tail: String::new(),
            stdout_tail: "No rules match the specified criteria.".to_string(),
        }));
        // Exit 1 alone is not enough — malformed args and quota errors exit 1 too.
        assert!(!is_no_rules_match(&FirewallError::NetshFailure {
            exit_code: 1,
            stderr_tail: String::new(),
            stdout_tail: "The parameter is incorrect.".to_string(),
        }));
        assert!(!is_no_rules_match(&FirewallError::NetshNotFound));
    }

    #[test]
    fn a_killed_netsh_is_not_swallowed_as_nothing_to_remove() {
        // The regression this guards: laundering the timeout as `exit_code: 1`,
        // or widening `is_no_rules_match` to any failure, would make a wedged
        // netsh look like "there were no rules to delete" — so `remove_cowork_
        // rules` would report success having removed nothing.
        let timeout = netsh_timeout_error();
        assert!(
            matches!(
                timeout,
                FirewallError::NetshFailure { exit_code: NETSH_TIMEOUT_EXIT_CODE, .. }
            ),
            "the timeout must use its own sentinel: {timeout:?}"
        );
        // And it must NOT be the never-started marker. The absence of this
        // assertion is what let a slow runner report "netsh never started".
        assert_ne!(
            NETSH_TIMEOUT_EXIT_CODE, -1,
            "a timeout and a failed spawn must stay distinguishable"
        );
        assert!(!is_no_rules_match(&timeout));
        let FirewallError::NetshFailure { exit_code, ref stderr_tail, .. } = timeout else {
            unreachable!()
        };
        assert_ne!(exit_code, 1);
        assert!(
            stderr_tail.contains("timed out"),
            "the tail is rendered to the user; it must say what happened: {stderr_tail:?}"
        );
    }

    // #1372: what a captured stream may say once it leaves this module.

    const HOME: &str = r"C:\Users\bryanmartin";

    #[test]
    fn redaction_runs_before_truncation_not_after() {
        // The ordering IS the control. Truncating first cuts a fixed number of
        // bytes off one end, and either end can slice through the prefix
        // `redact_home` matches on; after that `contains(home)` is false, the
        // redaction no-ops, and the username survives in full. Redaction would
        // then be active only where truncation was not — i.e. never in the long
        // outputs that most need it.
        //
        // This input is sized so the cut lands INSIDE the username: truncate
        // first and the window keeps `C:\Users\bryanm`, after which
        // `contains(home)` is false and the redaction no-ops on a fragment that
        // still names the user. Asserting only on the full username would miss
        // that — the fragment is the leak.
        let filler = "x".repeat(CAPTURED_STREAM_TAIL_LIMIT - HOME.len() + 5);
        let raw = format!("{filler}{HOME}\\Documents\\profile.ps1 is not signed");

        let out = redact_and_truncate(&raw, Some(HOME), CAPTURED_STREAM_TAIL_LIMIT);
        assert!(
            !out.contains("Users"),
            "a fragment of the home path survived: {out:?}"
        );
        assert!(!out.contains("bryanm"), "username fragment survived: {out:?}");

        // The literal 200 rather than the constant, deliberately: an assertion
        // written in terms of the cap widens when the cap does, so widening the
        // cap to 100 KB would have stayed green.
        assert!(out.len() <= 200, "excerpt exceeded its cap: {} bytes", out.len());

        // The short case, where truncation never engages, must still redact —
        // otherwise this test would pass on an implementation that only ever
        // truncated.
        let short = redact_and_truncate(
            &format!("{HOME}\\Documents\\a.ps1"),
            Some(HOME),
            CAPTURED_STREAM_TAIL_LIMIT,
        );
        assert_eq!(short, r"~\Documents\a.ps1");
    }

    #[test]
    fn the_excerpt_keeps_the_head_of_the_error_not_its_trailer() {
        // A PowerShell ErrorRecord leads with the message and ends with the
        // `+ CategoryInfo :` trailer. Keeping the LAST 200 bytes reliably kept
        // the half nobody can act on — for the flagship case #1372 exists to
        // serve, the surviving excerpt was routinely pure boilerplate.
        let raw = format!(
            "Get-NetIPAddress : Access is denied.{}\n    + CategoryInfo : PermissionDenied",
            " ".repeat(CAPTURED_STREAM_TAIL_LIMIT)
        );
        let out = redact_and_truncate(&raw, None, CAPTURED_STREAM_TAIL_LIMIT);
        assert!(out.starts_with("Get-NetIPAddress : Access is denied."));
        assert!(!out.contains("CategoryInfo"));
    }
}
