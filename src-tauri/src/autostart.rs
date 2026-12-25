//! Start-at-login: the OS registration commands and the launch-mode
//! detection that reads what they wrote (#1236, ADR-046).
//!
//! Thin wrappers over the OS registration rather than the plugin's own JS
//! API. On macOS and Linux the registration is `tauri-plugin-autostart`'s; on
//! **Windows it is Tandem's own** (`autostart_win.rs`, #2160), because the
//! plugin's `auto-launch` 0.6 writes the machine-wide `HKLM` Run key from any
//! elevated launch and the plugin offers no way to stop it. The plugin is not
//! even a dependency on Windows (`Cargo.toml`), so no Windows code path can
//! reach it. Two reasons the indirection earns its keep:
//!
//! 1. **Readback-after-write.** The plugin's `enable()` returning `Ok` does not
//!    prove a registration exists. An MSIX/Store package cannot write HKCU Run
//!    conventionally (that needs an appxmanifest `StartupTask` extension the
//!    plugin does not emit), so the write can be virtualized away; on macOS the
//!    AppleScript path needs Automation (TCC) approval, and a denied prompt can
//!    surface as a soft failure. Re-reading `is_enabled()` after the write is
//!    the only way to tell the user the truth.
//!
//! 2. **Error redaction.** `auto_launch` errors embed the plist / `.desktop` /
//!    registry path, which contains the home directory. Those must not reach the
//!    WebView — same posture as the note in `EditorSettings.svelte` ("Tauri IPC
//!    errors can carry paths") and as `rejection_reason_code` in `lib.rs`. The
//!    full error is logged; only a fixed enum crosses the IPC boundary.
//!
//! Using app-defined commands also means no `autostart:default` capability
//! grant and no `@tauri-apps/plugin-autostart` npm dependency.

use serde::Serialize;

/// The OS registration backend. One seam, so `autostart_get_status`,
/// `autostart_set_enabled` and `refresh_registration` cannot disagree about
/// where the registration lives.
#[cfg(not(target_os = "windows"))]
mod os {
    use tauri_plugin_autostart::ManagerExt;

    pub(super) type Error = tauri_plugin_autostart::Error;

    pub(super) fn is_enabled(app: &tauri::AppHandle) -> Result<bool, Error> {
        app.autolaunch().is_enabled()
    }

    pub(super) fn enable(app: &tauri::AppHandle) -> Result<(), Error> {
        app.autolaunch().enable()
    }

    pub(super) fn disable(app: &tauri::AppHandle) -> Result<(), Error> {
        app.autolaunch().disable()
    }
}

/// Windows: Tandem's own `HKCU`-only registration (#2160). See
/// `autostart_win.rs` for why the plugin is not used here.
#[cfg(target_os = "windows")]
mod os {
    pub(super) type Error = std::io::Error;

    pub(super) fn is_enabled(_app: &tauri::AppHandle) -> Result<bool, Error> {
        crate::autostart_win::LIVE.is_enabled()
    }

    pub(super) fn enable(_app: &tauri::AppHandle) -> Result<(), Error> {
        let command = crate::autostart_win::command_for_this_launch()?;
        crate::autostart_win::LIVE.enable(&command)
    }

    pub(super) fn disable(_app: &tauri::AppHandle) -> Result<(), Error> {
        crate::autostart_win::LIVE.disable()
    }
}

/// Path-free error codes. The strings are the cross-process contract with
/// `src/client/tauri/autostart-invoke.ts` — renaming one desyncs the UI.
pub const ERR_IO: &str = "io-error";
pub const ERR_READBACK: &str = "readback-mismatch";
/// Never produced on Windows, whose own backend fails only with `ERR_IO`
/// (#2160); kept there because the client's union still names it.
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub const ERR_PLUGIN: &str = "plugin-error";

/// What the Settings toggle needs to render itself: the live OS state, whether
/// hiding to a tray is even possible on this machine, and a scrubbed error.
///
/// `enabled` is deliberately read from the OS on every call rather than mirrored
/// into `tandem:settings` — the registration is mutable outside Tandem (Task
/// Manager → Startup, System Settings → Login Items, `~/.config/autostart`), so
/// a cached boolean would silently drift from reality.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    pub enabled: bool,
    pub tray_available: bool,
    /// `None` on success. One of the `ERR_*` codes otherwise. `&'static str`
    /// rather than `String` because every value is one of three consts — the
    /// type makes it impossible to accidentally serialize a formatted error
    /// message (and therefore a path) into this field.
    pub error: Option<&'static str>,
}

impl AutostartStatus {
    fn new(enabled: bool, tray_available: bool, error: Option<&'static str>) -> Self {
        Self {
            enabled,
            tray_available,
            error,
        }
    }
}

/// Map an opaque plugin error to a fixed, path-free code.
///
/// `tauri_plugin_autostart::Error` is either `Io` or a stringified `Anyhow`
/// carrying whatever `auto_launch` produced — both can name the registration
/// path, so neither is ever forwarded verbatim.
#[cfg(not(target_os = "windows"))]
pub fn autostart_error_code(err: &os::Error) -> &'static str {
    match err {
        tauri_plugin_autostart::Error::Io(_) => ERR_IO,
        _ => ERR_PLUGIN,
    }
}

/// Windows: every failure of Tandem's own registry backend is an `io::Error`
/// (a Win32 error code, or the another-user's-profile refusal), so it is
/// always `ERR_IO`. The message is logged, never forwarded.
#[cfg(target_os = "windows")]
pub fn autostart_error_code(_err: &os::Error) -> &'static str {
    ERR_IO
}

/// Read the current registration state. Never mutates.
#[tauri::command]
pub fn autostart_get_status(
    app: tauri::AppHandle,
    tray_available: tauri::State<'_, crate::TrayAvailable>,
) -> AutostartStatus {
    let tray = tray_available.get();
    match os::is_enabled(&app) {
        Ok(enabled) => AutostartStatus::new(enabled, tray, None),
        Err(e) => {
            log::warn!("[autostart] is_enabled failed: {e}");
            AutostartStatus::new(false, tray, Some(autostart_error_code(&e)))
        }
    }
}

