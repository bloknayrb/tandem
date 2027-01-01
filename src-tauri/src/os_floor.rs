//! The updater's macOS floor guard (#2687).
//!
//! macOS refuses to launch an app whose `LSMinimumSystemVersion` is above the
//! running system, and the bundled Node sidecar has its own floor on top of
//! that (Node 22 needs 11.0, Node 24 and later 13.5). An update installed onto
//! a Mac below its floor is therefore a brick: the user is left with an app
//! that will not open and has to find and reinstall an old build by hand.
//!
//! The release workflow stamps the floor into the update manifest as a
//! top-level `minimum_macos` string, copied from `tauri.conf.json`'s
//! `bundle.macOS.minimumSystemVersion` (`stamp-release-manifest` in
//! `.github/workflows/tauri-release.yml`). Both install paths in `lib.rs` --
//! `check_for_update` and `install_update` -- call
//! [`refuse_if_below_macos_floor`] on the very `Update` they then install,
//! before anything is downloaded.
//!
//! **Fail closed.** A present-but-unreadable field, or a running version that
//! cannot be read, refuses the update. A wrong refusal leaves the user on a
//! working build until the next release; a wrong install bricks the app. The
//! release workflow validates the value with the same bound as [`parse`]
//! before it publishes, so the malformed arm should never be reached.
//!
//! **The field's shape is frozen.** Every shipped client reads
//! `minimum_macos` as a string of one to three dot-separated numbers, each
//! one to three digits, and refuses anything else. Changing that shape would
//! strand every one of them on its current version, so a different shape must
//! use a new key.

// Ungated so the pure logic is unit-tested on every target; off macOS only
// `refuse_if_below_macos_floor` is reached, and it reads nothing here.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

/// A macOS version as `(major, minor, patch)`. Missing components are zero, so
/// `13.5` and `13.5.0` compare equal.
pub type OsVersion = (u32, u32, u32);

/// Why an update was refused. `floor` is `None` when the manifest's value
/// could not be read; `running` is `None` when the Mac's version could not be.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub floor: Option<OsVersion>,
    pub running: Option<OsVersion>,
}

/// The manifest key. Shared with the release workflow's stamp step by name.
pub const MANIFEST_KEY: &str = "minimum_macos";

/// Parse a floor string: one to three dot-separated components, each one to
/// three ASCII digits. The digit bound is the release workflow's too
/// (`stamp-release-manifest`), so a value it accepts always parses here.
pub fn parse(s: &str) -> Option<OsVersion> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() > 3 {
        return None;
    }
    let mut out = [0u32; 3];
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        out[i] = part.parse().ok()?;
    }
    Some((out[0], out[1], out[2]))
}

/// `Some` when the update must not be installed on a Mac running `running`.
/// An absent or JSON-null `minimum_macos` allows the update: every release
/// before the floor was stamped carries no such key.
pub fn refusal(raw_json: &serde_json::Value, running: Option<OsVersion>) -> Option<Refusal> {
    let field = match raw_json.get(MANIFEST_KEY) {
        None | Some(serde_json::Value::Null) => return None,
        Some(v) => v,
    };
    let floor = field.as_str().and_then(parse);
    match (floor, running) {
        (Some(f), Some(r)) if r >= f => None,
        _ => Some(Refusal { floor, running }),
    }
}

/// The Mac's own version, from `NSProcessInfo.operatingSystemVersion`. A
/// binary linked against an old SDK can be told `10.16` in place of 11 or
/// later; that can only cause a wrong refusal, never a wrong install.
#[cfg(target_os = "macos")]
pub fn running_macos_version() -> Option<OsVersion> {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    let part = |n: isize| u32::try_from(n).ok();
    Some((
        part(v.majorVersion)?,
        part(v.minorVersion)?,
        part(v.patchVersion)?,
    ))
}

fn show(v: OsVersion) -> String {
    match v {
        (major, minor, 0) => format!("{major}.{minor}"),
        (major, minor, patch) => format!("{major}.{minor}.{patch}"),
    }
}

/// A version for the log line the smoke checklist greps: `13.5`, or
/// `unreadable` where the manifest's or the Mac's value could not be read.
fn show_or_unreadable(v: Option<OsVersion>) -> String {
    v.map_or_else(|| "unreadable".to_string(), show)
}

