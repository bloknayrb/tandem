//! The launcher reaper's signal relay (#1994), shared by `linux::run` and
//! `macos::run`. Never by `linux::exec_with_pdeathsig` (#1988): that mode
//! execs the desktop sidecar in place, and a TERM mask left blocked there
//! would keep the sidecar from ever shutting down.
//!
//! SIGTERM, SIGINT and SIGHUP are forwarded to the child. The first SIGTERM
//! or SIGHUP arms a single SIGALRM that SIGKILLs the child `GRACE_PERIOD_SECS`
//! (5 s) later. The supervisor SIGKILLs the reaper itself 6 s after its
//! SIGTERM, and on macOS a SIGKILLed reaper orphans the child, so the
//! escalation is armed once: a repeated SIGTERM must not push it past those
//! 6 s. SIGHUP escalates too: it means the controlling terminal is gone, and
//! a Claude that outlives its session must still end.
//!
//! SIGINT is forwarded but never escalates. The supervisor never sends it; it
//! reaches the reaper only as a Ctrl+C to a foreground terminal's process
//! group, which delivers it to Claude directly as well, and Claude reads
//! SIGINT as "interrupt the turn", not "exit". Arming the alarm for it would
//! SIGKILL a Claude that chose to keep running, with no flush. A SIGTERM after
//! it still arms the escalation as usual.
//!
//! The three signals are blocked from before `fork` until the parent has
//! stored the child's pid. A handler installed after fork leaves a window
//! where the signal kills the reaper and orphans the child; one installed
//! before fork and left unblocked would forward to pid 0, i.e. drop it.
//!
//! The handlers touch only atomics, `kill(2)`, `alarm(2)` and errno, all
//! async-signal-safe. Nothing here may print: the reaper's stdout is Claude's
//! stream-json pipe.

use crate::common::GRACE_PERIOD_SECS;
use nix::errno::Errno;
use nix::sys::signal::{
    kill, sigaction, sigprocmask, SaFlags, SigAction, SigHandler, SigSet, SigmaskHow, Signal,
};
use nix::sys::wait::{waitpid, WaitPidFlag, WaitStatus};
use nix::unistd::{alarm, Pid};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::{Duration, Instant};

static CHILD_PID: AtomicI32 = AtomicI32::new(0);
static ESCALATION_ARMED: AtomicBool = AtomicBool::new(false);

const RELAYED: [Signal; 3] = [Signal::SIGTERM, Signal::SIGINT, Signal::SIGHUP];

extern "C" fn forward_term(sig: i32) {
    let saved = Errno::last_raw();
    let pid = CHILD_PID.load(Ordering::SeqCst);
    if pid > 0 {
        if let Ok(s) = Signal::try_from(sig) {
            let _ = kill(Pid::from_raw(pid), s);
        }
        // SIGINT never escalates (see the module doc). The check runs before
        // the swap, so a SIGINT cannot use up the one-shot arm.
        if sig != libc::SIGINT && !ESCALATION_ARMED.swap(true, Ordering::SeqCst) {
            alarm::set(GRACE_PERIOD_SECS);
        }
    }
    Errno::set_raw(saved);
}

extern "C" fn force_kill(_sig: i32) {
    let saved = Errno::last_raw();
    let pid = CHILD_PID.load(Ordering::SeqCst);
    if pid > 0 {
        let _ = kill(Pid::from_raw(pid), Signal::SIGKILL);
    }
    Errno::set_raw(saved);
}

/// The process state the relay changed, kept so the child can put it back.
pub struct Relay {
    old_mask: SigSet,
    old_actions: Vec<(Signal, SigAction)>,
}

impl Relay {
    /// Call just before `fork`: blocks the relayed signals, then installs the
    /// handlers. No `SA_RESTART`, so a forwarded signal interrupts the wait
    /// with `EINTR`, which every wait loop retries.
    pub fn arm_before_fork() -> Relay {
        let mut blocked = SigSet::empty();
        for sig in RELAYED {
            blocked.add(sig);
        }
        let mut old_mask = SigSet::empty();
        let _ = sigprocmask(SigmaskHow::SIG_BLOCK, Some(&blocked), Some(&mut old_mask));

        let term = SigAction::new(
            SigHandler::Handler(forward_term),
            SaFlags::empty(),
            SigSet::empty(),
        );
        let alrm = SigAction::new(
            SigHandler::Handler(force_kill),
            SaFlags::empty(),
            SigSet::empty(),
        );
        let mut old_actions = Vec::with_capacity(4);
        let installs = [
            (Signal::SIGTERM, &term),
            (Signal::SIGINT, &term),
            (Signal::SIGHUP, &term),
            (Signal::SIGALRM, &alrm),
        ];
        for (sig, action) in installs {
            if let Ok(old) = unsafe { sigaction(sig, action) } {
                old_actions.push((sig, old));
            }
        }
        Relay {
            old_mask,
            old_actions,
        }
    }

    /// The fork child, before exec: restore the inherited dispositions FIRST,
    /// then the mask. The mask survives exec, and a handler still installed
    /// when it lifts would see `CHILD_PID == 0` and swallow a signal meant for
    /// Claude. Async-signal-safe calls only, and no allocation. SIGPIPE is
    /// deliberately left as the Rust runtime set it (ignored, which survives
    /// exec): this undoes only what the relay changed, and resetting it would
    /// change what Claude inherits, a separate decision for a follow-up.
    pub fn restore_in_child(&self) {
        for (sig, old) in &self.old_actions {
            let _ = unsafe { sigaction(*sig, old) };
        }
        self.unblock();
    }

    /// The parent: record the child, so a signal from here on is forwarded.
    pub fn set_child(&self, child: Pid) {
        CHILD_PID.store(child.as_raw(), Ordering::SeqCst);
    }

