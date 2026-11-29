//! The reaper's stdio contract (#1869): Claude's stdin, stdout and stderr are
//! the reaper's own, byte-exact, and the reaper adds nothing to stdout.
//!
//! The supervisor talks stream-json to Claude THROUGH the reaper, so a wake
//! written after the bootstrap turn only lands if the reaper's stdin reaches
//! Claude. On Windows that happens without handle inheritance: the reaper
//! calls `CreateProcessW` with `bInheritHandles = FALSE` and no
//! `STARTF_USESTDHANDLES`, and the OS duplicates the reaper's three standard
//! handles into a console-subsystem child (see `reaper/src/windows.rs`). This
//! test is the check of that delivery that runs on windows-latest; on Linux
//! and macOS it exercises fork + execvp inheritance. It does not check that
//! no OTHER handle reaches the child; on Windows that rests on
//! `bInheritHandles = FALSE` by construction.
//!
//! It runs the reaper `cargo test` builds (`CARGO_BIN_EXE_tandem-reaper`, the
//! debug build of the same source) with THIS binary as the child. The release
//! profile that ships (`opt-level = "z"`, LTO, `panic = "abort"`) is not run. `harness = false`
//! (Cargo.toml) keeps libtest's own output off the child's stdout, so what the
//! child writes is exactly what it was asked to. Deliberately not cfg-gated:
//! every `reaper-build` leg compiles and runs it, and `main` refuses a run in
//! which fewer scenarios than its platform owes PROVED delivery: each scenario
//! returns the bytes it read back from the child through the reaper, and only
//! a non-zero count is counted, so a scenario that returned early without
//! talking to the child is a short run, not a pass
//! (`tests/scripts/reaper-test-wiring.test.ts` pins the count).
//!
//! `harness = false` also means libtest's arguments are not parsed for us, so
//! `main` handles the two that matter: `--list` exits 0 without running, and a
//! name filter (`cargo test <filter>`, passed to every test binary) that
//! matches no scenario exits 0 without running. A filter that matches runs the
//! whole suite, so the count guard still holds.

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

/// A scenario returns how many bytes it read back from the child through the
/// reaper's stdout: its proof that it exchanged bytes with the child.
type Scenario = fn(&Spawner) -> usize;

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
    if !selected(std::env::args().skip(1)) {
        return;
    }
    let mut proven = 0;
    for spawner in spawners() {
        for (name, scenario) in SCENARIOS {
            eprintln!("stdio_contract: {} / {name}", spawner.label);
            if scenario(&spawner) > 0 {
                proven += 1;
            }
        }
    }
    assert_eq!(
        proven, EXPECTED_SCENARIOS,
        "stdio_contract proved {proven} scenarios, this platform owes {EXPECTED_SCENARIOS}"
    );
    println!("stdio_contract: {proven} scenarios passed");
}

/// Whether libtest-style arguments ask for this suite to run. No arguments
/// (CI's plain `cargo test`) runs it. `--list` prints the scenario names and
/// declines. A name filter declines unless it is a substring of a scenario
/// name or of this target's name. Flags are skipped, with the value of the
/// libtest flags that take one as a separate argument.
fn selected(args: impl Iterator<Item = String>) -> bool {
    const VALUED: [&str; 6] = [
        "--test-threads",
        "--logfile",
        "--color",
        "--format",
        "--skip",
        "-Z",
    ];
    let mut filters = Vec::new();
    let mut args = args;
    while let Some(arg) = args.next() {
        if arg == "--list" {
            for (name, _) in SCENARIOS {
                println!("{name}: test");
            }
            return false;
        }
        if VALUED.contains(&arg.as_str()) {
            args.next();
        } else if !arg.starts_with('-') {
            filters.push(arg);
        }
    }
    filters.is_empty()
        || filters.iter().any(|f| {
            "stdio_contract".contains(f.as_str())
                || SCENARIOS.iter().any(|(name, _)| name.contains(f.as_str()))
        })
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

/// One read from a pumped pipe: bytes, an empty chunk for EOF, or the error
/// that ended the read (never mistaken for EOF).
type Chunk = Result<Vec<u8>, String>;

/// Reads `source` on its own thread, so neither pipe can fill and stall the
/// other. An empty chunk means EOF; a read error is sent as `Err` and the
/// reader fails the test on it.
fn pump(mut source: impl Read + Send + 'static) -> Receiver<Chunk> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let chunk = match source.read(&mut buf) {
                Ok(n) => Ok(buf[..n].to_vec()),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => Err(e.to_string()),
            };
            let last = !matches!(&chunk, Ok(c) if !c.is_empty());
            if tx.send(chunk).is_err() || last {
                return;
            }
        }
    });
    rx
}