/// `(title, body)` for the refusal dialog -- pure, so `cargo test` reaches it.
///
/// Never "up to date" (there IS a newer release) and never the network-error
/// dialog's "check your internet connection" (nothing failed). macOS 12 and
/// earlier call the settings app System Preferences, and some of those Macs
/// cannot run the floor at all, so the copy says "if this Mac can".
pub fn copy(refusal: &Refusal, new_version: &str, current_version: &str) -> (&'static str, String) {
    let title = "Update Needs a Newer macOS";
    let keep = format!(
        "Tandem v{current_version} keeps working on this Mac, but it can't update to v{new_version}."
    );
    let body = match (refusal.floor, refusal.running) {
        (Some(floor), Some(running)) => {
            let app = if running.0 <= 12 {
                "System Preferences"
            } else {
                "System Settings"
            };
            let (floor, running) = (show(floor), show(running));
            format!(
                "Tandem v{new_version} needs macOS {floor} or later, and this Mac runs macOS \
                 {running}.\n\n\
                 {keep}\n\n\
                 If this Mac can run macOS {floor}, updating it ({app} -> Software Update) lets \
                 Tandem update again."
            )
        }
        (Some(floor), None) => {
            let floor = show(floor);
            format!(
                "Tandem v{new_version} needs macOS {floor} or later, and Tandem couldn't read this \
                 Mac's macOS version, so it didn't install the update.\n\n{keep}"
            )
        }
        (None, _) => format!(
            "The update to Tandem v{new_version} names a minimum macOS version that this copy of \
             Tandem can't read, so it didn't install the update.\n\n{keep}"
        ),
    };
    (title, body)
}