    /// Stop forwarding: the child has exited (still unreaped, so its pid is
    /// not yet free for reuse), and a later signal must not reach a stranger.
    pub fn clear_child(&self) {
        CHILD_PID.store(0, Ordering::SeqCst);
    }

    /// Block the relayed signals and SIGALRM, so no handler runs until
    /// `unblock`. A caller that reaps with `WNOHANG` does it under this block and
    /// calls `clear_child` before lifting it, so no handler can `kill` the
    /// freed pid (macOS has no `waitid(WNOWAIT)` to wait without reaping).
    fn block(&self) {
        let mut set = SigSet::empty();
        for sig in RELAYED {
            set.add(sig);
        }
        set.add(Signal::SIGALRM);
        let _ = sigprocmask(SigmaskHow::SIG_BLOCK, Some(&set), None);
    }

    /// Lift the block. A signal that arrived meanwhile is delivered now.
    pub fn unblock(&self) {
        let _ = sigprocmask(SigmaskHow::SIG_SETMASK, Some(&self.old_mask), None);
    }

    /// SIGTERM the child, SIGKILL it if it outlives the grace period, and
    /// return its status as the reaper reports it. For when the child may
    /// still be running and its exit can no longer be waited for normally:
    /// the parent died (macOS), or the wait for the child failed (both).
    ///
    /// Forwarding stays on throughout, so a supervisor SIGTERM landing
    /// meanwhile is never dropped. Each non-blocking `waitpid` runs under
    /// `block`, and `clear_child` runs before the block lifts, so no handler can
    /// `kill` the pid once the reap has freed it. The first SIGTERM is sent only
    /// after a probe finds the child still unreaped, so a child already gone
    /// (`ECHILD`) is never signalled.
    pub fn terminate_and_reap(&self, child: Pid) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(GRACE_PERIOD_SECS as u64);
        let mut termed = false;
        let mut killed = false;
        loop {
            self.block();
            let done = match waitpid(child, Some(WaitPidFlag::WNOHANG)) {
                Ok(WaitStatus::Exited(_, code)) => Some(code),
                Ok(WaitStatus::Signaled(_, sig, _)) => Some(128 + (sig as i32)),
                Ok(_) | Err(Errno::EINTR) => None,
                // ECHILD and the like: there is nothing left to wait for, and
                // the pid may already be freed (an inherited SIG_IGN SIGCHLD
                // auto-reaps), so it must not be signalled.
                Err(_) => Some(1),
            };
            if let Some(code) = done {
                self.clear_child();
                self.unblock();
                return code;
            }
            // The probe just found the child unreaped, and only this process
            // can reap it, so its pid cannot be reused while the block holds:
            // signal it only here, never before a probe.
            if !termed {
                let _ = kill(child, Signal::SIGTERM);
                termed = true;
            } else if !killed && Instant::now() >= deadline {
                let _ = kill(child, Signal::SIGKILL);
                killed = true;
            }
            self.unblock();
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// `terminate_and_reap` is the path a parent death or a failed wait takes
    /// on macOS and a failed wait takes on Linux, none of which a black-box
    /// test can provoke. One test, because `CHILD_PID` is process-global.
    // Both children are reaped by `terminate_and_reap`'s own waitpid.
    #[allow(clippy::zombie_processes)]
    #[test]
    fn terminate_and_reap_ends_a_child_and_forwards_until_it_is_reaped() {
        let relay = Relay::arm_before_fork();
        relay.unblock();

        // A child that obeys SIGTERM.
        let obeys = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let pid = Pid::from_raw(obeys.id() as i32);
        relay.set_child(pid);
        assert_eq!(relay.terminate_and_reap(pid), 128 + libc::SIGTERM);
        assert_eq!(CHILD_PID.load(Ordering::SeqCst), 0, "cleared once reaped");

        // A child that ignores it: SIGKILLed after the grace, and the relay
        // still points at it the whole time it is alive.
        // It says "ready" only once the trap is set, so the SIGTERM cannot
        // land first.
        let mut ignores = Command::new("sh")
            .args(["-c", "trap '' TERM; echo ready; exec sleep 30"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("spawn sh");
        let pid = Pid::from_raw(ignores.id() as i32);
        let mut line = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(ignores.stdout.take().expect("stdout")),
            &mut line,
        )
        .expect("read ready");
        assert_eq!(line.trim(), "ready");
        relay.set_child(pid);
        let watcher = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            CHILD_PID.load(Ordering::SeqCst)
        });
        let t0 = Instant::now();
        assert_eq!(relay.terminate_and_reap(pid), 128 + libc::SIGKILL);
        assert!(
            t0.elapsed() >= Duration::from_millis(4500),
            "{:?}",
            t0.elapsed()
        );
        assert_eq!(
            watcher.join().unwrap(),
            pid.as_raw(),
            "still forwarding mid-grace"
        );
        assert_eq!(CHILD_PID.load(Ordering::SeqCst), 0);

        // A child already reaped (as an inherited SIG_IGN SIGCHLD would):
        // ECHILD on the first probe, so it returns at once, clears the relay
        // and never signals the possibly reused pid.
        let mut gone = Command::new("true").spawn().expect("spawn true");
        gone.wait().expect("wait true");
        let pid = Pid::from_raw(gone.id() as i32);
        relay.set_child(pid);
        let t0 = Instant::now();
        assert_eq!(relay.terminate_and_reap(pid), 1);
        assert!(t0.elapsed() < Duration::from_secs(1), "{:?}", t0.elapsed());
        assert_eq!(CHILD_PID.load(Ordering::SeqCst), 0);

        relay.restore_in_child();
    }
}
