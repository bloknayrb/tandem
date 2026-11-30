//! Linux reaping via prctl(PR_SET_PDEATHSIG).
//!
//! Architecture (per bubblewrap --die-with-parent and runc):
//!
//! 1. Call prctl(PR_SET_PDEATHSIG, SIGTERM) in THIS process. When our parent
//!    (Node/Tandem) dies, the kernel will send SIGTERM to us.
//! 2. CRITICAL race fix: PR_SET_PDEATHSIG is cleared when the kernel reparents
//!    us, so if parent died BEFORE prctl returned, we've missed the death and
//!    must exit immediately. Check `getppid() == expected_parent_pid` — the
//!    naive `getppid() == 1` check is wrong under systemd subreapers.
//! 3. Arm the relay (`relay.rs`): block SIGTERM/SIGINT/SIGHUP, install the
//!    handlers that forward them to the child and, for SIGTERM or SIGHUP,
//!    arm a one-shot SIGALRM for the grace-period SIGKILL escalation (#1994).
//! 4. fork() — parent half supervises, child half arms its own
//!    PR_SET_PDEATHSIG(SIGKILL) and execs Claude.
//! 5. waitpid() on child. Exit with child's exit code (or 128 + signum).
//!
//! Threading: this binary MUST be single-threaded. PR_SET_PDEATHSIG fires on
//! the thread that called prctl, not the process. With async runtimes
//! (tokio etc.), the signal can be delivered to a worker thread that's about
//! to exit, silently dropping the signal. Pure libc/nix.

use crate::common::ReaperOpts;
use crate::relay::Relay;
use nix::sys::wait::{waitid, waitpid, Id, WaitPidFlag, WaitStatus};
use nix::unistd::{execv, execvp, fork, getpid, getppid, ForkResult};
use std::ffi::CString;

/// The `--exec-with-pdeathsig` mode (#1988): arm PDEATHSIG on THIS process,
/// re-check the parent, then become `program` with `execv`. No fork, so the
/// program keeps this pid and the pipes the caller handed us.
///
/// - **SIGTERM, not SIGKILL**, so the Node sidecar runs its own shutdown and
///   flushes unsaved edits before it exits.
/// - **The signal follows the parent THREAD.** Linux sends it when the thread
///   that forked us exits, not when the parent process does, so the caller
///   must fork from a thread that lives as long as it does
///   (`src-tauri/src/sidecar_anchor.rs`).
/// - **It survives `execve`** because the program is neither setuid/setgid nor
///   carrying file capabilities (the kernel clears it for those).
/// - **The `getppid()` re-check** closes the window where the parent died
///   between our spawn and `prctl`: we would have been reparented, and the
///   signal armed on the new parent. `getppid()` returns the parent's tgid,
///   which is `std::process::id()` on the caller's side even when a non-main
///   thread forked us.
/// - **`execv`, never `execvp`, and an absolute path only.** A generic exec
///   gadget in a bundled binary must not search `PATH`; the shell always
///   passes the absolute path its sidecar resolution produced.
pub fn exec_with_pdeathsig(parent_pid: u32, program: &str, args: &[String]) -> i32 {
    if !std::path::Path::new(program).is_absolute() {
        eprintln!("tandem-reaper: --exec-with-pdeathsig needs an absolute program path");
        return 2;
    }
    let program_c = match CString::new(program) {
        Ok(c) => c,
        Err(_) => {
            eprintln!("tandem-reaper: program path contains NUL byte");
            return 2;
        }
    };
    let mut argv: Vec<CString> = Vec::with_capacity(args.len() + 1);
    argv.push(program_c.clone());
    for arg in args {
        match CString::new(arg.as_str()) {
            Ok(c) => argv.push(c),
            Err(_) => {
                eprintln!("tandem-reaper: argument contains NUL byte");
                return 2;
            }
        }
    }

    let prctl_result = unsafe {
        libc::prctl(
            libc::PR_SET_PDEATHSIG,
            libc::SIGTERM as libc::c_ulong,
            0,
            0,
            0,
        )
    };
    if prctl_result != 0 {
        eprintln!("tandem-reaper: prctl(PR_SET_PDEATHSIG) failed");
        return 1;
    }

    let actual_ppid = getppid().as_raw() as u32;
    if actual_ppid != parent_pid {
        eprintln!(
            "tandem-reaper: parent already died (expected ppid={parent_pid}, got {actual_ppid}) — not starting {program}"
        );
        return 3;
    }

    let _ = execv(&program_c, &argv);
    // `execv` only returns on failure.
    eprintln!("tandem-reaper: execv({program}) failed");
    127
}

/// The fork child's exit code when it cannot arm its parent-death signal, or
/// finds the reaper already gone, before exec. 125, as `env` and `timeout` use
/// for "the wrapper failed, the command never ran", so it reads apart from
/// Claude's own 1 and the failed exec's 127.
pub const CHILD_SETUP_FAILED: i32 = 125;