/// The guard itself, shared by both install paths in `lib.rs` so they cannot
/// drift apart. `true` means the update was refused and must not be
/// installed; `show_dialog` tells the user why. macOS only: the floor is
/// a macOS fact, and on any other OS the stamped `minimum_macos` is ignored --
/// reading it there would refuse every Windows and Linux update, since there is
/// no macOS version to compare.
pub fn refuse_if_below_macos_floor(
    app: &tauri::AppHandle,
    update: &tauri_plugin_updater::Update,
    show_dialog: bool,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        if let Some(refusal) = refusal(&update.raw_json, running_macos_version()) {
            log::warn!(
                "Update v{} refused: it needs macOS {} and this Mac runs {}",
                update.version,
                show_or_unreadable(refusal.floor),
                show_or_unreadable(refusal.running)
            );
            if show_dialog {
                let (title, message) = copy(&refusal, &update.version, &update.current_version);
                crate::update_dialogs::show_update_below_floor_dialog(app, title, message);
            }
            crate::available_update::forget();
            return true;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, update, show_dialog);
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest(floor: serde_json::Value) -> serde_json::Value {
        json!({ "version": "9.9.9", "platforms": {}, "minimum_macos": floor })
    }

    #[test]
    fn the_log_line_reads_like_a_version() {
        assert_eq!(show_or_unreadable(Some((13, 5, 0))), "13.5");
        assert_eq!(show_or_unreadable(Some((12, 7, 6))), "12.7.6");
        assert_eq!(show_or_unreadable(None), "unreadable");
    }

    #[test]
    fn parses_one_to_three_components() {
        assert_eq!(parse("13"), Some((13, 0, 0)));
        assert_eq!(parse("13.5"), Some((13, 5, 0)));
        assert_eq!(parse("10.15.7"), Some((10, 15, 7)));
    }

    #[test]
    fn rejects_anything_else() {
        for bad in [
            "", ".", "13.", ".5", "13.x", "1.2.3.4", "-1", "+13", " 13.5", "13.5 ", "1000",
            "13.0005", "13,5", "13..5",
        ] {
            assert_eq!(parse(bad), None, "{bad:?} must not parse");
        }
    }

    #[test]
    fn an_absent_or_null_field_allows_the_update() {
        assert_eq!(
            refusal(&json!({ "version": "1.0.0" }), Some((12, 7, 6))),
            None
        );
        assert_eq!(refusal(&manifest(json!(null)), Some((12, 7, 6))), None);
        // No field and an unreadable OS version still allows: there is nothing to enforce.
        assert_eq!(refusal(&json!({ "version": "1.0.0" }), None), None);
    }

    #[test]
    fn allows_at_or_above_the_floor() {
        let m = manifest(json!("13.5"));
        assert_eq!(refusal(&m, Some((13, 5, 0))), None);
        assert_eq!(refusal(&m, Some((13, 6, 1))), None);
        assert_eq!(refusal(&m, Some((26, 1, 0))), None);
    }

    #[test]
    fn refuses_below_the_floor() {
        let m = manifest(json!("13.5"));
        for running in [(13, 4, 1), (13, 0, 0), (12, 7, 6), (11, 7, 10)] {
            assert_eq!(
                refusal(&m, Some(running)),
                Some(Refusal {
                    floor: Some((13, 5, 0)),
                    running: Some(running)
                }),
            );
        }
    }

    #[test]
    fn fails_closed_on_an_unreadable_floor_or_os_version() {
        for bad in [
            json!("13.x"),
            json!(13.5),
            json!(""),
            json!(["13.5"]),
            json!("1000.0"),
        ] {
            assert_eq!(
                refusal(&manifest(bad.clone()), Some((26, 0, 0))),
                Some(Refusal {
                    floor: None,
                    running: Some((26, 0, 0))
                }),
                "{bad} must refuse",
            );
        }
        assert_eq!(
            refusal(&manifest(json!("13.5")), None),
            Some(Refusal {
                floor: Some((13, 5, 0)),
                running: None
            }),
        );
    }

    #[test]
    fn the_copy_names_both_versions_and_the_right_settings_app() {
        let (title, body) = copy(
            &Refusal {
                floor: Some((13, 5, 0)),
                running: Some((12, 7, 6)),
            },
            "0.40.0",
            "0.39.0",
        );
        assert_eq!(title, "Update Needs a Newer macOS");
        assert!(body.contains("macOS 13.5 or later"), "{body}");
        assert!(body.contains("macOS 12.7.6"), "{body}");
        assert!(body.contains("System Preferences"), "{body}");
        assert!(body.contains("Tandem v0.39.0 keeps working"), "{body}");
        assert!(body.contains("If this Mac can run macOS 13.5"), "{body}");

        let (_, body) = copy(
            &Refusal {
                floor: Some((14, 0, 0)),
                running: Some((13, 4, 1)),
            },
            "0.40.0",
            "0.39.0",
        );
        assert!(body.contains("System Settings"), "{body}");
    }

    #[test]
    fn the_copy_never_invents_a_version_it_could_not_read() {
        for r in [
            Refusal {
                floor: Some((13, 5, 0)),
                running: None,
            },
            Refusal {
                floor: None,
                running: Some((12, 0, 0)),
            },
        ] {
            let (_, body) = copy(&r, "0.40.0", "0.39.0");
            assert!(!body.contains("this Mac runs macOS"), "{body}");
            assert!(!body.to_lowercase().contains("up to date"), "{body}");
            assert!(!body.contains("internet connection"), "{body}");
            assert!(body.contains("Tandem v0.39.0 keeps working"), "{body}");
        }
    }

    /// The real API on a real Mac: `rust-test (macos-latest)` runs this.
    #[cfg(target_os = "macos")]
    #[test]
    fn reads_the_running_macos_and_the_guard_acts_on_it() {
        let running = running_macos_version().expect("NSProcessInfo must report a version");
        assert!(running.0 >= 11, "implausible macOS version {running:?}");
        assert!(refusal(&manifest(json!("99.0")), Some(running)).is_some());
        assert_eq!(refusal(&manifest(json!("1.0")), Some(running)), None);
    }

    /// Both install paths must run the guard between `.check()` and
    /// `perform_install(`, on the `Update` they install. Neither an `AppHandle`
    /// nor an `Update` is constructible here, so the check is structural, as in
    /// `lib.rs`'s `install_order_tests`.
    #[test]
    fn both_install_paths_consult_the_guard_before_installing() {
        let src = include_str!("lib.rs");
        for (start_marker, label) in [
            ("async fn check_for_update(", "check_for_update"),
            ("async fn install_update(", "install_update"),
        ] {
            let start = src
                .find(start_marker)
                .unwrap_or_else(|| panic!("{label} must exist"));
            let rest = &src[start..];
            let end = rest
                .find("\n}\n")
                .unwrap_or_else(|| panic!("{label} must be delimited"));
            let body = &rest[..end];
            let check = body
                .find(".check()")
                .unwrap_or_else(|| panic!("{label} must call updater.check()"));
            let guard = body
                .find("refuse_if_below_macos_floor(")
                .unwrap_or_else(|| panic!("{label} must consult the macOS floor guard"));
            let install = body
                .find("perform_install(")
                .unwrap_or_else(|| panic!("{label} must call perform_install"));
            assert!(
                check < guard && guard < install,
                "{label}: the guard must sit between .check() and perform_install("
            );
        }
        // And nothing else in lib.rs reaches the install: the two guarded
        // functions are `perform_install`'s only callers. (A call statement is
        // the line's first token; the definition and the needles in tests are not.)
        let callers = src
            .lines()
            .filter(|l| l.trim_start().starts_with("perform_install("))
            .count();
        assert_eq!(callers, 2, "perform_install must have exactly two callers");
    }
}
