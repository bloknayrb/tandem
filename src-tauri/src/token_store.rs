use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use keyring::Entry;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, Once};
use std::time::Duration;

const SERVICE: &str = "tandem";
const ENTRY_NAME: &str = "auth-token";
const TOKEN_FILE_NAME: &str = "auth-token";

/// Every keyring fallback line starts with this, and the release smoke
/// checklist greps it; `fallback_lines_match_the_smoke_checklist`
/// pins both halves.
const KEYRING_LOG_PREFIX: &str = "[tandem] keyring";

/// Every other token warning starts with this: a token was minted, or the file
/// could not be read or written. Separate from [`KEYRING_LOG_PREFIX`] because a
/// normal first launch mints, and the smoke row fails on a keyring line.
const TOKEN_LOG_PREFIX: &str = "[tandem] auth-token";

/// Empty file beside the token file, written once the keychain has held our
/// token on this machine. Linux only: see [`Policy::keychain_expected`].
const KEYCHAIN_MARKER_NAME: &str = "auth-token.in-keychain";

/// The token used while the real one can't be read, beside the token file.
/// Only this module reads it: never the npm install, and never a config.
const STAND_IN_FILE_NAME: &str = "auth-token.stand-in";

/// Resolve the env-paths-equivalent data directory for the token file.
/// Mirrors the Node.js `envPaths("tandem", { suffix: "" }).data` path:
///   Windows: %LOCALAPPDATA%\tandem\Data
///   macOS:   ~/Library/Application Support/tandem
///   Linux:   ~/.local/share/tandem
fn data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        dirs::data_local_dir().map(|d| d.join("tandem").join("Data"))
    }
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir().map(|d| d.join("tandem"))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        dirs::data_local_dir().map(|d| d.join("tandem"))
    }
}

fn token_file_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join(TOKEN_FILE_NAME))
}

/// What the token file holds. Only `Missing` and `Empty` may ever be written:
/// treating `Unreadable` as missing is how a sharing violation or a permission
/// error used to replace the npm install's token (#2570).
#[derive(Debug, PartialEq)]
enum FileState {
    Token(String),
    Empty,
    Missing,
    Unreadable(String),
}

/// Trim as JS `String.prototype.trim` does for the Node reader of the same
/// file, which strips a leading BOM; Rust's `str::trim` keeps it.
fn trim_like_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// A usable token is non-empty printable ASCII. Anything else (NULs left by a
/// crash mid-write, say) would fail the sidecar spawn as an environment value.
fn is_token(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_graphic())
}

fn read_token_file(path: &Path) -> FileState {
    match std::fs::read_to_string(path) {
        Ok(content) => {
            let trimmed = trim_like_js(&content);
            if trimmed.is_empty() {
                FileState::Empty
            } else if is_token(trimmed) {
                FileState::Token(trimmed.to_string())
            } else {
                FileState::Unreadable("the content is not a token".to_string())
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileState::Missing,
        Err(e) => FileState::Unreadable(e.to_string()),
    }
}

/// Like [`read_token_file`], but gives another process a moment to finish: the
/// npm install creates the file and then fills it, and on Windows a scanner or
/// a rotation can hold it for an instant.
fn read_token_file_settled(path: &Path) -> FileState {
    for _ in 0..5 {
        match read_token_file(path) {
            FileState::Empty | FileState::Unreadable(_) => {
                std::thread::sleep(Duration::from_millis(50))
            }
            other => return other,
        }
    }
    read_token_file(path)
}

/// Save a freshly minted token to the file, and return the token the file then
/// holds, which is another process's when that one got there first.
///
/// The bytes go to a 0600 temp file in the same directory, which is then moved
/// into place, so no reader sees a partial token and no existing token is ever
/// overwritten: a missing file is published only if still missing, and only a
/// file that stayed empty is replaced.
fn save_to_file(path: &Path, token: &str) -> Result<String, String> {
    let dir = path.parent().ok_or("the token path has no directory")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("mkdir failed: {e}"))?;
    // `tempfile` creates it 0600 on POSIX; on Windows, directory ACL
    // inheritance applies, as it does to the npm install's file.
    let mut tmp = tempfile::Builder::new()
        .prefix(".auth-token-tmp-")
        .tempfile_in(dir)
        .map_err(|e| format!("create failed: {e}"))?;
    tmp.write_all(token.as_bytes())
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|e| format!("write failed: {e}"))?;
    let failed = match tmp.persist_noclobber(path) {
        Ok(_) => return Ok(token.to_string()),
        Err(e) => e,
    };
    match read_token_file_settled(path) {
        FileState::Token(theirs) => Ok(theirs),
        FileState::Missing if failed.error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("the token path exists but leads nowhere".to_string())
        }
        // `Missing`: some filesystems can't publish without overwriting.
        FileState::Empty | FileState::Missing => failed
            .file
            .persist(path)
            .map(|_| token.to_string())
            .map_err(|e| format!("publish failed: {}", e.error)),
        FileState::Unreadable(e) => Err(format!("another file is there and can't be read: {e}")),
    }
}

