//! The reaper's stdio contract (#1869): Claude's stdin, stdout and stderr are
//! the reaper's own, byte-exact, and the reaper adds nothing to stdout.
//!
//! The supervisor talks stream-json to Claude THROUGH the reaper, so a wake
//! written after the bootstrap turn only lands if the reaper's stdin reaches
//! Claude. On Windows that happens without handle inheritance: the reaper
//! calls `CreateProcessW` with `bInheritHandles = FALSE` and no
//! `STARTF_USESTDHANDLES`, and the OS duplicates the reaper's three standard
//! handles into a console-subsystem child (see `reaper/src/windows.rs`). This
//! test is the proof that runs on windows-latest; on Linux and macOS it
//! exercises fork + execvp inheritance.
//!
//! It runs the built reaper with THIS binary as the child. `harness = false`
//! (Cargo.toml) keeps libtest's own output off the child's stdout, so what the
//! child writes is exactly what it was asked to. Deliberately not cfg-gated:
//! every `reaper-build` leg compiles and runs it, and `main` refuses a run
//! that executed fewer scenarios than its platform owes
//! (`tests/scripts/reaper-test-wiring.test.ts` pins the count).

use std::io::{BufRead, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

const REAPER: &str = env!("CARGO_BIN_EXE_tandem-reaper");
const CHILD_ENV: &str = "TANDEM_REAPER_STDIO_CHILD";
const WAIT: Duration = Duration::from_secs(20);
/// The child's exit code on stdin EOF; the reaper must relay it.
const EOF_EXIT: i32 = 7;
/// The child's exit code when one of its standard handles is missing.
const NO_STD_HANDLE_EXIT: i32 = 9;
const BIG_LEN: usize = 256 * 1024;
/// Scenarios per run: the four below once on unix, twice on Windows (default
/// creation flags, then CREATE_NO_WINDOW).
const EXPECTED_SCENARIOS: usize = if cfg!(windows) { 8 } else { 4 };

/// `CREATE_NO_WINDOW`, the flag libuv is believed to put on a process spawned
/// with Node's `windowsHide: true` — the condition the supervisor creates.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type Scenario = fn(&Spawner);

const SCENARIOS: [(&str, Scenario); 4] = [
    (
        "stdin_bytes_reach_the_child_and_stdout_returns_byte_exact",
        stdin_bytes_reach_the_child_and_stdout_returns_byte_exact,
    ),
    (
        "a_later_write_after_an_idle_gap_still_reaches_the_child",
        a_later_write_after_an_idle_gap_still_reaches_the_child,
    ),
    (
        "a_large_payload_round_trips_without_truncation",
        a_large_payload_round_trips_without_truncation,
    ),
    (
        "closing_stdin_delivers_eof_and_the_exit_code_is_relayed",
        closing_stdin_delivers_eof_and_the_exit_code_is_relayed,
    ),
];

fn main() {
    if std::env::var(CHILD_ENV).as_deref() == Ok("1") {
        child_mode();
    }
    let mut executed = 0;
    for spawner in spawners() {
        for (name, scenario) in SCENARIOS {
            eprintln!("stdio_contract: {} / {name}", spawner.label);
            scenario(&spawner);
            executed += 1;
        }
    }
    assert_eq!(
        executed, EXPECTED_SCENARIOS,
        "stdio_contract ran {executed} scenarios, this platform owes {EXPECTED_SCENARIOS}"
    );
    println!("stdio_contract: {executed} scenarios passed");
}

// ---------------------------------------------------------------- the child

/// Plays Claude. Each stdin line `L` is echoed to stdout as `L` and to stderr
/// as `E:L`; `BIG <n>` writes `n` pattern bytes to stdout instead. On EOF it
/// writes `EOF\n` and exits with `EOF_EXIT`.
fn child_mode() -> ! {
    if !std_handles_present() {
        std::process::exit(NO_STD_HANDLE_EXIT);
    }
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    let mut err = std::io::stderr().lock();
    let mut line = String::new();
    loop {
        line.clear();
        if stdin.lock().read_line(&mut line).expect("child read_line") == 0 {
            out.write_all(b"EOF\n").expect("child stdout");
            out.flush().expect("child flush");
            std::process::exit(EOF_EXIT);
        }
        if let Some(n) = line.strip_prefix("BIG ") {
            let n: usize = n.trim().parse().expect("BIG length");
            out.write_all(&pattern(n)).expect("child stdout");
            err.write_all(b"E:BIG\n").expect("child stderr");
        } else {
            out.write_all(line.as_bytes()).expect("child stdout");
            err.write_all(format!("E:{line}").as_bytes())
                .expect("child stderr");
        }
        out.flush().expect("child flush");
        err.flush().expect("child flush");
    }
}

#[cfg(windows)]
fn std_handles_present() -> bool {
    use std::os::windows::io::AsRawHandle;
    let valid = |h: std::os::windows::io::RawHandle| !h.is_null() && h as isize != -1;
    valid(std::io::stdin().as_raw_handle())
        && valid(std::io::stdout().as_raw_handle())
        && valid(std::io::stderr().as_raw_handle())
}

#[cfg(unix)]
fn std_handles_present() -> bool {
    (0..3).all(|fd| unsafe { libc::fcntl(fd, libc::F_GETFD) } != -1)
}

fn pattern(n: usize) -> Vec<u8> {
    (0..n).map(|i| b'a' + (i % 26) as u8).collect()
}

// --------------------------------------------------------------- the parent

struct Spawner {
    label: &'static str,
    #[cfg(windows)]
    creation_flags: u32,
}

#[cfg(windows)]
fn spawners() -> Vec<Spawner> {
    vec![
        Spawner {
            label: "default flags",
            creation_flags: 0,
        },
        Spawner {
            label: "CREATE_NO_WINDOW",
            creation_flags: CREATE_NO_WINDOW,
        },
    ]
}

#[cfg(not(windows))]
fn spawners() -> Vec<Spawner> {
    vec![Spawner { label: "default" }]
}

impl Spawner {
    fn spawn(&self) -> Reaper {
        let me = std::env::current_exe().expect("current_exe");
        let mut cmd = Command::new(REAPER);
        cmd.arg(std::process::id().to_string())
            .arg(me)
            .env(CHILD_ENV, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(self.creation_flags);
        }
        let mut child = cmd.spawn().expect("spawn the reaper");
        let stdin = child.stdin.take();
        let out = pump(child.stdout.take().expect("reaper stdout"));
        let err = pump(child.stderr.take().expect("reaper stderr"));
        Reaper {
            child,
            stdin,
            out,
            out_buf: Vec::new(),
            out_closed: false,
            err,
            err_buf: Vec::new(),
        }
    }
}

/// Reads `source` on its own thread, so neither pipe can fill and stall the
/// other. An empty chunk means EOF.
fn pump(mut source: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = source.read(&mut buf).unwrap_or(0);
            if tx.send(buf[..n].to_vec()).is_err() || n == 0 {
                return;
            }
        }
    });
    rx
}

