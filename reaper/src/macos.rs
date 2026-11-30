//! macOS reaping via kqueue(EVFILT_PROC, NOTE_EXIT).
//!
//! macOS has no prctl(PR_SET_PDEATHSIG) equivalent. The canonical approach
//! (per Chromium base/process/kill_mac.cc) is to register a kevent watching
//! the parent's PID for NOTE_EXIT, then block on kevent() until parent dies.
//!
//! Architecture:
//!
//! 1. kqueue() — create a kernel event queue.
//! 2. EV_SET(EVFILT_PROC, parent_pid, NOTE_EXIT) + kevent() to register.
//! 3. CRITICAL race fix: after registration, re-check getppid() — if it
//!    doesn't match the expected parent, parent already died (reparented to
//!    launchd, pid 1).
//! 4. Arm the relay (`relay.rs`, as on Linux, #1994): SIGTERM/SIGINT/SIGHUP
//!    to the reaper are forwarded to Claude, and the first SIGTERM or SIGHUP
//!    arms a one-shot SIGALRM that SIGKILLs Claude after the grace period. Without it the
//!    supervisor's SIGTERM killed the reaper and left Claude running. The
//!    signals stay blocked from before fork until the child's kevent is
//!    registered, so none is lost or forwarded to pid 0.
//! 5. fork() — child execs Claude; parent half blocks on kevent.
//! 6. If the child's kevent fired, it has exited: stop forwarding and reap it.
//!    Otherwise (the parent died, or the kevent wait failed) SIGTERM Claude,
//!    SIGKILL it if still alive after 5s, forwarding until it is seen exited.
//!    Exit with child's exit code (or 128+signum if it died of a signal).
//!
//! Residual: there is no parent-death signal, so a SIGKILLed reaper (the
//! supervisor's 6 s escalation, `kill -9`) still orphans Claude.

use crate::common::ReaperOpts;
use crate::relay::Relay;
use nix::sys::event::{EventFilter, EventFlag, FilterFlag, KEvent, Kqueue};
use nix::sys::signal::{kill, Signal};
use nix::sys::wait::{waitpid, WaitPidFlag, WaitStatus};
use nix::unistd::{execvp, fork, getppid, ForkResult, Pid};
use std::ffi::CString;