fn generate_token() -> String {
    // 32 bytes of OS randomness encoded as base64url without padding = 43 chars.
    // rand 0.9+: `thread_rng` is `rng`, and the `Rng` trait carries `fill_bytes`.
    use rand::Rng;
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// What a keychain read found.
#[derive(Debug, Clone, PartialEq)]
enum KeychainRead {
    Token(String),
    /// The keychain works and holds no token.
    Absent,
    /// An entry is there and can't be used, and a retry won't change that.
    Unusable(String),
    /// The keychain answered and the read failed: locked, a denied prompt, or
    /// on Linux a Secret Service with no collection to keep anything in.
    Unavailable(String),
    /// The platform's keychain could not be started at all.
    NotStarted(String),
}

/// The keychain, injectable so the order below can be tested.
trait Keychain {
    fn read(&self) -> KeychainRead;
    fn write(&self, token: &str) -> Result<(), String>;
}

struct OsKeychain;

impl Keychain for OsKeychain {
    fn read(&self) -> KeychainRead {
        // `Entry::new` fails when the platform credential store could not be
        // initialised at all (keyring 4's one-time `set_credential_store()`),
        // and then keeps failing for the life of the process.
        let entry = match Entry::new(SERVICE, ENTRY_NAME) {
            Ok(entry) => entry,
            Err(e) => {
                let status = match Entry::store_status() {
                    Ok(()) => "credential store reports available".to_string(),
                    Err(s) => s.to_string(),
                };
                return KeychainRead::NotStarted(format!("{e}; credential store: {status}"));
            }
        };
        match entry.get_password() {
            Ok(raw) => match trim_like_js(&raw) {
                "" => KeychainRead::Absent,
                t if is_token(t) => KeychainRead::Token(t.to_string()),
                _ => KeychainRead::Unusable("the stored value is not a token".to_string()),
            },
            Err(keyring::Error::NoEntry) => KeychainRead::Absent,
            Err(
                e @ (keyring::Error::BadEncoding(_)
                | keyring::Error::BadDataFormat(..)
                | keyring::Error::Ambiguous(_)),
            ) => KeychainRead::Unusable(e.to_string()),
            // The enum is non-exhaustive; macOS reports a cancelled or denied
            // prompt as `PlatformFailure`, so the rest count as passing.
            Err(e) => KeychainRead::Unavailable(e.to_string()),
        }
    }

    fn write(&self, token: &str) -> Result<(), String> {
        Entry::new(SERVICE, ENTRY_NAME)
            .and_then(|entry| entry.set_password(token))
            .map_err(|e| e.to_string())
    }
}

/// An auth token and whether it will still be this machine's token next launch.
#[derive(Debug, Clone, PartialEq)]
struct AuthToken {
    value: String,
    /// `false` for a token that stands in while the real one can't be read.
    /// Never write one of those into another program's configuration.
    durable: bool,
}

/// Where the token lives and what may be concluded from a failed read.
struct Policy<'a> {
    keychain: &'a dyn Keychain,
    file: Option<PathBuf>,
    /// Whether every working machine on this platform has a keychain, so one
    /// that fails must be a passing failure. True on Windows and macOS. A Linux
    /// desktop may have no Secret Service, or one that never works, where the
    /// file is the permanent store; there the marker file says the keychain has
    /// worked before, which makes a failing one a passing failure too.
    keychain_expected: bool,
}