/// Enable or disable start-at-login, then re-read to confirm it took.
///
/// The returned `enabled` is always the *read-back* value, never the requested
/// one, so a silent no-op surfaces as an unchanged toggle plus a
/// `readback-mismatch` error rather than as a lie.
#[tauri::command]
pub fn autostart_set_enabled(
    app: tauri::AppHandle,
    enabled: bool,
    tray_available: tauri::State<'_, crate::TrayAvailable>,
) -> AutostartStatus {
    let tray = tray_available.get();

    let write = if enabled {
        os::enable(&app)
    } else {
        os::disable(&app)
    };
    if let Err(e) = write {
        log::warn!("[autostart] set_enabled({enabled}) failed: {e}");
        // Still read back — the write may have partially applied, and the
        // toggle must reflect what the OS actually holds.
        let actual = os::is_enabled(&app).unwrap_or(false);
        return AutostartStatus::new(actual, tray, Some(autostart_error_code(&e)));
    }

    match os::is_enabled(&app) {
        Ok(actual) if actual == enabled => AutostartStatus::new(actual, tray, None),
        Ok(actual) => {
            log::warn!("[autostart] readback mismatch: requested {enabled}, OS reports {actual}");
            AutostartStatus::new(actual, tray, Some(ERR_READBACK))
        }
        Err(e) => {
            log::warn!("[autostart] readback failed after set_enabled({enabled}): {e}");
            AutostartStatus::new(enabled, tray, Some(autostart_error_code(&e)))
        }
    }
}

/// May we re-bake this launch's executable path into the OS login item?
///
/// `os::enable()` writes whatever path the backend resolves for this launch
/// (`$APPIMAGE` on Linux when set, else `current_exe()`, which is also what
/// Tandem's own Windows backend bakes); the caller resolves it
/// the same way and passes it in as `exe`, which is what keeps this pure and
/// testable by value.
///
/// **Every launch must prove its path is durable — an autostart launch
/// included.** The first draft of this predicate short-circuited to `true` on
/// `autostart_launch`, reasoning that such a launch "came *from* the
/// registration, so its path is by definition the registered one". That holds
/// only when the OS did the launching, and the flag is
/// `has_argv_flag(args, AUTOSTART_FLAG)` — pure argv. A developer typing
/// `target/debug/tandem.exe --tandem-autostart` to exercise the hidden-start
/// path got the bypass and re-baked a real login item to a build-tree path,
/// which is verbatim the regression the debug arm below exists to prevent. The
/// short-circuit also bought nothing: a genuine OS autostart of an installed
/// binary passes every check here. So there is no `autostart_launch` parameter.
///
/// Before #1810 the only thing preventing any of this was the call site sitting
/// inside `if autostart_launch`, and hoisting the call removes that accidental
/// guard:
///
/// - **Debug.** The registration backend (the plugin on macOS/Linux, Tandem's
///   own on Windows) is the same in debug and release, with no
///   `debug_assertions` gate, and `tauri.conf.json`'s `productName` is `Tandem`
///   for debug and release alike —
///   so a `cargo tauri dev` run reads the *installed* app's HKCU `Run\Tandem`
///   value and would overwrite it with `target/debug/tandem.exe`. The next
///   `cargo clean` would then leave a real user's login item pointing at a
///   deleted path: #1810's own failure, newly introduced on the maintainer's
///   machine.
/// - **Temp dir.** A portable copy, an extracted archive, or an
///   `--appimage-extract`ed AppImage run from a scratch dir. Note the split
///   this makes correct: a *real* AppImage launch resolves to `$APPIMAGE`, a
///   stable path on disk, and stays eligible even though its `current_exe()`
///   is under `/tmp/.mount_XXXXXX/`. That is exactly why the caller must hand
///   in the plugin's baked path rather than bare `current_exe()`.
/// - **Build tree.** `cfg!(debug_assertions)` covers `cargo tauri dev` and
///   nothing else, but the hazard it describes is about the *path*, not the
///   profile: `cargo tauri build` followed by launching
///   `src-tauri/target/release/tandem.exe` once to smoke a release candidate
///   reads the same HKCU `Run\Tandem` value and re-bakes it into a build tree
///   that the next `cargo clean` deletes. So a `target/{debug,release}`
///   component pair is refused on its own.
/// - **Network path.** A UNC (`\\host\share\...`, its `//host/share` and
///   `\\?\UNC\...` spellings included) executable baked into HKCU `Run` makes
///   Windows resolve and authenticate to that SMB host at **every logon**,
///   forever, with no Tandem process involved and nothing in any UI saying so —
///   the same NTLM-disclosure class `validate_open_candidate` refuses UNC for,
///   reached through a persistence entry instead of a file read. Uninstalling
///   Tandem does not remove it. Checked on every platform for the same reason
///   `/Volumes/` is: the shape cannot occur on the others, so the case stays
///   testable on the ubuntu leg.
/// - **`/Volumes/`.** A `.app` run straight off a mounted DMG, whose volume is
///   about to be ejected. Checked on every platform — a Windows path never
///   starts with `/Volumes/`, so no `cfg` is needed and the case stays testable
///   on the ubuntu leg.
/// - **Any other volume that comes and goes** (#1967): a USB stick on Windows,
///   a drive the desktop mounted on Linux. The string says nothing there, so
///   the caller hands in the probe ([`on_ephemeral_volume`]). It is called last,
///   only for a path every arm above allows: asking Windows about a UNC path
///   would contact the server the network arm exists to avoid.
///
/// Refusing only skips the repair. Someone who turns the setting on while
/// running from such a drive still gets what they asked for.
///
/// Both paths arrive canonicalized (see [`canonical_for_refresh_check`]), which
/// is what makes the temp arm hold on macOS and Windows rather than only
/// reading as though it does.
pub(crate) fn autostart_refresh_allowed(
    is_debug: bool,
    exe: &std::path::Path,
    temp_dir: &std::path::Path,
    on_ephemeral_volume: impl FnOnce(&std::path::Path) -> bool,
) -> bool {
    if is_debug {
        log::info!("[autostart] refresh skipped: debug build");
        return false;
    }
    if is_build_tree_path(exe) {
        log::info!("[autostart] refresh skipped: executable is inside a cargo build tree");
        return false;
    }
    if is_network_path(exe) {
        log::info!("[autostart] refresh skipped: executable is on a network path");
        return false;
    }
    if path_starts_with_ci(exe, temp_dir) {
        log::info!("[autostart] refresh skipped: executable is under the temp dir");
        return false;
    }
    if exe.starts_with("/Volumes/") {
        log::info!("[autostart] refresh skipped: executable is on a mounted volume");
        return false;
    }
    if on_ephemeral_volume(exe) {
        log::info!("[autostart] refresh skipped: executable is on a drive that may be unplugged");
        return false;
    }
    true
}