struct Reaper {
    child: Child,
    stdin: Option<ChildStdin>,
    out: Receiver<Chunk>,
    out_buf: Vec<u8>,
    out_closed: bool,
    err: Receiver<Chunk>,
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
                Ok(Ok(chunk)) if chunk.is_empty() => self.out_closed = true,
                Ok(Ok(chunk)) => self.out_buf.extend_from_slice(&chunk),
                Ok(Err(e)) => panic!("reading the reaper's stdout failed: {e}"),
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
                Ok(Ok(chunk)) if chunk.is_empty() => self.out_closed = true,
                Ok(Ok(chunk)) => self.out_buf.extend_from_slice(&chunk),
                Ok(Err(e)) => panic!("reading the reaper's stdout failed: {e}"),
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
                Ok(Ok(chunk)) if chunk.is_empty() => panic!("stderr closed before a child line"),
                Ok(Ok(chunk)) => self.err_buf.extend_from_slice(&chunk),
                Ok(Err(e)) => panic!("reading the reaper's stderr failed: {e}"),
                Err(_) => panic!(
                    "timed out waiting for a child stderr line: {:?}",
                    String::from_utf8_lossy(&self.err_buf)
                ),
            }
        }
    }

    /// Round-trips one line; returns the stdout bytes read back.
    fn echo(&mut self, line: &str) -> usize {
        self.write(line.as_bytes());
        let back = self.read_stdout(line.len());
        assert_eq!(String::from_utf8(back.clone()).unwrap(), line);
        assert_eq!(self.next_child_stderr_line(), format!("E:{line}"));
        back.len()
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

fn stdin_bytes_reach_the_child_and_stdout_returns_byte_exact(spawner: &Spawner) -> usize {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"type\":\"user\",\"message\":\"h\u{e9}llo \u{2713}\"}\n")
}

/// The wake case: the supervisor writes a turn long after the bootstrap one.
fn a_later_write_after_an_idle_gap_still_reaches_the_child(spawner: &Spawner) -> usize {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"turn\":1}\n");
    thread::sleep(Duration::from_millis(1500));
    // Only the post-gap bytes count: they are what this scenario proves.
    reaper.echo("{\"turn\":2}\n")
}

/// Larger than any pipe buffer, so a reaper that blocked or short-copied the
/// pipe would truncate or hang it.
fn a_large_payload_round_trips_without_truncation(spawner: &Spawner) -> usize {
    let mut reaper = spawner.spawn();
    reaper.write(format!("BIG {BIG_LEN}\n").as_bytes());
    let back = reaper.read_stdout(BIG_LEN);
    assert!(back == pattern(BIG_LEN), "the large payload was corrupted");
    assert_eq!(reaper.next_child_stderr_line(), "E:BIG\n");
    back.len()
}

fn closing_stdin_delivers_eof_and_the_exit_code_is_relayed(spawner: &Spawner) -> usize {
    let mut reaper = spawner.spawn();
    reaper.echo("{\"last\":true}\n");
    drop(reaper.stdin.take());
    let tail = reaper.read_stdout_to_end();
    assert_eq!(String::from_utf8(tail.clone()).unwrap(), "EOF\n");
    assert_eq!(reaper.wait_exit_code(), EOF_EXIT);
    // The child's EOF marker is the proof that the close reached it.
    tail.len()
}