/// The token to stand in with while the real one can't be read: the sidecar's,
/// once there is one, so that a retry agrees with the running server.
type StandIn = Option<String>;

impl Policy<'_> {
    fn marker(&self) -> Option<PathBuf> {
        Some(self.file.as_ref()?.with_file_name(KEYCHAIN_MARKER_NAME))
    }

    fn keychain_worked_before(&self) -> bool {
        self.marker().is_some_and(|m| m.exists())
    }

    fn keychain_holds_our_token(&self) {
        if self.keychain_expected {
            return;
        }
        if let Some(marker) = self.marker().filter(|m| !m.exists()) {
            if let Some(dir) = marker.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(e) = std::fs::write(&marker, "") {
                log::warn!("{TOKEN_LOG_PREFIX} could not note that the keychain is in use: {e}");
            }
        }
    }

    /// Find the token, minting one only where nothing was there to find.
    ///
    /// Priority:
    ///   1. Keychain (Windows Credential Manager / macOS Keychain / Secret Service)
    ///   2. Env-paths file: the npm install's token, adopted as-is, or this
    ///      app's own fallback file from a run with no usable keychain
    ///   3. Mint, and save to the keychain, or to the file if that fails.
    ///
    /// **A store that could not be read is never written (#2570).** The token
    /// it holds may be the one configs already carry, so this run uses a
    /// stand-in instead and the next one tries the real store again. The
    /// stand-in has a file of its own, so it stays the same.
    ///
    /// An adopted file token is deliberately never copied into the keychain, so
    /// the machine keeps one token, the one `tandem rotate-token` rewrites (why:
    /// docs/security.md, "Auth tokens").
    fn resolve(&self, stand_in: &mut StandIn) -> AuthToken {
        let read = self.keychain.read();
        let mut keychain_writable = false;
        match &read {
            KeychainRead::Token(token) => {
                self.keychain_holds_our_token();
                return AuthToken { value: token.clone(), durable: true };
            }
            // A locked Secret Service can answer "no entry" for one it has, and
            // a write would then unlock it and replace that one.
            KeychainRead::Absent if self.keychain_worked_before() => {
                return self.without_the_keychain(stand_in);
            }
            KeychainRead::Absent => keychain_writable = true,
            KeychainRead::Unusable(e) => {
                static WARNED: Once = Once::new();
                WARNED.call_once(|| {
                    log::warn!("{KEYRING_LOG_PREFIX} entry can't be used ({e}): using the token file");
                });
            }
            KeychainRead::Unavailable(e) | KeychainRead::NotStarted(e) => {
                // Once per process: a store that failed to initialise fails on
                // every call, and one line per launch is what the smoke row needs.
                static WARNED: Once = Once::new();
                WARNED.call_once(|| {
                    log::warn!("{KEYRING_LOG_PREFIX} unavailable ({e}): falling back to the token file");
                });
                if self.keychain_expected || self.keychain_worked_before() {
                    return self.without_the_keychain(stand_in);
                }
            }
        }

        match self.file.as_deref().map(read_token_file_settled) {
            Some(FileState::Token(token)) => return AuthToken { value: token, durable: true },
            Some(FileState::Unreadable(e)) => {
                return self.use_stand_in(stand_in, &format!("the token file can't be read: {e}"));
            }
            Some(FileState::Empty | FileState::Missing) | None => {}
        }

        // Nothing is stored, so a running sidecar's token can be saved again
        // rather than replaced. Always said, because a token configs already
        // carry may just have been deleted from under us.
        let token = match stand_in {
            Some(running) => {
                log::warn!("{TOKEN_LOG_PREFIX} none found, so the running one is saved again");
                running.clone()
            }
            None => {
                log::warn!("{TOKEN_LOG_PREFIX} none found, so a new one was created");
                generate_token()
            }
        };
        if keychain_writable {
            match self.keychain.write(&token) {
                Ok(()) => {
                    self.keychain_holds_our_token();
                    return AuthToken { value: token, durable: true };
                }
                Err(e) => {
                    log::warn!("{KEYRING_LOG_PREFIX} write failed (writing the token file instead): {e}");
                }
            }
        }
        let Some(path) = self.file.as_deref() else {
            return self.use_stand_in(stand_in, "the data folder can't be found");
        };
        match save_to_file(path, &token) {
            Ok(value) => AuthToken { value, durable: true },
            Err(e) => self.use_stand_in(stand_in, &format!("the token file can't be written: {e}")),
        }
    }

    /// The keychain probably holds the token and can't be read just now. The
    /// file may be used, but nothing is saved.
    fn without_the_keychain(&self, stand_in: &mut StandIn) -> AuthToken {
        if stand_in.is_none() {
            if let Some(FileState::Token(value)) = self.file.as_deref().map(read_token_file_settled) {
                return AuthToken { value, durable: false };
            }
        }
        self.use_stand_in(stand_in, "the keychain can't be read")
    }

    /// Saved in a file of its own and used again, so that a store that never
    /// works again does not mean a new token at every launch.
    fn use_stand_in(&self, stand_in: &mut StandIn, why: &str) -> AuthToken {
        // Once for each reason: this runs again on every retry.
        static WARNED: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let mut warned = WARNED.lock().unwrap_or_else(|p| p.into_inner());
        if !warned.iter().any(|w| w == why) {
            warned.push(why.to_string());
            log::warn!("{TOKEN_LOG_PREFIX} {why}; using a stand-in, and trying again next time");
        }
        drop(warned);
        let value = stand_in.get_or_insert_with(|| {
            let token = generate_token();
            let Some(path) = &self.file else { return token };
            let path = path.with_file_name(STAND_IN_FILE_NAME);
            match read_token_file(&path) {
                FileState::Token(kept) => kept,
                _ => save_to_file(&path, &token).unwrap_or(token),
            }
        });
        AuthToken { value: value.clone(), durable: false }
    }
}