struct Reaper {
    child: Child,
    stdin: Option<ChildStdin>,
    out: Receiver<Vec<u8>>,
    out_buf: Vec<u8>,
    out_closed: bool,
    err: Receiver<Vec<u8>>,
    err_buf: Vec<u8>,
}

impl Reaper {
    fn write(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().expect("stdin still open");
        stdin.write_all(bytes).expect("write to the reaper's stdin");
        stdin.flush().expect("flush the reaper's stdin");
    }

    /// Exactly the next `n` bytes of the reaper's stdout. A stray byte the
    /// reaper wrote itself, or a swapped stream, shows up as a mismatch.
    fn read_stdout(&mut self, n: usize) -> Vec<u8> {
        let deadline = Instant::now() + WAIT;
        while self.out_buf.len() < n {
            assert!(
                !self.out_closed,
                "stdout closed after {} of {n} bytes: {:?}",
                self.out_buf.len(),
                String::from_utf8_lossy(&self.out_buf)
            );
            let left = deadline.saturating_duration_since(Instant::now());
            match self.out.recv_timeout(left) {
                Ok(chunk) if chunk.is_empty() => self.out_closed = true,
                Ok(chunk) => self.out_buf.extend_from_slice(&chunk),
                Err(_) => panic!(
                    "timed out with {} of {n} stdout bytes: {:?}",
                    self.out_buf.len(),
                    String::from_utf8_lossy(&self.out_buf)
                ),
            }
        }
        self.out_buf.drain(..n).collect()
    }