/// Is `exe` on a drive that can go away? See [`autostart_refresh_allowed`].
///
/// Anything but a fixed disk counts, an unreadable answer included: the refresh
/// is a repair, so a wrong "yes" leaves the login item as it was, while a wrong
/// "no" points it at a drive that is gone by the next login. An external hard
/// disk reports itself as fixed, so Windows cannot tell it from an internal one.
#[cfg(target_os = "windows")]
pub(crate) fn on_ephemeral_volume(exe: &std::path::Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumePathNameW};
    use windows_sys::Win32::System::WindowsProgramming::DRIVE_FIXED;

    // Unstripped: `canonicalize` hands over the `\\?\` form, which is what lifts
    // the MAX_PATH limit. The volume path, not the drive letter, because a
    // removable drive can be mounted in a folder of a fixed one.
    let path: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    // The root is a prefix of the path plus, at most, a trailing backslash.
    let mut root = vec![0u16; path.len() + 1];
    // SAFETY: `path` is NUL-terminated and `root` is `root.len()` units long;
    // both outlive the call.
    let ok = unsafe { GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), root.len() as u32) };
    if ok == 0 {
        return true;
    }
    let root = drive_letter_root(&root);
    // SAFETY: `root` is NUL-terminated: the call above succeeded, and
    // `drive_letter_root` only moves the start.
    unsafe { GetDriveTypeW(root.as_ptr()) != DRIVE_FIXED }
}

/// `\\?\X:\` as `X:\`, the one form `GetDriveTypeW` documents for a drive letter.
/// Every other root (a `\\?\Volume{guid}\`, a mount folder) is returned whole.
#[cfg(any(target_os = "windows", test))]
fn drive_letter_root(root: &[u16]) -> &[u16] {
    const VERBATIM: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    match root.strip_prefix(&VERBATIM) {
        Some(rest) if rest.get(1) == Some(&(b':' as u16)) => rest,
        _ => root,
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn on_ephemeral_volume(exe: &std::path::Path) -> bool {
    is_desktop_mount(exe, std::env::var("USER").ok().as_deref())
}

/// macOS mounts every removable drive under `/Volumes/`, which
/// [`autostart_refresh_allowed`] already refuses by path.
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub(crate) fn on_ephemeral_volume(_exe: &std::path::Path) -> bool {
    false
}

/// Is `exe` under a folder where Linux desktops mount a drive someone plugged
/// in? udisks uses `/run/media/<user>/` or `/media/<user>/`. Only the user's own
/// folder of the second counts, because `/media/data` is a common hand-made
/// mount point for a disk that never leaves.
#[cfg(any(target_os = "linux", test))]
fn is_desktop_mount(exe: &std::path::Path, user: Option<&str>) -> bool {
    exe.starts_with("/run/media")
        || user.is_some_and(|user| {
            !user.is_empty() && exe.starts_with(std::path::Path::new("/media").join(user))
        })
}

/// Resolve a path to the form `autostart_refresh_allowed` compares, falling back
/// to the input when the filesystem cannot answer.
///
/// Canonicalizing is not tidiness, it is what makes two of the arms real:
///
/// - macOS `temp_dir()` is `$TMPDIR` = `/var/folders/…`, while `current_exe()`
///   reports a Gatekeeper-translocated bundle as `/private/var/folders/…`.
///   `Path::starts_with` is a literal component comparison, so the uncanonical
///   pair shares no prefix and the temp arm silently passed the exact case it
///   was written for. (`/tmp` → `/private/tmp` is the same bug.)
/// - Windows `temp_dir()` returns the raw `%TMP%`/`%TEMP%` value, which can be
///   an 8.3 short path (`C:\Users\BLOKN~1\AppData\Local\Temp`) while
///   `current_exe()` is the long form from `GetModuleFileNameW`.
///
/// Canonicalizing BOTH sides is required — one side alone just moves the
/// mismatch. Failure falls back to the raw path rather than refusing: this
/// predicate only ever gates a best-effort repair, and an unresolvable path
/// still faces every other arm.
pub(crate) fn canonical_for_refresh_check(path: &std::path::Path) -> std::path::PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Is `exe` inside a `target/debug` or `target/release` directory?
///
/// Component-wise and lowercased, so it holds for either separator and for
/// Windows' case-insensitive filesystem.
fn is_build_tree_path(exe: &std::path::Path) -> bool {
    let mut previous: Option<String> = None;
    for component in exe.components() {
        let current = component.as_os_str().to_string_lossy().to_lowercase();
        if previous.as_deref() == Some("target") && (current == "debug" || current == "release") {
            return true;
        }
        previous = Some(current);
    }
    false
}

/// Is `exe` on a UNC / network path?
///
/// String-shaped rather than `Path::components()` + `std::path::Prefix`, because
/// the `Prefix` variants are only ever *produced* on Windows — a components-based
/// check would compile everywhere and be dead on the ubuntu CI leg, which is
/// where this crate's tests actually run. Covers the three spellings that reach
/// us: `\\host\share`, `//host/share`, and the verbatim `\\?\UNC\host\share`
/// that `canonical_for_refresh_check` produces on Windows.
///
/// The two-leading-separator half **delegates to `crate::is_unc_or_network_path`**
/// rather than spelling the prefixes again: #1417's invariant §3 is that this
/// rule is worth one definition per language, and a second Rust copy here would
/// be another drift site. What is *not* delegated is the `\\?\` strip that
/// precedes it — `canonical_for_refresh_check` hands us
/// `\\?\C:\Program Files\Tandem\tandem.exe` for a perfectly ordinary local
/// install, and the shared predicate (correctly, for its own callers, which
/// have no containment check) calls that a network path. Passing it through
/// unstripped would refuse the refresh on every installed Windows build.
fn is_network_path(exe: &std::path::Path) -> bool {
    let raw = exe.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    crate::is_unc_or_network_path(stripped)
        || stripped
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case(r"UNC\"))
}

/// `Path::starts_with`, case-insensitively.
///
/// Applied on every platform, not `cfg`-gated to Windows: the only thing a
/// case collision can do here is refuse a refresh that would have been allowed,
/// and this whole predicate fails toward "leave the registration alone". A Linux
/// install root that differs from `$TMPDIR` only in case is not a real layout;
/// a Windows `%TEMP%` that differs from the exe path only in case is routine.
fn path_starts_with_ci(path: &std::path::Path, prefix: &std::path::Path) -> bool {
    let mut path_components = path.components();
    for expected in prefix.components() {
        let Some(actual) = path_components.next() else {
            return false;
        };
        if !actual
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected.as_os_str().to_string_lossy())
        {
            return false;
        }
    }
    true
}

/// Best-effort re-write of an existing registration at launch, so the baked
/// executable path and argument list stay current.
///
/// Heals a moved AppImage, a `.app` dragged to a different folder, and a
/// registration written by an older Tandem that predates `--tandem-autostart`
/// (which would otherwise boot visible and spawn Claude — the exact behavior
/// this feature exists to avoid). Never enables autostart that wasn't already
/// on: it only refreshes when `is_enabled()` is already true.
///
/// Since #1810 this runs on every launch that passes
/// `autostart_refresh_allowed`, not only on autostart launches. The old scoping
/// required the thing it repairs to be working: a *moved* app never autostarts
/// at all, so the repair path was unreachable for the one case it exists for.
/// The `Ok(false)` arm below is what keeps "every launch" from ever meaning
/// "enable".
pub fn refresh_registration(app: &tauri::AppHandle) {
    match os::is_enabled(app) {
        Ok(true) => {
            if let Err(e) = os::enable(app) {
                log::warn!("[autostart] refresh failed (registration may be stale): {e}");
            } else {
                log::info!("[autostart] refreshed registration");
            }
        }
        Ok(false) => {}
        Err(e) => log::warn!("[autostart] refresh skipped, is_enabled failed: {e}"),
    }
}

// ---------------------------------------------------------------------------
// Windows registration shape (#2160)
//
// The FFI lives in `autostart_win.rs`, which only compiles on Windows. What it
// writes and how it reads it back are decided here, ungated, so the ubuntu CI
// leg tests them by value. `uninstall_scrub.rs` deletes these same two values.
// ---------------------------------------------------------------------------

/// The per-user Run key, relative to `HKEY_CURRENT_USER`. Never `HKLM`: Tandem
/// installs per user into `%LOCALAPPDATA%`, a folder only that user can write,
/// so an all-users Run value pointing into it would let one user's files run at
/// every other user's logon.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const WIN_RUN_SUBKEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";

/// Task Manager's Startup-tab override for the Run value of the same name.
/// Explorer creates the key; enabling writes the "enabled" bytes only when it
/// already exists, which is what `auto-launch` 0.5 (what earlier Tandem builds
/// used through the plugin) did.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const WIN_STARTUP_APPROVED_SUBKEY: &str =
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

/// The `REG_BINARY` Task Manager reads as "enabled": a leading `02` and all
/// zero after it. A disabled entry is `03` followed by the FILETIME it was
/// disabled at.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const WIN_STARTUP_APPROVED_ENABLED: [u8; 12] = [
    0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
];

/// The Run value's command line: the executable **quoted**, then the args.
///
/// `auto-launch` 0.5 wrote the path unquoted, so a profile folder with a space
/// in it (`C:\Users\Jane Doe\…`) left Windows to guess where the program
/// name ends — the classic unquoted-path shape. A Windows path cannot contain
/// `"`, and Tandem's only argument is a constant flag, so instead of escaping
/// this refuses anything that would need it (`None`), and the caller reports
/// an error rather than baking an ambiguous command.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn win_run_command(exe: &str, args: &[&str]) -> Option<String> {
    if exe.is_empty() || exe.contains('"') {
        return None;
    }
    let mut command = format!("\"{exe}\"");
    for arg in args {
        if arg.is_empty() || arg.contains('"') || arg.chars().any(char::is_whitespace) {
            return None;
        }
        command.push(' ');
        command.push_str(arg);
    }
    Some(command)
}