/// Serializes the whole read, mint and save, so two callers on a first launch
/// can't each mint a token. Holds the stand-in.
static STATE: Mutex<StandIn> = Mutex::new(None);

fn os_resolve(stand_in: &mut StandIn) -> AuthToken {
    Policy {
        keychain: &OsKeychain,
        file: token_file_path(),
        keychain_expected: cfg!(any(target_os = "windows", target_os = "macos")),
    }
    .resolve(stand_in)
}

/// The token to start the sidecar with. Always has one: Node would stop on the
/// same storage error, so a sidecar started without a token never comes up.
///
/// Can block on a keychain prompt, so never call it on an async worker.
pub fn token_for_sidecar() -> String {
    let mut stand_in = STATE.lock().unwrap_or_else(|p| p.into_inner());
    let token = os_resolve(&mut stand_in).value;
    *stand_in = Some(token.clone());
    token
}

/// The token for a request to the local server: the running sidecar's, or the
/// stored one when this process started none (a dev server).
pub fn token_for_local_request() -> String {
    let mut stand_in = STATE.lock().unwrap_or_else(|p| p.into_inner());
    match &*stand_in {
        Some(token) => token.clone(),
        None => os_resolve(&mut stand_in).value,
    }
}

/// The token to write into another program's configuration. Fails, for the
/// caller to retry, while only a stand-in is available. If the real token has
/// come back since the sidecar started on a stand-in, this is the real one,
/// which the server accepts from its next start.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn durable_token() -> Result<String, String> {
    let mut stand_in = STATE.lock().unwrap_or_else(|p| p.into_inner());
    let token = os_resolve(&mut stand_in);
    if token.durable {
        Ok(token.value)
    } else {
        Err("Tandem's auth token can't be read from its store right now. Try again later.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A secret written by one `Entry` must be readable by a *second* `Entry`
    /// constructed from the same service+account pair. A single-`Entry`
    /// set-then-get passes against any per-instance in-memory backend, which
    /// is exactly the failure #1761 was originally filed against.
    #[test]
    fn keyring_round_trips_across_entry_instances() {
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        assert!(
            Entry::store_status().is_ok(),
            "the platform credential store must initialise on windows/macos: {:?}",
            Entry::store_status()
        );

        // Capability gate, not a quarantine: ubuntu CI runners have no Secret
        // Service. The windows/macos legs are covered by the assertion above.
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        if Entry::store_status().is_err() {
            eprintln!(
                "[tandem] skipping keyring round-trip: no credential store on this target ({:?})",
                Entry::store_status()
            );
            return;
        }

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let service = "tandem-roundtrip-test";
        let account = format!("{}-{}", std::process::id(), nanos);
        let secret = "round-trip-value";

        let writer = Entry::new(service, &account)
            .expect("Entry::new must succeed once the credential store is available");

        if let Err(e) = writer.set_password(secret) {
            let message = e.to_string();
            // `NoStorageAccess` only — a locked or headless login keychain is a
            // runner fact `store_status()` cannot detect. `PlatformFailure` is
            // the variant a genuinely broken store also takes, so it must fail.
            if message.contains("Couldn't access platform storage:") {
                eprintln!(
                    "[tandem] skipping keyring round-trip: platform storage is not accessible ({message})"
                );
                return;
            }
            panic!("set_password failed: {message}");
        }
        drop(writer);

        let reader = Entry::new(service, &account)
            .expect("a second Entry::new for the same pair must succeed");
        let read_back = reader.get_password();
        // Cleanup runs before the assertion so a red run leaves nothing behind
        // in the operator's Credential Manager / login keychain.
        let _ = reader.delete_credential();

        assert_eq!(
            read_back.expect("the second Entry must read the secret the first one wrote"),
            secret
        );
    }

    /// The smoke row greps `tandem.log` for both prefixes: a keyring line, or a
    /// token line other than "a new one was created", means a store failed on
    /// this launch. That works only while every fallback line carries a prefix
    /// at `warn!` (an `info!` or `eprintln!` never reaches the release log) and
    /// the checklist names the same literals.
    #[test]
    fn fallback_lines_match_the_smoke_checklist() {
        let src = include_str!("token_store.rs");
        // Production code only, with comment lines dropped.
        let prod: String = src
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .lines()
            .filter(|l| !l.trim_start().starts_with('/'))
            .collect::<Vec<_>>()
            .join("\n");
        let checklist = include_str!("../../docs/release-smoke-checklist.md");

        for literal in [KEYRING_LOG_PREFIX, TOKEN_LOG_PREFIX] {
            assert!(
                checklist.contains(&format!("`{literal}`")),
                "release-smoke-checklist.md must grep for `{literal}`"
            );
        }
        for other in ["eprintln!", "log::info!", "log::debug!", "log::error!"] {
            assert!(!prod.contains(other), "token fallbacks must log with log::warn!, not {other}");
        }
        let warn_args: Vec<&str> = prod.split("log::warn!(").skip(1).collect();
        let keyring = "\"{KEYRING_LOG_PREFIX}";
        assert_eq!(
            warn_args.iter().filter(|a| a.trim_start().starts_with(keyring)).count(),
            3,
            "three keyring fallbacks: unusable, unavailable, write failed"
        );
        for args in &warn_args {
            let args = args.trim_start();
            assert!(
                args.starts_with(keyring) || args.starts_with("\"{TOKEN_LOG_PREFIX}"),
                "every warn! must start with a prefix: {}",
                args.lines().next().unwrap_or("")
            );
        }
        // `{e:?}` prints a keyring error's payload, and `BadEncoding` carries
        // the stored secret's bytes; these lines reach a file that persists.
        assert!(!prod.contains(":?}"), "print errors with Display, not Debug");
    }

    const KEPT: &str = "npm-install-token";

    struct FakeKeychain {
        read: Mutex<KeychainRead>,
        writes: Mutex<Vec<String>>,
        accepts_writes: bool,
    }

    impl FakeKeychain {
        fn new(read: KeychainRead) -> Self {
            Self { read: Mutex::new(read), writes: Mutex::new(vec![]), accepts_writes: true }
        }
        fn writes(&self) -> usize {
            self.writes.lock().unwrap().len()
        }
    }

    impl Keychain for FakeKeychain {
        fn read(&self) -> KeychainRead {
            self.read.lock().unwrap().clone()
        }
        fn write(&self, token: &str) -> Result<(), String> {
            self.writes.lock().unwrap().push(token.to_string());
            if !self.accepts_writes {
                return Err("refused".to_string());
            }
            *self.read.lock().unwrap() = KeychainRead::Token(token.to_string());
            Ok(())
        }
    }

    fn locked() -> KeychainRead {
        KeychainRead::Unavailable("locked".to_string())
    }

    fn not_started() -> KeychainRead {
        KeychainRead::NotStarted("no secret service".to_string())
    }

    struct Home(tempfile::TempDir);

    impl Home {
        fn new() -> Self {
            Self(tempfile::tempdir().unwrap())
        }
        fn with_file(bytes: &[u8]) -> Self {
            let home = Self::new();
            std::fs::create_dir_all(home.file().parent().unwrap()).unwrap();
            std::fs::write(home.file(), bytes).unwrap();
            home
        }
        fn file(&self) -> PathBuf {
            self.0.path().join("tandem").join(TOKEN_FILE_NAME)
        }
        fn policy<'a>(&self, keychain: &'a FakeKeychain, keychain_expected: bool) -> Policy<'a> {
            Policy { keychain, file: Some(self.file()), keychain_expected }
        }
    }

    #[test]
    fn an_adopted_file_token_is_never_copied_into_the_keychain() {
        // The BOM and the newline must go, as they do for the Node reader.
        let home = Home::with_file(format!("\u{feff}{KEPT}\r\n").as_bytes());
        let keychain = FakeKeychain::new(KeychainRead::Absent);
        let token = home.policy(&keychain, true).resolve(&mut None);
        assert_eq!(token, AuthToken { value: KEPT.to_string(), durable: true });
        assert_eq!(keychain.writes(), 0);
    }

    #[test]
    fn a_minted_token_goes_to_the_keychain_and_only_there() {
        let home = Home::new();
        let keychain = FakeKeychain::new(KeychainRead::Absent);
        let first = home.policy(&keychain, true).resolve(&mut None);
        assert!(first.durable);
        assert!(!home.file().exists());
        assert_eq!(home.policy(&keychain, true).resolve(&mut None), first);
        assert_eq!(keychain.writes(), 1);
    }

    #[test]
    fn a_failed_keychain_write_falls_back_to_a_private_file() {
        let home = Home::new();
        let mut keychain = FakeKeychain::new(KeychainRead::Absent);
        keychain.accepts_writes = false;
        let token = home.policy(&keychain, true).resolve(&mut None);
        assert!(token.durable);
        assert_eq!(std::fs::read_to_string(home.file()).unwrap(), token.value);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(home.file()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// Ways 1 and 5 of #2570: whatever the keychain says, a file that can't be
    /// read is not a missing one.
    #[test]
    fn an_unreadable_file_is_never_replaced_or_minted_around() {
        for bytes in [&b"\xff\xfe not utf-8"[..], &b"\0\0\0\0"[..], &b"two words"[..]] {
            for read in [
                KeychainRead::Absent,
                KeychainRead::Unusable("bad".to_string()),
                not_started(),
            ] {
                let home = Home::with_file(bytes);
                let keychain = FakeKeychain::new(read);
                let mut stand_in = None;
                let token = home.policy(&keychain, false).resolve(&mut stand_in);
                assert!(!token.durable && is_token(&token.value));
                assert_eq!(home.policy(&keychain, false).resolve(&mut stand_in), token);
                assert_eq!(keychain.writes(), 0);
                assert_eq!(std::fs::read(home.file()).unwrap(), bytes);

                // The real token wins as soon as it can be read again.
                std::fs::write(home.file(), KEPT).unwrap();
                let healed = home.policy(&keychain, false).resolve(&mut stand_in);
                assert_eq!(healed, AuthToken { value: KEPT.to_string(), durable: true });
            }
        }
    }

    /// Way 2: the keychain may hold the token configs carry.
    #[test]
    fn an_unavailable_keychain_saves_nothing_where_it_should_work() {
        for read in [locked(), not_started()] {
            let home = Home::new();
            let keychain = FakeKeychain::new(read);
            let token = home.policy(&keychain, true).resolve(&mut None);
            assert!(!token.durable);
            assert_eq!(keychain.writes(), 0);
            assert!(!home.file().exists());

            // An npm install's file is used, but not as something to spread.
            let home = Home::with_file(KEPT.as_bytes());
            let token = home.policy(&keychain, true).resolve(&mut None);
            assert_eq!(token, AuthToken { value: KEPT.to_string(), durable: false });
            // The running sidecar's token comes first.
            let token = home.policy(&keychain, true).resolve(&mut Some("sidecar".to_string()));
            assert_eq!(token.value, "sidecar");
        }
    }

    #[test]
    fn a_token_deleted_while_running_is_saved_again_not_replaced() {
        let home = Home::new();
        let keychain = FakeKeychain::new(KeychainRead::Absent);
        let token = home.policy(&keychain, true).resolve(&mut Some("sidecar".to_string()));
        assert_eq!(token, AuthToken { value: "sidecar".to_string(), durable: true });
        assert_eq!(*keychain.writes.lock().unwrap(), ["sidecar"]);
    }

    /// Linux: no Secret Service, or one that never works, means the file is the
    /// store, unless the keychain has held the token here before (it is locked,
    /// or autostart ran ahead of it).
    #[test]
    fn a_linux_desktop_without_a_keychain_keeps_one_token_in_the_file() {
        for failing in [locked(), not_started()] {
            let home = Home::new();
            let keychain = FakeKeychain::new(failing.clone());
            let first = home.policy(&keychain, false).resolve(&mut None);
            assert!(first.durable);
            assert_eq!(home.policy(&keychain, false).resolve(&mut None), first);

            let home = Home::new();
            let keychain = FakeKeychain::new(KeychainRead::Token(KEPT.to_string()));
            assert_eq!(home.policy(&keychain, false).resolve(&mut None).value, KEPT);
            *keychain.read.lock().unwrap() = failing;
            assert!(!home.policy(&keychain, false).resolve(&mut None).durable);
            assert!(!home.file().exists());
            assert_eq!(keychain.writes(), 0);
        }
    }

    #[test]
    fn a_working_keychain_is_enough_without_a_data_folder() {
        let keychain = FakeKeychain::new(KeychainRead::Absent);
        let policy = Policy { keychain: &keychain, file: None, keychain_expected: true };
        let first = policy.resolve(&mut None);
        assert!(first.durable);
        assert_eq!(policy.resolve(&mut None), first);

        let keychain = FakeKeychain::new(KeychainRead::Unusable("bad".to_string()));
        let policy = Policy { keychain: &keychain, file: None, keychain_expected: true };
        assert!(!policy.resolve(&mut None).durable);
    }

    #[test]
    fn an_unusable_keychain_entry_is_left_alone_and_the_file_used() {
        let home = Home::new();
        let keychain = FakeKeychain::new(KeychainRead::Unusable("bad".to_string()));
        let first = home.policy(&keychain, true).resolve(&mut None);
        assert!(first.durable);
        assert_eq!(home.policy(&keychain, true).resolve(&mut None), first);
        assert_eq!(keychain.writes(), 0);
    }

    /// A store that never works again must not mean a new token every launch.
    #[test]
    fn the_stand_in_is_the_same_one_at_every_launch() {
        for (read, expected, marked, file) in [
            (locked(), true, false, None),
            (not_started(), true, false, None),
            (not_started(), false, true, None),
            (KeychainRead::Absent, true, false, Some(&b"\xff\xfe"[..])),
        ] {
            let home = file.map_or_else(Home::new, Home::with_file);
            let keychain = FakeKeychain::new(read);
            let policy = home.policy(&keychain, expected);
            if marked {
                policy.keychain_holds_our_token();
            }
            let first = policy.resolve(&mut None);
            assert!(!first.durable);
            assert_eq!(policy.resolve(&mut None), first);
            assert_eq!(keychain.writes(), 0);
            assert_eq!(std::fs::read(home.file()).ok().as_deref(), file);
        }
    }

    /// Linux: a locked Secret Service can say it has no entry, and writing one
    /// would unlock it and replace the token it has.
    #[test]
    fn a_keychain_that_held_the_token_before_is_not_written_when_it_says_it_has_none() {
        let home = Home::new();
        let keychain = FakeKeychain::new(KeychainRead::Absent);
        let policy = home.policy(&keychain, false);
        policy.keychain_holds_our_token();
        let first = policy.resolve(&mut None);
        assert!(!first.durable);
        assert_eq!(policy.resolve(&mut None), first);
        assert_eq!(keychain.writes(), 0);
        assert!(!home.file().exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_saved_stand_in_is_used_in_a_folder_that_became_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new();
        let keychain = FakeKeychain::new(locked());
        let first = home.policy(&keychain, true).resolve(&mut None);
        let dir = home.file().parent().unwrap().to_path_buf();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let again = home.policy(&keychain, true).resolve(&mut None);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(again, first);
    }

    #[test]
    fn a_folder_that_cannot_be_written_still_gives_a_token() {
        let home = Home::new();
        // The data folder's name is taken by a file.
        std::fs::write(home.file().parent().unwrap(), "").unwrap();
        let mut keychain = FakeKeychain::new(KeychainRead::Absent);
        keychain.accepts_writes = false;
        let token = home.policy(&keychain, true).resolve(&mut None);
        assert!(!token.durable && is_token(&token.value));
    }

    #[test]
    fn saving_never_overwrites_another_process_s_token() {
        let home = Home::with_file(KEPT.as_bytes());
        assert_eq!(save_to_file(&home.file(), "mine").as_deref(), Ok(KEPT));
        assert_eq!(std::fs::read_to_string(home.file()).unwrap(), KEPT);

        // Created and not yet filled: wait for it.
        let home = Home::with_file(b"");
        let path = home.file();
        let writer = std::thread::spawn({
            let path = path.clone();
            move || {
                std::thread::sleep(Duration::from_millis(60));
                std::fs::write(path, KEPT).unwrap();
            }
        });
        assert_eq!(save_to_file(&path, "mine").as_deref(), Ok(KEPT));
        writer.join().unwrap();

        // Left empty for good: replace it.
        let home = Home::with_file(b"");
        assert_eq!(save_to_file(&home.file(), "mine").as_deref(), Ok("mine"));
        assert_eq!(std::fs::read_to_string(home.file()).unwrap(), "mine");
        let left = std::fs::read_dir(home.file().parent().unwrap()).unwrap().count();
        assert_eq!(left, 1, "no temp file left behind");
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_link_at_the_token_path_is_an_error_not_a_loop() {
        let home = Home::new();
        std::fs::create_dir_all(home.file().parent().unwrap()).unwrap();
        std::os::unix::fs::symlink("nowhere", home.file()).unwrap();
        assert!(save_to_file(&home.file(), "mine").is_err());
    }

    /// Way 3. The `OsKeychain` callers all go through `STATE`; this pins that
    /// each public entry point takes it before resolving, and that nothing
    /// else resolves.
    #[test]
    fn every_entry_point_resolves_under_the_lock() {
        let prod = include_str!("token_store.rs").split("#[cfg(test)]").next().unwrap();
        for f in ["token_for_sidecar", "token_for_local_request", "durable_token"] {
            let body = prod.split(&format!("pub fn {f}(")).nth(1).expect(f);
            let body = body.split("\n}\n").next().unwrap();
            let lock = body.find("STATE.lock()").expect(f);
            assert!(lock < body.find("os_resolve(").expect(f), "{f} must lock first");
        }
        assert_eq!(prod.matches("pub fn ").count(), 3, "a new entry point needs a row above");
        assert_eq!(prod.matches("os_resolve(").count(), 4, "one definition, three callers");
    }
}