    /// Everything left on stdout until it closes.
    fn read_stdout_to_end(&mut self) -> Vec<u8> {
        let deadline = Instant::now() + WAIT;
        while !self.out_closed {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.out.recv_timeout(left) {
                Ok(chunk) if chunk.is_empty() => self.out_closed = true,
                Ok(chunk) => self.out_buf.extend_from_slice(&chunk),
                Err(_) => panic!("stdout never closed"),
            }
        }
        std::mem::take(&mut self.out_buf)
    }

    /// The child's next stderr line. Lines the reaper writes itself
    /// (`tandem-reaper: …`, e.g. Windows's nested-job notice when the test
    /// runner is itself in a job) are diagnostics, never protocol, and skipped.
    fn next_child_stderr_line(&mut self) -> String {
        let deadline = Instant::now() + WAIT;
        loop {
            while let Some(i) = self.err_buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.err_buf.drain(..=i).collect();
                let line = String::from_utf8(line).expect("utf-8 stderr");
                if !line.starts_with("tandem-reaper:") {
                    return line;
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            match self.err.recv_timeout(left) {
                Ok(chunk) if chunk.is_empty() => panic!("stderr closed before a child line"),
                Ok(chunk) => self.err_buf.extend_from_slice(&chunk),
                Err(_) => panic!(
                    "timed out waiting for a child stderr line: {:?}",
                    String::from_utf8_lossy(&self.err_buf)
                ),
            }
        }
    }

    fn echo(&mut self, line: &str) {
        self.write(line.as_bytes());
        assert_eq!(
            String::from_utf8(self.read_stdout(line.len())).unwrap(),
            line
        );
        assert_eq!(self.next_child_stderr_line(), format!("E:{line}"));
    }

    fn wait_exit_code(&mut self) -> i32 {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.child.try_wait().expect("try_wait") {
                return status.code().expect("the reaper exited with a code");
            }
            assert!(Instant::now() < deadline, "the reaper did not exit");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Reaper {
    fn drop(&mut self) {
        if thread::panicking() {
            let _ = self.child.kill();
        }
    }
}

// --------------------------------------------------------------- scenarios

fn stdin_bytes_reach_the_child_and_stdout_returns_byte_exact(spawner: &Spawner) {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"type\":\"user\",\"message\":\"h\u{e9}llo \u{2713}\"}\n");
}

/// The wake case: the supervisor writes a turn long after the bootstrap one.
fn a_later_write_after_an_idle_gap_still_reaches_the_child(spawner: &Spawner) {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"turn\":1}\n");
    thread::sleep(Duration::from_millis(1500));
    reaper.echo("{\"turn\":2}\n");
}

/// Larger than any pipe buffer, so a reaper that blocked or short-copied the
/// pipe would truncate or hang it.
fn a_large_payload_round_trips_without_truncation(spawner: &Spawner) {
    let mut reaper = spawner.spawn();
    reaper.write(format!("BIG {BIG_LEN}\n").as_bytes());
    assert!(
        reaper.read_stdout(BIG_LEN) == pattern(BIG_LEN),
        "the large payload was corrupted"
    );
    assert_eq!(reaper.next_child_stderr_line(), "E:BIG\n");
}

fn closing_stdin_delivers_eof_and_the_exit_code_is_relayed(spawner: &Spawner) {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"last\":true}\n");
    drop(reaper.stdin.take());
    assert_eq!(
        String::from_utf8(reaper.read_stdout_to_end()).unwrap(),
        "EOF\n"
    );
    assert_eq!(reaper.wait_exit_code(), EOF_EXIT);
}