/// Does Task Manager's StartupApproved value leave the Run entry enabled?
///
/// The same rule `auto-launch` 0.5 applied, so a registration reads the same
/// before and after Tandem took the backend over: an entry is enabled when the
/// last eight bytes are all zero, and a value too short to judge does not
/// disable it.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn win_startup_approved_allows(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return true;
    }
    bytes[bytes.len() - 8..].iter().all(|b| *b == 0)
}

/// Is `exe` inside a user profile other than `home`?
///
/// The Run key Tandem writes belongs to whoever the process runs as. A process
/// started with "Run as administrator" **under different credentials** (a
/// standard user's install, elevated with an admin's password) runs as the
/// admin, so its `HKCU` is the admin's — and baking this launch's path there
/// would make the admin run, at every logon, an executable that the standard
/// user can replace. `HKCU` alone does not prevent that, so `enable()` refuses
/// it. Also refuses `C:\Users\Public\…`, which every user can write.
///
/// "Another profile" means: under `home`'s parent (the profiles root) but not
/// under `home`. A `home` with no grandparent (a profile at a drive root) has
/// no profiles root to judge by, so nothing is refused on that ground. Both
/// paths should arrive canonicalized; the comparison is case-insensitive.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn exe_in_another_users_profile(exe: &std::path::Path, home: &std::path::Path) -> bool {
    let Some(profiles_root) = home.parent() else {
        return false;
    };
    if profiles_root.parent().is_none() {
        return false;
    }
    path_starts_with_ci(exe, profiles_root) && !path_starts_with_ci(exe, home)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The predicate on a drive that stays put; the probe has its own tests.
    fn refresh_allowed(is_debug: bool, exe: &std::path::Path, temp: &std::path::Path) -> bool {
        autostart_refresh_allowed(is_debug, exe, temp, |_| false)
    }

    /// #1967. The probe decides, and it is asked only about a path nothing else
    /// refused: on Windows, asking about a UNC path contacts its server.
    #[test]
    fn autostart_refresh_asks_the_volume_probe_last() {
        use std::path::Path;
        let temp = Path::new("/tmp");
        let ask = |is_debug, exe: &str, answer| {
            let mut asked = false;
            let allowed = autostart_refresh_allowed(is_debug, Path::new(exe), temp, |_| {
                asked = true;
                answer
            });
            (allowed, asked)
        };
        assert_eq!(ask(false, r"E:\Tandem\tandem.exe", true), (false, true));
        assert_eq!(ask(false, r"C:\Tandem\tandem.exe", false), (true, true));
        for refused in [
            r"\\fileserver\tools\tandem.exe",
            r"\\?\UNC\fileserver\tools\tandem.exe",
            "/tmp/x/tandem",
            "/Volumes/Tandem/Tandem.app/Contents/MacOS/Tandem",
        ] {
            assert_eq!(ask(false, refused, false), (false, false), "{refused}");
        }
        assert_eq!(ask(true, "/opt/tandem/tandem", false), (false, false));
    }

    #[test]
    fn a_drive_the_linux_desktop_mounted_is_ephemeral_and_a_fixed_mount_is_not() {
        use std::path::Path;
        let on = |exe: &str, user| is_desktop_mount(Path::new(exe), user);
        assert!(on("/run/media/bo/STICK/Tandem.AppImage", Some("bo")));
        assert!(on("/run/media/bo/STICK/Tandem.AppImage", None));
        assert!(on("/media/bo/STICK/Tandem.AppImage", Some("bo")));
        // Someone's permanent second disk, and a user name that is only a prefix.
        assert!(!on("/media/data/Tandem.AppImage", Some("bo")));
        assert!(!on("/media/bob/Tandem.AppImage", Some("bo")));
        // No user name must not turn into "everything under /media".
        assert!(!on("/media/data/Tandem.AppImage", None));
        assert!(!on("/media/data/Tandem.AppImage", Some("")));
        assert!(!on("/home/bo/Apps/Tandem.AppImage", Some("bo")));
    }

    #[test]
    fn a_verbatim_drive_root_loses_its_prefix_and_no_other_root_does() {
        let root = |s: &str| {
            let wide: Vec<u16> = s.encode_utf16().collect();
            String::from_utf16(drive_letter_root(&wide)).unwrap()
        };
        assert_eq!(root(r"\\?\E:\"), r"E:\");
        assert_eq!(root(r"E:\"), r"E:\");
        for whole in [r"\\?\Volume{0a1b}\", r"C:\mnt\stick\"] {
            assert_eq!(root(whole), whole);
        }
    }

    /// The real call, on the machine's own disk: the test binary runs from one.
    /// Without this, a probe that refused everything would switch the repair off
    /// on Windows and pass every test above.
    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_probe_allows_a_fixed_disk_and_refuses_a_missing_one() {
        let exe = std::env::current_exe().expect("current_exe");
        assert!(!on_ephemeral_volume(&exe), "{}", exe.display());
        let verbatim = canonical_for_refresh_check(&exe);
        assert_ne!(verbatim, exe, "expected the extended-length form");
        assert!(!on_ephemeral_volume(&verbatim), "{}", verbatim.display());

        let missing = ('D'..='Z')
            .map(|letter| std::path::PathBuf::from(format!(r"{letter}:\")))
            .find(|root| !root.exists())
            .expect("a free drive letter");
        assert!(on_ephemeral_volume(&missing.join("tandem.exe")));
    }

    /// #1810 — this is the invariant that makes "run the refresh on every
    /// launch" safe. `manager.enable()` bakes this launch's executable path, and
    /// the `if autostart_launch` the hoist removes was the only thing keeping a
    /// `cargo tauri dev` run from repointing a real user's login item at
    /// `target/debug/`.
    #[test]
    fn autostart_refresh_is_refused_for_ephemeral_binaries() {
        use std::path::Path;
        let temp = Path::new("/tmp");
        let installed = Path::new("/opt/tandem/tandem");

        assert!(
            !refresh_allowed(true, installed, temp),
            "a debug build shares productName with the installed app and must never rewrite it"
        );
        assert!(
            !refresh_allowed(false, Path::new("/tmp/x/tandem"), temp),
            "a portable or extracted copy must not become the registered path"
        );
        assert!(
            !refresh_allowed(
                false,
                Path::new("/Volumes/Tandem/Tandem.app/Contents/MacOS/Tandem"),
                temp
            ),
            "a run-from-DMG copy points at a volume about to be ejected"
        );
        assert!(
            refresh_allowed(false, installed, temp),
            "an ordinary installed launch is exactly what the repair exists for"
        );
        // Deliberately next to the `/tmp/x/tandem` refusal above: an INSTALLED
        // AppImage must stay eligible even though its `current_exe()` lives
        // under `/tmp/.mount_XXXXXX/`. The plugin bakes `$APPIMAGE`, so the call
        // site must hand that in — an implementation that passes bare
        // `current_exe()` collapses this case into the refusal and makes the
        // whole fix a permanent silent no-op on the AppImage target.
        assert!(
            refresh_allowed(false, Path::new("/home/u/Apps/Tandem.AppImage"), temp),
            "a real AppImage's baked path is stable and must not be refused"
        );
    }

    /// The autostart-launch short-circuit that the first draft of the predicate
    /// opened with. `autostart_launch` is `has_argv_flag(args, AUTOSTART_FLAG)`
    /// — pure argv — so anyone can type it, and it returned `true` before
    /// `is_debug` was ever consulted. There is no parameter to pass any more;
    /// this asserts the behaviour it used to bypass, which is what a
    /// re-introduction would have to break.
    #[test]
    fn a_forged_autostart_flag_cannot_buy_a_build_tree_refresh() {
        use std::path::Path;
        let temp = Path::new("/tmp");
        assert!(
            !refresh_allowed(
                true,
                Path::new("/home/u/tandem/src-tauri/target/debug/tandem"),
                temp
            ),
            "a debug launch stays refused however it was invoked"
        );
    }

    /// #1810 review — `cfg!(debug_assertions)` is about the PROFILE and the
    /// hazard is about the PATH. `cargo tauri build` then launching
    /// `target/release/tandem.exe` once to smoke a release candidate is a
    /// release-profile binary outside the temp dir, which the profile arm
    /// allows.
    #[test]
    fn autostart_refresh_is_refused_inside_a_cargo_build_tree() {
        use std::path::Path;
        let temp = Path::new("/tmp");
        assert!(
            !refresh_allowed(
                false,
                Path::new("/home/u/tandem/src-tauri/target/release/tandem"),
                temp
            ),
            "a release-profile build-tree binary is deleted by the next cargo clean"
        );
        assert!(
            !refresh_allowed(
                false,
                Path::new("/home/u/tandem/src-tauri/target/debug/tandem"),
                temp
            ),
            "the debug build tree must be refused by path as well as by profile"
        );
        // The refusal is a `target/{debug,release}` PAIR, not the word
        // anywhere: an installed app under a directory called `release` or
        // inside someone's `~/target` is an ordinary install.
        assert!(
            refresh_allowed(false, Path::new("/opt/tandem/release/tandem"), temp),
            "a lone `release` component is not a build tree"
        );
        assert!(
            refresh_allowed(false, Path::new("/home/u/target/tandem"), temp),
            "a lone `target` component is not a build tree"
        );
    }

    /// A UNC path baked into HKCU `Run` makes Windows authenticate to that SMB
    /// host at every logon, forever — the NTLM-disclosure class the project
    /// already refuses UNC for at file-open time, reached through a persistence
    /// entry. All three spellings, including the `\\?\UNC\` form that
    /// `canonical_for_refresh_check` itself produces on Windows.
    #[test]
    fn autostart_refresh_is_refused_for_network_paths() {
        use std::path::Path;
        let temp = Path::new("/tmp");
        for unc in [
            r"\\fileserver\tools\Tandem\tandem.exe",
            r"\\?\UNC\fileserver\tools\Tandem\tandem.exe",
            "//fileserver/tools/Tandem/tandem.exe",
        ] {
            assert!(
                !refresh_allowed(false, Path::new(unc), temp),
                "{unc} must never become a login item"
            );
        }
        assert!(
            refresh_allowed(
                false,
                Path::new(r"\\?\C:\Program Files\Tandem\tandem.exe"),
                temp
            ),
            "a canonicalized LOCAL Windows path is verbatim, not UNC, and must stay eligible"
        );
    }

    /// #1810 review — the temp arm compared two uncanonicalized paths, and on
    /// macOS `$TMPDIR` (`/var/folders/…`) and `current_exe()`
    /// (`/private/var/folders/…`) share no component prefix, so the guard read
    /// as covering the translocated-bundle case while never firing on it. This
    /// runs against the real filesystem so it actually discriminates on the
    /// platform it runs on — including Windows, where `%TEMP%` may be an 8.3
    /// short path the exe path never matches.
    #[test]
    fn canonicalization_makes_the_temp_arm_hold_on_the_real_filesystem() {
        let probe = std::env::temp_dir().join("tandem-autostart-refresh-probe");
        std::fs::create_dir_all(&probe).expect("create probe dir");
        let exe = probe.join("tandem");
        std::fs::write(&exe, b"probe").expect("write probe exe");

        // The temp dir under a spelling that only EQUALS it after
        // canonicalization. `/private/var` vs `/var` is the macOS shape of the
        // same mismatch and an 8.3 `%TEMP%` the Windows one; neither can be
        // reproduced on demand from a unit test, so this stands in for both and
        // discriminates on every platform: drop either `canonical_for_refresh_check`
        // and `Path::starts_with` compares `…/probe/..` against `…/probe/tandem`
        // component-wise, finds no prefix, and allows the refresh.
        let noisy_temp = probe.join("..");
        let allowed = refresh_allowed(
            false,
            &canonical_for_refresh_check(&exe),
            &canonical_for_refresh_check(&noisy_temp),
        );
        let _ = std::fs::remove_dir_all(&probe);
        assert!(
            !allowed,
            "an executable that really is under this machine's temp dir must be refused"
        );
    }

    /// Windows `%TEMP%` and the exe path routinely differ in case, and
    /// `Path::starts_with` is byte-wise on everything but the drive letter. The
    /// helper is asserted directly: the predicate test above cannot reach this,
    /// because on a machine whose `%TEMP%` case already matches, a
    /// case-sensitive comparison passes it just as well.
    #[test]
    fn the_temp_prefix_comparison_is_case_insensitive() {
        use std::path::Path;
        let exe = Path::new("/Users/BLOKN/AppData/Local/TEMP/x/tandem");
        assert!(
            !exe.starts_with("/users/blokn/appdata/local/temp"),
            "std's comparison is the one this helper exists to replace"
        );
        assert!(path_starts_with_ci(
            exe,
            Path::new("/users/blokn/appdata/local/temp")
        ));
        assert!(
            !path_starts_with_ci(exe, Path::new("/users/blokn/appdata/local/other")),
            "case-insensitive must not mean prefix-blind"
        );
        assert!(
            !path_starts_with_ci(Path::new("/opt/t"), Path::new("/opt/t/deeper")),
            "a prefix longer than the path is not a prefix"
        );
    }

    #[test]
    fn error_codes_are_path_free() {
        // The whole point of the enum is that a home-directory path can never
        // reach the DOM. Assert on the separators rather than a sample path so
        // the test still holds if a code is renamed.
        for code in [ERR_IO, ERR_READBACK, ERR_PLUGIN] {
            assert!(!code.contains('/'), "{code} looks like a path");
            assert!(!code.contains('\\'), "{code} looks like a path");
            assert!(!code.contains(':'), "{code} could carry a drive letter");
            assert!(!code.is_empty());
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn io_errors_map_to_the_io_code() {
        let err = tauri_plugin_autostart::Error::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "/Users/victim/Library/LaunchAgents/Tandem.plist",
        ));
        assert_eq!(autostart_error_code(&err), ERR_IO);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn anyhow_errors_map_to_the_generic_code_and_drop_the_message() {
        let secret = "/Users/victim/Library/LaunchAgents/Tandem.plist";
        let err = tauri_plugin_autostart::Error::Anyhow(secret.to_string());
        let code = autostart_error_code(&err);
        assert_eq!(code, ERR_PLUGIN);
        assert!(!code.contains("victim"));
    }

    #[test]
    fn status_serializes_to_the_camel_case_client_contract() {
        let json = serde_json::to_string(&AutostartStatus::new(true, false, Some(ERR_READBACK)))
            .expect("serialize");
        assert_eq!(
            json,
            r#"{"enabled":true,"trayAvailable":false,"error":"readback-mismatch"}"#
        );
    }
    // -- Windows registration shape (#2160). Pure, so they run on every leg. --

    #[test]
    fn the_windows_run_command_quotes_the_executable() {
        assert_eq!(
            win_run_command(
                r"C:\Users\Jane Doe\AppData\Local\Tandem\tandem-desktop.exe",
                &[AUTOSTART_FLAG]
            )
            .as_deref(),
            Some(
                r#""C:\Users\Jane Doe\AppData\Local\Tandem\tandem-desktop.exe" --tandem-autostart"#
            ),
            "a space in the profile folder must not leave Windows guessing where the program ends"
        );
        assert_eq!(
            win_run_command(r"C:\T\tandem.exe", &[]).as_deref(),
            Some(r#""C:\T\tandem.exe""#)
        );
    }

    #[test]
    fn the_windows_run_command_refuses_what_it_would_have_to_escape() {
        assert_eq!(win_run_command("", &[AUTOSTART_FLAG]), None);
        assert_eq!(win_run_command(r#"C:\a"b\tandem.exe"#, &[]), None);
        assert_eq!(win_run_command(r"C:\T\tandem.exe", &["two words"]), None);
        assert_eq!(win_run_command(r"C:\T\tandem.exe", &[r#"--x="y""#]), None);
        assert_eq!(win_run_command(r"C:\T\tandem.exe", &[""]), None);
    }

    /// The flag the backend bakes must stay one the quoting rule accepts, or
    /// every Windows enable would fail closed.
    #[test]
    fn the_autostart_flag_needs_no_quoting() {
        assert!(win_run_command(r"C:\T\tandem.exe", &[AUTOSTART_FLAG]).is_some());
    }

    #[test]
    fn startup_approved_reads_as_auto_launch_0_5_read_it() {
        assert!(win_startup_approved_allows(&WIN_STARTUP_APPROVED_ENABLED));
        // Disabled in Task Manager: 03 then the FILETIME of the change.
        let disabled = [
            0x03, 0, 0, 0, 0x10, 0x52, 0x3a, 0x8b, 0xc4, 0x41, 0xda, 0x01,
        ];
        assert!(!win_startup_approved_allows(&disabled));
        // Too short to judge: does not disable.
        assert!(win_startup_approved_allows(&[0x03, 0, 0]));
        assert!(win_startup_approved_allows(&[]));
        // Only the last eight bytes count, as in 0.5.
        assert!(win_startup_approved_allows(&[
            0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
        ]));
    }

    #[test]
    fn an_executable_in_another_users_profile_is_refused() {
        use std::path::Path;
        let home = Path::new("/Users/admin");
        assert!(exe_in_another_users_profile(
            Path::new("/Users/jane/AppData/Local/Tandem/tandem.exe"),
            home
        ));
        assert!(
            exe_in_another_users_profile(Path::new("/USERS/Jane/x/tandem.exe"), home),
            "the profiles root compares case-insensitively, as Windows paths do"
        );
        assert!(
            exe_in_another_users_profile(Path::new("/Users/Public/Tandem/tandem.exe"), home),
            "a folder every user can write is not this user's either"
        );
    }

    #[test]
    fn an_executable_in_this_users_profile_or_outside_profiles_is_allowed() {
        use std::path::Path;
        let home = Path::new("/Users/jane");
        assert!(!exe_in_another_users_profile(
            Path::new("/Users/jane/AppData/Local/Tandem/tandem.exe"),
            home
        ));
        assert!(!exe_in_another_users_profile(
            Path::new("/users/JANE/AppData/Local/Tandem/tandem.exe"),
            home
        ));
        assert!(!exe_in_another_users_profile(
            Path::new("/Program Files/Tandem/tandem.exe"),
            home
        ));
        // `/Users/janet` is a sibling profile, not inside `/Users/jane`.
        assert!(exe_in_another_users_profile(
            Path::new("/Users/janet/tandem.exe"),
            home
        ));
    }

    #[test]
    fn a_profile_at_a_drive_root_refuses_nothing_on_profile_grounds() {
        use std::path::Path;
        assert!(!exe_in_another_users_profile(
            Path::new("/opt/tandem/tandem.exe"),
            Path::new("/jane")
        ));
        assert!(!exe_in_another_users_profile(
            Path::new("/opt/tandem/tandem.exe"),
            Path::new("/")
        ));
    }

    /// The scrub prefixes these with `HKCU\` for `reg.exe`, and the backend
    /// opens them under `HKEY_CURRENT_USER`; a hive spelled into the constant
    /// itself would send both somewhere else.
    #[test]
    fn the_windows_registration_keys_are_hive_relative() {
        assert_eq!(
            WIN_RUN_SUBKEY,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run"
        );
        assert_eq!(
            WIN_STARTUP_APPROVED_SUBKEY,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_backend_errors_map_to_the_io_code() {
        let err = std::io::Error::from_raw_os_error(5);
        assert_eq!(autostart_error_code(&err), ERR_IO);
    }
}

// ---------------------------------------------------------------------------
// Launch-mode detection (#1236, ADR-046) — moved here from `lib.rs` by Unit 11f.
//
// The registration half above and the detection half below are one feature: the
// argv flag this code reads is the flag `autostart_set_enabled` writes onto the
// OS entry, and `should_start_hidden`'s `tray_available` is the same bit
// `AutostartStatus` reports. They were split across two files only because the
// commands were extracted first.
//
// `has_argv_flag` deliberately stayed at the crate root: `uninstall_scrub.rs`
// calls it for its own flag, and its doc comment is explicit that one
// definition of the skip-argv0 rule is the point. Importing it keeps
// `is_autostart_launch`'s body byte-identical to the original.
// ---------------------------------------------------------------------------

use crate::has_argv_flag;

/// argv flag the OS autostart registration carries, so a login-triggered launch
/// is distinguishable from a user-initiated one. An argv flag rather than an env
/// var because the registration itself (Run value / plist / .desktop Exec line)
/// is the only thing the OS lets us control, and it survives being inspected in
/// Task Manager → Startup where an env var would be invisible.
///
/// `extract_file_arg` already skips `-`-prefixed args, so this can never be
/// mistaken for a file-association path — `autostart_flag_is_not_a_file_arg`
/// pins that.
pub(crate) const AUTOSTART_FLAG: &str = "--tandem-autostart";

/// Debug escape hatch: forces a launch to behave as a normal one (always show
/// the window, never defer the Claude launcher) even when the OS passed
/// `--tandem-autostart`. Mirrors `TANDEM_DISABLE_LAUNCHER` in spirit — every
/// other lifecycle behavior here has an env opt-out.
pub(crate) const AUTOSTART_DISABLE_ENV: &str = "TANDEM_DISABLE_AUTOSTART";

/// True when this process was started by the OS at login.
pub(crate) fn is_autostart_launch(args: &[String]) -> bool {
    has_argv_flag(args, AUTOSTART_FLAG)
}

/// Resolve the effective autostart state for this process: the flag, minus the
/// env kill switch. Deliberately does not log — it is called before the log
/// plugin is registered (see the `setup()` ordering comment), so the one
/// interesting case (the override actually firing) is logged at the call site
/// once logging is live.
pub(crate) fn resolve_autostart_launch(args: &[String], disable_env: Option<&str>) -> bool {
    if disable_env == Some("1") {
        return false;
    }
    is_autostart_launch(args)
}

/// Whether a boot launch should stay hidden in the tray.
///
/// The tray guard is load-bearing, not cosmetic: on Linux with no loadable
/// appindicator library `setup()` skips the tray build (`tray_probe`, #2359),
/// or `TrayIconBuilder::build()` fails, and `CloseRequested` exits the process
/// instead of hiding. A hidden window with no tray icon would be an
/// unreachable zombie still holding :3478/:3479 with no way to quit it short of
/// a task manager.
pub(crate) fn should_start_hidden(autostart: bool, tray_available: bool) -> bool {
    autostart && tray_available
}

/// Marker recording that at least one autostart launch has already happened.
/// Lives beside the session data in the app data dir.
#[cfg(target_os = "linux")]
const AUTOSTART_SEEN_MARKER: &str = "autostart-seen";

/// Linux-only backstop for the residual hole in `should_start_hidden`.
///
/// `TrayIconBuilder::build()` *succeeding* does not prove the icon is visible —
/// on GNOME without a status-icon extension it constructs fine and renders
/// nothing, which is exactly the unreachable-process case the tray guard exists
/// to prevent. So the first-ever autostart launch always shows the window,
/// giving the user one guaranteed chance to see Tandem running and turn the
/// setting off. Subsequent launches trust the tray.
///
/// Returns whether a prior autostart launch was recorded, and writes the marker
/// as a side effect. Any I/O failure is reported as "not seen", which fails
/// toward showing the window — always recoverable, unlike failing toward hidden.
#[cfg(target_os = "linux")]
pub(crate) fn autostart_seen_and_mark(dir: &std::path::Path) -> bool {
    let marker = dir.join(AUTOSTART_SEEN_MARKER);
    if marker.exists() {
        return true;
    }
    if let Err(e) = std::fs::create_dir_all(dir) {
        log::warn!("Could not create app data dir for autostart marker: {e}");
        return false;
    }
    if let Err(e) = std::fs::write(&marker, b"1") {
        log::warn!("Could not write autostart marker: {e}");
        return false;
    }
    false
}
#[cfg(test)]
mod autostart_tests {
    use super::*;
    use crate::{extract_file_arg, RejectionReason, LAUNCHER_DEFERRED};
    use std::sync::atomic::Ordering;

    #[test]
    fn detects_the_flag_anywhere_after_argv0() {
        assert!(is_autostart_launch(&[
            "tandem".into(),
            AUTOSTART_FLAG.into()
        ]));
        assert!(is_autostart_launch(&[
            "tandem".into(),
            "--other".into(),
            AUTOSTART_FLAG.into(),
        ]));
    }

    #[test]
    fn absent_flag_is_a_normal_launch() {
        assert!(!is_autostart_launch(&["tandem".into()]));
        assert!(!is_autostart_launch(&["tandem".into(), "doc.md".into()]));
        // Prefix/suffix collisions must not match — exact comparison only.
        assert!(!is_autostart_launch(&[
            "tandem".into(),
            "--tandem-autostart-please".into(),
        ]));
        assert!(!is_autostart_launch(&["tandem".into(), "-tandem-autostart".into()]));
    }

    #[test]
    fn argv0_is_never_read_as_the_flag() {
        // An executable renamed to the flag string must not self-trigger.
        assert!(!is_autostart_launch(&[AUTOSTART_FLAG.into()]));
    }

    #[test]
    fn env_kill_switch_downgrades_to_a_normal_launch() {
        let args = vec!["tandem".to_string(), AUTOSTART_FLAG.to_string()];
        assert!(resolve_autostart_launch(&args, None));
        assert!(resolve_autostart_launch(&args, Some("0")));
        assert!(resolve_autostart_launch(&args, Some("")));
        assert!(!resolve_autostart_launch(&args, Some("1")));
        // The kill switch can only ever downgrade — it never invents an
        // autostart launch out of a normal one.
        let plain = vec!["tandem".to_string()];
        assert!(!resolve_autostart_launch(&plain, Some("1")));
        assert!(!resolve_autostart_launch(&plain, None));
    }

    #[test]
    fn hides_only_when_autostart_and_a_tray_exists() {
        assert!(should_start_hidden(true, true));
        // The trapdoor case: hiding here would leave an unreachable process
        // holding :3478/:3479 with no tray icon and no window to close.
        assert!(!should_start_hidden(true, false));
        assert!(!should_start_hidden(false, true));
        assert!(!should_start_hidden(false, false));
    }

    #[test]
    fn autostart_flag_is_not_a_file_arg() {
        // extract_file_arg skips `-`-prefixed args, so the flag can never be
        // resolved as a path. Pin it rather than relying on it by accident.
        let cwd = std::path::Path::new("/tmp");
        let args = vec!["tandem".to_string(), AUTOSTART_FLAG.to_string()];
        assert!(matches!(extract_file_arg(&args, cwd), Ok(None)));
    }

    #[test]
    fn autostart_flag_does_not_shadow_a_real_file_arg() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("doc.md");
        std::fs::write(&file, b"# hi").expect("write");

        let args = vec![
            "tandem".to_string(),
            AUTOSTART_FLAG.to_string(),
            file.to_string_lossy().to_string(),
        ];
        let resolved = extract_file_arg(&args, dir.path()).expect("should resolve");
        assert_eq!(resolved.as_deref(), Some(file.as_path()));
    }

    #[test]
    fn autostart_flag_alongside_a_bad_extension_still_rejects() {
        // The flag must not mask the existing rejection path.
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("payload.exe");
        std::fs::write(&file, b"x").expect("write");

        let args = vec![
            "tandem".to_string(),
            AUTOSTART_FLAG.to_string(),
            file.to_string_lossy().to_string(),
        ];
        assert!(matches!(
            extract_file_arg(&args, dir.path()),
            Err(RejectionReason::UnsupportedExtension { .. })
        ));
    }

    // Serialize the tests that mutate LAUNCHER_DEFERRED (a process-wide static).
    static DEFERRAL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn deferral_latch_releases_exactly_once() {
        let _guard = DEFERRAL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        LAUNCHER_DEFERRED.store(true, Ordering::Release);

        // `swap` is what makes concurrent shows safe: only the first caller
        // sees `true`, so the start POST can never be issued twice.
        assert!(LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel));
        assert!(!LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel));
        assert!(!LAUNCHER_DEFERRED.load(Ordering::Acquire));
    }

    #[test]
    fn deferral_latch_is_off_for_a_normal_launch() {
        let _guard = DEFERRAL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        // Mirrors setup(): the latch is stored from the resolved autostart
        // state, so a normal launch never defers and never posts.
        LAUNCHER_DEFERRED.store(resolve_autostart_launch(&["tandem".into()], None), Ordering::Release);
        assert!(!LAUNCHER_DEFERRED.load(Ordering::Acquire));
        assert!(!LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel));
    }

    #[test]
    fn a_failed_release_re_arms_the_latch_for_the_next_signal() {
        let _guard = DEFERRAL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        LAUNCHER_DEFERRED.store(true, Ordering::Release);

        // `note_user_presence` claims the latch with `swap` before it knows
        // whether the POST will succeed. If the sidecar never came up, or the
        // request failed, it must put the claim back — otherwise a transient
        // failure permanently strands the launcher, which is exactly the bug
        // the health-gating was added to prevent.
        let claimed = LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel);
        assert!(claimed, "the first signal claims the latch");
        assert!(!LAUNCHER_DEFERRED.load(Ordering::Acquire));

        // ...release fails...
        LAUNCHER_DEFERRED.store(true, Ordering::Release);

        // ...so a later presence signal can still claim it.
        assert!(LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel));
    }

    #[test]
    fn deferral_latch_survives_a_sidecar_restart_until_released() {
        let _guard = DEFERRAL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        LAUNCHER_DEFERRED.store(true, Ordering::Release);

        // start_sidecar re-reads the latch on every spawn attempt, so a crash
        // loop before the user opens the window keeps deferring...
        for _attempt in 0..3 {
            assert!(LAUNCHER_DEFERRED.load(Ordering::Acquire));
        }
        // ...and once released, a later restart does NOT re-defer. This is the
        // regression a statically captured env var would have shipped.
        LAUNCHER_DEFERRED.swap(false, Ordering::AcqRel);
        for _attempt in 0..3 {
            assert!(!LAUNCHER_DEFERRED.load(Ordering::Acquire));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_marker_reports_unseen_once_then_seen() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("nested/appdata");

        // First autostart launch: no marker yet -> show the window once.
        assert!(!autostart_seen_and_mark(&root));
        assert!(root.join(AUTOSTART_SEEN_MARKER).exists());
        // Every launch after that trusts the tray.
        assert!(autostart_seen_and_mark(&root));
        assert!(autostart_seen_and_mark(&root));
    }
}