/// Between fork and exec: say why on stderr, then `_exit`. `write(2)` and
/// `_exit` only, both async-signal-safe; no allocation, no formatting.
fn child_setup_failed(msg: &[u8]) -> ! {
    unsafe {
        libc::write(2, msg.as_ptr().cast(), msg.len());
        libc::_exit(CHILD_SETUP_FAILED)
    }
}

pub fn run(opts: ReaperOpts) -> i32 {
    // 1. Set PDEATHSIG. Use libc directly — nix's prctl wrapper is awkward.
    let prctl_result = unsafe {
        libc::prctl(
            libc::PR_SET_PDEATHSIG,
            libc::SIGTERM as libc::c_ulong,
            0,
            0,
            0,
        )
    };
    if prctl_result != 0 {
        eprintln!("tandem-reaper: prctl(PR_SET_PDEATHSIG) failed");
        return 1;
    }

    // 2. Race check: parent may have died between Node spawning us and our
    //    prctl call. PDEATHSIG was set on whoever our parent is NOW; if that's
    //    not the expected parent, we've been reparented and missed the death.
    //
    // The window between spawn and prctl is a few syscalls (~1ms). PID reuse
    // during that window requires the kernel to wrap PIDs AND assign Node's
    // exact PID to a new process AND have Node die — practically impossible
    // without an active attacker forking thousands of processes. Acceptable
    // residual risk; documented per security review I6.
    let actual_ppid = getppid().as_raw() as u32;
    if actual_ppid != opts.parent_pid {
        eprintln!(
            "tandem-reaper: parent already died (expected ppid={}, got {})",
            opts.parent_pid, actual_ppid
        );
        return 0;
    }

    // 3. fork — child execs Claude, parent supervises.
    let program = match CString::new(opts.child_program.as_str()) {
        Ok(c) => c,
        Err(_) => {
            eprintln!("tandem-reaper: child program path contains NUL byte");
            return 2;
        }
    };
    let mut argv: Vec<CString> = Vec::with_capacity(opts.child_args.len() + 1);
    argv.push(program.clone());
    for arg in &opts.child_args {
        match CString::new(arg.as_str()) {
            Ok(c) => argv.push(c),
            Err(_) => {
                eprintln!("tandem-reaper: child arg contains NUL byte");
                return 2;
            }
        }
    }

    let reaper_pid = getpid();
    let relay = Relay::arm_before_fork();
    match unsafe { fork() } {
        Ok(ForkResult::Child) => {
            // Our own PDEATHSIG is NOT inherited: prctl(2) clears it in the
            // child of fork(). Arm one for Claude, so a SIGKILLed reaper (the
            // supervisor's escalation, an OOM kill) takes Claude with it, and
            // re-check the parent for the window before prctl. It then
            // survives execve unless the target is setuid/setgid.
            let armed = unsafe {
                libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGKILL as libc::c_ulong,
                    0,
                    0,
                    0,
                )
            } == 0;
            if !armed {
                child_setup_failed(b"tandem-reaper: child prctl(PR_SET_PDEATHSIG) failed\n");
            }
            if getppid() != reaper_pid {
                child_setup_failed(b"tandem-reaper: reaper died before the child exec'd\n");
            }
            relay.restore_in_child();
            // fds 0/1/2 are inherited across fork + execvp unchanged (stdio
            // contract, `reaper/tests/stdio_contract.rs`, #1869).
            let _ = execvp(&program, &argv);
            // execvp only returns on failure.
            eprintln!("tandem-reaper: execvp({}) failed", opts.child_program);
            unsafe { libc::_exit(127) };
        }
        Ok(ForkResult::Parent { child }) => {
            relay.set_child(child);
            relay.unblock();

            // Wait for the child to exit WITHOUT reaping it, then stop
            // forwarding before its pid is freed. A relayed signal interrupts
            // either wait with EINTR. Only a successful waitid proves the
            // child exited. ECHILD says it is no longer ours to wait for (an
            // inherited SIG_IGN SIGCHLD auto-reaps it), so its pid may already
            // be reused: stop forwarding and signal nothing. On any other
            // error it is still unreaped and may be running, so end it with
            // forwarding still on rather than block blind.
            loop {
                match waitid(Id::Pid(child), WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT) {
                    Ok(_) => break,
                    Err(nix::errno::Errno::EINTR) => continue,
                    Err(nix::errno::Errno::ECHILD) => {
                        relay.clear_child();
                        eprintln!("tandem-reaper: waitid: no such child (already reaped)");
                        return 1;
                    }
                    Err(e) => {
                        eprintln!("tandem-reaper: waitid failed: {} — ending the child", e);
                        return relay.terminate_and_reap(child);
                    }
                }
            }
            relay.clear_child();
            loop {
                match waitpid(child, None) {
                    Ok(WaitStatus::Exited(_, code)) => return code,
                    Ok(WaitStatus::Signaled(_, sig, _)) => return 128 + (sig as i32),
                    Ok(_) => continue,
                    Err(nix::errno::Errno::EINTR) => continue,
                    Err(e) => {
                        eprintln!("tandem-reaper: waitpid failed: {}", e);
                        return 1;
                    }
                }
            }
        }
        Err(e) => {
            eprintln!("tandem-reaper: fork failed: {}", e);
            1
        }
    }
}
