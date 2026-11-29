//! The launcher reaper's signal relay (#1994), shared by `linux::run` and
//! `macos::run`. Never by `linux::exec_with_pdeathsig` (#1988): that mode
//! execs the desktop sidecar in place, and a TERM mask left blocked there
//! would keep the sidecar from ever shutting down.
//!
//! SIGTERM, SIGINT and SIGHUP are forwarded to the child, and the first one
//! arms a single SIGALRM that SIGKILLs the child `GRACE_PERIOD_SECS` (5 s)
//! later. The supervisor SIGKILLs the reaper itself 6 s after its SIGTERM, and
//! on macOS a SIGKILLed reaper orphans the child, so the escalation is armed
//! once: a repeated SIGTERM must not push it past those 6 s.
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
use nix::unistd::{alarm, Pid};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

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
        if !ESCALATION_ARMED.swap(true, Ordering::SeqCst) {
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
    /// Claude. Async-signal-safe calls only, and no allocation.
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

    /// Lift the block. A signal that arrived meanwhile is delivered now.
    pub fn unblock(&self) {
        let _ = sigprocmask(SigmaskHow::SIG_SETMASK, Some(&self.old_mask), None);
    }
}
