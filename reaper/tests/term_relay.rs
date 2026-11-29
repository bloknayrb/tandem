//! The launcher reaper's signal relay (#1994). These run the real binary
//! against a stand-in for Claude.
//!
//! The supervisor stops Claude by SIGTERMing the reaper (Restart, stop, Off,
//! idle stop, the stdin-gone and receipt kills) and SIGKILLs the reaper itself
//! after 6 s. So the reaper must relay the SIGTERM to Claude and, if Claude
//! ignores it, SIGKILL Claude after its 5 s grace — once, however many
//! SIGTERMs arrive. Before #1994 the macOS reaper installed no handler: a
//! SIGTERM killed it and left Claude running, reparented to launchd.
//!
//! `cfg(unix)`, not `target_os = "linux"`: the macOS leg of CI's
//! `reaper-build` job is this relay's only automated proof on macOS, and a
//! linux-only gate would let that leg report green having run nothing.
//! `tests/scripts/reaper-test-wiring.test.ts` pins the gate.

#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

const REAPER: &str = env!("CARGO_BIN_EXE_tandem-reaper");

fn sh_bin() -> &'static str {
    ["/bin/sh", "/usr/bin/sh"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .expect("a sh binary")
}

fn wait_exit(child: &mut Child, within: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return Some(status);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "tandem-reaper-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

/// Alive and not a zombie. An orphaned child whose new parent never reaps it
/// (a container's pid 1, say) stays a zombie, which `kill(pid, 0)` still finds.
/// A tool that cannot run must never read as "alive": that would let a leaked
/// child pass as one the test saw die, or the reverse, for the wrong reason.
fn pid_alive(pid: i32) -> bool {
    let found = unsafe { libc::kill(pid, 0) } == 0
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    if !found {
        return false;
    }
    match process_state(pid) {
        Some(state) => !state.is_empty() && !state.starts_with('Z'),
        // No way to read the state: `kill(pid, 0)` found it, so it exists.
        None => true,
    }
}

/// The process's state letter(s), `Some("")` when it is gone, `None` when it
/// cannot be read. Linux: field 3 of `/proc/<pid>/stat`, after the `)` that
/// ends the command name (which may itself hold spaces or parens).
#[cfg(target_os = "linux")]
fn process_state(pid: i32) -> Option<String> {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => Some(
            stat.rsplit_once(')')
                .map(|(_, rest)| rest.trim_start().chars().take(1).collect())
                .unwrap_or_default(),
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(String::new()),
        Err(_) => None,
    }
}

/// Elsewhere: `ps`. A `ps` that fails to spawn or exits non-zero for a reason
/// other than "no such pid" is `None`, never a guess.
#[cfg(not(target_os = "linux"))]
fn process_state(pid: i32) -> Option<String> {
    let out = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let stat = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() || (stat.is_empty() && out.stderr.is_empty()) {
        Some(stat)
    } else {
        None
    }
}

fn signal(pid: u32, sig: i32) {
    assert_eq!(
        unsafe { libc::kill(pid as i32, sig) },
        0,
        "kill({pid}, {sig})"
    );
}

/// A running reaper and the stand-in it started. Dropping it SIGKILLs both,
/// so a failing run never leaks a `sleep 30` onto a CI runner. The stand-in is
/// killed only while it has not been seen dead, so a reused pid is never hit.
struct Run {
    reaper: Child,
    child: i32,
    child_seen_dead: bool,
    dir: PathBuf,
}

impl Run {
    /// Starts the reaper on `sh -c "<prefix> echo $$ > marker; exec sleep 30"`
    /// and waits for the marker, which holds the pid that becomes `sleep`.
    fn start(tag: &str, prefix: &str) -> Run {
        let dir = temp_dir(tag);
        let marker = dir.join("pid");
        // Write then rename, so the marker is never read half-written.
        let script = format!(
            "{prefix} echo $$ > '{m}.tmp' && mv '{m}.tmp' '{m}'; exec sleep 30",
            m = marker.display()
        );
        let mut reaper = Command::new(REAPER)
            .args([&std::process::id().to_string(), sh_bin(), "-c", &script])
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn the reaper");
        let deadline = Instant::now() + Duration::from_secs(5);
        let child = loop {
            if let Ok(text) = std::fs::read_to_string(&marker) {
                break text.trim().parse::<i32>().expect("a pid in the marker");
            }
            if Instant::now() >= deadline {
                abandon(&mut reaper, &marker, &dir);
                panic!("the stand-in never started");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        Run {
            reaper,
            child,
            child_seen_dead: false,
            dir,
        }
    }

    fn reaper_pid(&self) -> u32 {
        self.reaper.id()
    }

    fn wait_reaper(&mut self, within: Duration) -> ExitStatus {
        wait_exit(&mut self.reaper, within).expect("the reaper must exit")
    }

    fn child_dies_within(&mut self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        loop {
            if !pid_alive(self.child) {
                self.child_seen_dead = true;
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// The marker missed its deadline, so no `Run` exists and its `Drop` will
/// not run. SIGKILL whatever the reaper started (macOS has no parent-death
/// signal, so killing only the reaper would orphan a slow stand-in), then the
/// reaper, then remove the dir. The children are killed while the reaper is
/// alive and has not reaped them, so their pids cannot have been reused.
fn abandon(reaper: &mut Child, marker: &Path, dir: &Path) {
    let mut pids: Vec<i32> = Command::new("pgrep")
        .args(["-P", &reaper.id().to_string()])
        .output()
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .split_whitespace()
                .filter_map(|p| p.parse().ok())
                .collect()
        })
        .unwrap_or_default();
    // A marker written just after the deadline names the same pid; read it
    // too in case `pgrep` is missing.
    if let Ok(text) = std::fs::read_to_string(marker) {
        if let Ok(pid) = text.trim().parse::<i32>() {
            pids.push(pid);
        }
    }
    for pid in pids {
        if pid > 0 && pid_alive(pid) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
    let _ = reaper.kill();
    let _ = reaper.wait();
    let _ = std::fs::remove_dir_all(dir);
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.reaper.kill();
        let _ = self.reaper.wait();
        if !self.child_seen_dead && pid_alive(self.child) {
            unsafe { libc::kill(self.child, libc::SIGKILL) };
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn sigterm_to_the_reaper_ends_its_child() {
    let mut run = Run::start("term", "");
    signal(run.reaper_pid(), libc::SIGTERM);
    let status = run.wait_reaper(Duration::from_secs(8));
    assert_eq!(
        status.code(),
        Some(128 + libc::SIGTERM),
        "the reaper must relay the SIGTERM and exit with its child's status, not die of it: {status:?}"
    );
    assert!(
        run.child_dies_within(Duration::from_secs(2)),
        "the child must not outlive the reaper"
    );
}

#[test]
fn a_child_that_ignores_sigterm_is_sigkilled_after_the_grace() {
    let mut run = Run::start("ignore", "trap '' TERM;");
    let t0 = Instant::now();
    signal(run.reaper_pid(), libc::SIGTERM);
    let status = run.wait_reaper(Duration::from_secs(12));
    let elapsed = t0.elapsed();
    assert_eq!(
        status.code(),
        Some(128 + libc::SIGKILL),
        "status: {status:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(4500) && elapsed <= Duration::from_secs(9),
        "the SIGKILL must follow the 5 s grace, took {elapsed:?}"
    );
    assert!(run.child_dies_within(Duration::from_secs(2)));
}

/// The supervisor can SIGTERM the reaper more than once (`onStdinGone` fires
/// repeatedly) and SIGKILLs the reaper 6 s after its first SIGTERM. A second
/// SIGTERM that re-armed the 5 s alarm would push the child's SIGKILL past
/// that, and the reaper would die with the child still running.
#[test]
fn a_repeated_sigterm_does_not_postpone_the_sigkill() {
    let mut run = Run::start("repeat", "trap '' TERM;");
    let t0 = Instant::now();
    signal(run.reaper_pid(), libc::SIGTERM);
    std::thread::sleep(Duration::from_secs(4));
    signal(run.reaper_pid(), libc::SIGTERM);
    let status = run.wait_reaper(Duration::from_secs(12));
    let elapsed = t0.elapsed();
    assert_eq!(
        status.code(),
        Some(128 + libc::SIGKILL),
        "status: {status:?}"
    );
    assert!(
        elapsed < Duration::from_millis(7500),
        "the SIGKILL must come ~5 s after the FIRST SIGTERM, took {elapsed:?}"
    );
    assert!(run.child_dies_within(Duration::from_secs(2)));
}

/// SIGHUP (the terminal is gone) escalates like SIGTERM.
#[test]
fn a_child_that_ignores_sighup_is_sigkilled_after_the_grace() {
    let mut run = Run::start("hup", "trap '' HUP;");
    let t0 = Instant::now();
    signal(run.reaper_pid(), libc::SIGHUP);
    let status = run.wait_reaper(Duration::from_secs(12));
    let elapsed = t0.elapsed();
    assert_eq!(
        status.code(),
        Some(128 + libc::SIGKILL),
        "status: {status:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(4500) && elapsed <= Duration::from_secs(9),
        "the SIGKILL must follow the 5 s grace, took {elapsed:?}"
    );
    assert!(run.child_dies_within(Duration::from_secs(2)));
}

/// SIGINT is forwarded but never escalates: Claude reads it as "interrupt the
/// turn", and a Ctrl+C in a foreground terminal must not get it SIGKILLed 5 s
/// later. A SIGTERM afterwards still ends it.
#[test]
fn sigint_is_forwarded_without_escalating() {
    let mut run = Run::start("int", "trap '' INT;");
    signal(run.reaper_pid(), libc::SIGINT);
    std::thread::sleep(Duration::from_millis(6500));
    assert!(
        run.reaper.try_wait().expect("try_wait").is_none(),
        "the reaper must not exit after a SIGINT its child ignored"
    );
    assert!(
        pid_alive(run.child),
        "a SIGINT must never arm the SIGKILL escalation"
    );
    signal(run.reaper_pid(), libc::SIGTERM);
    let status = run.wait_reaper(Duration::from_secs(8));
    assert_eq!(
        status.code(),
        Some(128 + libc::SIGTERM),
        "status: {status:?}"
    );
    assert!(run.child_dies_within(Duration::from_secs(2)));
}

#[test]
fn the_childs_exit_code_is_relayed() {
    let status = Command::new(REAPER)
        .args([&std::process::id().to_string(), sh_bin(), "-c", "exit 7"])
        .stdin(Stdio::null())
        .status()
        .expect("run the reaper");
    assert_eq!(status.code(), Some(7));
}

/// Linux only: macOS has no parent-death signal, so a SIGKILLed reaper there
/// still orphans its child (the known residual). On Linux the child arms
/// `PR_SET_PDEATHSIG(SIGKILL)` before exec; the reaper's own PDEATHSIG is not
/// inherited across fork.
#[cfg(target_os = "linux")]
#[test]
fn a_sigkilled_reaper_takes_its_child_with_it() {
    let mut run = Run::start("sigkill", "");
    signal(run.reaper_pid(), libc::SIGKILL);
    run.wait_reaper(Duration::from_secs(2));
    assert!(
        run.child_dies_within(Duration::from_secs(2)),
        "the child must die with a SIGKILLed reaper"
    );
}