pub fn run(opts: ReaperOpts) -> i32 {
    // 1. Create kqueue.
    let kq = match Kqueue::new() {
        Ok(fd) => fd,
        Err(e) => {
            eprintln!("tandem-reaper: kqueue() failed: {}", e);
            return 1;
        }
    };

    // 2. Register EVFILT_PROC on parent_pid with NOTE_EXIT.
    let kev = KEvent::new(
        opts.parent_pid as usize,
        EventFilter::EVFILT_PROC,
        EventFlag::EV_ADD | EventFlag::EV_ENABLE | EventFlag::EV_ONESHOT,
        FilterFlag::NOTE_EXIT,
        0,
        0,
    );
    if let Err(e) = kq.kevent(&[kev], &mut [], None) {
        eprintln!(
            "tandem-reaper: kevent register on ppid {} failed: {}",
            opts.parent_pid, e
        );
        return 1;
    }

    // 3. Race check after registration.
    let actual_ppid = getppid().as_raw() as u32;
    if actual_ppid != opts.parent_pid {
        eprintln!(
            "tandem-reaper: parent already died (expected ppid={}, got {})",
            opts.parent_pid, actual_ppid
        );
        return 0;
    }

    // 4. fork + exec Claude.
    let program = match CString::new(opts.child_program.as_str()) {
        Ok(c) => c,
        Err(_) => return 2,
    };
    let mut argv: Vec<CString> = Vec::with_capacity(opts.child_args.len() + 1);
    argv.push(program.clone());
    for arg in &opts.child_args {
        match CString::new(arg.as_str()) {
            Ok(c) => argv.push(c),
            Err(_) => return 2,
        }
    }

    let relay = Relay::arm_before_fork();
    let child_pid = match unsafe { fork() } {
        Ok(ForkResult::Child) => {
            // fds 0/1/2 are inherited across fork + execvp unchanged (stdio
            // contract, `reaper/tests/stdio_contract.rs`, #1869).
            relay.restore_in_child();
            let _ = execvp(&program, &argv);
            eprintln!("tandem-reaper: execvp({}) failed", opts.child_program);
            unsafe { libc::_exit(127) };
        }
        Ok(ForkResult::Parent { child }) => {
            relay.set_child(child);
            child
        }
        Err(e) => {
            eprintln!("tandem-reaper: fork failed: {}", e);
            return 1;
        }
    };

    // Also watch the child for NOTE_EXIT so we wake up when EITHER dies.
    let child_kev = KEvent::new(
        child_pid.as_raw() as usize,
        EventFilter::EVFILT_PROC,
        EventFlag::EV_ADD | EventFlag::EV_ENABLE | EventFlag::EV_ONESHOT,
        FilterFlag::NOTE_EXIT,
        0,
        0,
    );
    if let Err(e) = kq.kevent(&[child_kev], &mut [], None) {
        eprintln!("tandem-reaper: kevent register on child failed: {}", e);
        // Child likely exited between fork() and EV_ADD (ESRCH). Drain it.
        // Still alive means kevent failed for a non-ESRCH reason (EACCES
        // under a tightened sandbox, EBADF if the kqueue fd was clobbered,
        // etc.). We cannot reliably watch the child, so the parent-only
        // watch could leave Claude as a zombie when it later exits. Kill it
        // proactively rather than block indefinitely.
        //
        // The relayed signals are still blocked here, so no handler can
        // forward to the pid once it is reaped.
        return match waitpid(child_pid, Some(WaitPidFlag::WNOHANG)) {
            Ok(WaitStatus::Exited(_, code)) => code,
            Ok(WaitStatus::Signaled(_, sig, _)) => 128 + (sig as i32),
            // ECHILD and the like: nothing of ours left to wait for, and the
            // pid may already be reused, so it must not be signalled.
            Err(e) => {
                eprintln!("tandem-reaper: waitpid on child failed: {}", e);
                1
            }
            Ok(_) => {
                eprintln!(
                    "tandem-reaper: cannot watch child via kqueue — killing it to avoid zombie"
                );
                let _ = kill(child_pid, Signal::SIGKILL);
                // The child may have exited on its own just before the kill
                // (ESRCH that was not yet waitable), so report what the reap
                // finds, never a guessed 1.
                exit_code(reap(child_pid))
            }
        };
    }
    // Both watches are in place: from here a relayed signal is forwarded, and
    // the child's death wakes the kevent wait below.
    relay.unblock();

    // 5. Block until one of the two kevents fires.
    let mut events = [KEvent::new(
        0,
        EventFilter::EVFILT_PROC,
        EventFlag::empty(),
        FilterFlag::empty(),
        0,
        0,
    )];

    // Only a NOTE_EXIT on the child proves it has exited; anything else (the
    // parent's NOTE_EXIT, or a kevent failure) leaves it possibly alive.
    let woke_for_child = loop {
        match kq.kevent(&[], &mut events, None) {
            Ok(n) if n > 0 => break events[0].ident() == child_pid.as_raw() as usize,
            Ok(_) => continue,
            Err(nix::errno::Errno::EINTR) => continue,
            Err(e) => {
                // We can no longer tell when the child exits, so end it now:
                // the same SIGTERM-then-SIGKILL as a parent death, with the
                // relay still forwarding until the child is seen exited.
                eprintln!(
                    "tandem-reaper: kevent wait failed: {} — ending the child",
                    e
                );
                break false;
            }
        }
    };

    if woke_for_child {
        // The child has exited (on its own, or of a relayed signal) and is
        // still unreaped, so its pid is not yet free: stop forwarding, then
        // collect the status.
        relay.clear_child();
        exit_code(reap(child_pid))
    } else {
        relay.terminate_and_reap(child_pid)
    }
}

/// A blocking `waitpid` that retries `EINTR`: a relayed signal's handler can
/// interrupt it.
fn reap(child: Pid) -> nix::Result<WaitStatus> {
    loop {
        match waitpid(child, None) {
            Err(nix::errno::Errno::EINTR) => continue,
            other => return other,
        }
    }
}

/// The exit code the reaper reports for a reaped child: its own code, or
/// `128 + signum` for a signal death. Anything else (an error, a status no
/// blocking wait returns) is 1.
fn exit_code(status: nix::Result<WaitStatus>) -> i32 {
    match status {
        Ok(WaitStatus::Exited(_, code)) => code,
        Ok(WaitStatus::Signaled(_, sig, _)) => 128 + (sig as i32),
        _ => 1,
    }
}
