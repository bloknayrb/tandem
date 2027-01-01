//! Whether the system's package manager looks after this copy of Tandem.
//!
//! It does when Tandem's own apt, dnf or zypper repository is set up and switched
//! on, or when the package says so itself with a [`MARKER`] file (AUR, Nix). The
//! app then tells the user how to update and never installs over the package
//! manager: `update_window::claim_install` refuses, which every install goes through.
//!
//! A source that is there but switched off does not count. Ubuntu switches other
//! people's sources off when it upgrades itself, and "update with apt" would then
//! mean no updates at all.

use std::path::Path;

use tauri::utils::platform::bundle_type;
use tauri::utils::config::BundleType;
use tauri::Manager;

/// In the app's resource folder. Only whether it is there counts, never its text.
const MARKER: &str = "package-manager";

/// The file each package manager reads, the address it must name, and what the
/// user types. Each refreshes first: dnf and zypper can otherwise be days behind.
const APT: (&str, &str, &str) = (
    "etc/apt/sources.list.d/tandem.sources",
    "https://tandem.ink/linux/apt",
    "sudo apt update && sudo apt install --only-upgrade tandem",
);
const DNF: (&str, &str, &str) = (
    "etc/yum.repos.d/tandem.repo",
    "https://tandem.ink/linux/rpm",
    "sudo dnf upgrade --refresh tandem",
);
const ZYPPER: (&str, &str, &str) = (
    "etc/zypp/repos.d/tandem.repo",
    "https://tandem.ink/linux/rpm",
    "sudo zypper refresh && sudo zypper update tandem",
);

/// How the user updates Tandem themselves.
#[derive(Debug, PartialEq)]
pub(crate) struct ByHand {
    /// None when the package manager is not one of the three above.
    pub(crate) command: Option<&'static str>,
}

/// `Enabled: no` in a .sources file, `enabled=0` in a .repo file. Both are on
/// when they don't say. A line that starts with `#` says nothing.
fn is_switched_on(source: &str, address: &str) -> bool {
    let mut names_us = false;
    for line in source.lines().map(str::trim).filter(|l| !l.starts_with('#')) {
        let Some((key, value)) = line.split_once([':', '=']) else { continue };
        let value = value.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            "enabled" => {
                let value = value.to_ascii_lowercase();
                if ["no", "false", "0", "off", "without", "disable"].contains(&value.as_str()) {
                    return false;
                }
            }
            "uris" | "baseurl" => names_us |= value.trim_end_matches('/') == address,
            _ => {}
        }
    }
    names_us
}

fn by_hand_at(root: &Path, resources: Option<&Path>, bundle: Option<&BundleType>) -> Option<ByHand> {
    if resources.is_some_and(|dir| dir.join(MARKER).is_file()) {
        return Some(ByHand { command: None });
    }
    // Not for an AppImage on a computer that has the repository as well.
    let candidates: &[_] = match bundle? {
        BundleType::Deb => &[APT],
        BundleType::Rpm => &[DNF, ZYPPER],
        _ => return None,
    };
    candidates
        .iter()
        .find(|(file, address, _)| {
            std::fs::read_to_string(root.join(file)).is_ok_and(|text| is_switched_on(&text, address))
        })
        .map(|(_, _, command)| ByHand { command: Some(command) })
}

/// None when the app updates itself. Read afresh each time: the user can add or
/// remove the repository while Tandem runs.
pub(crate) fn by_hand(app: &tauri::AppHandle) -> Option<ByHand> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let resources = app.path().resource_dir().ok();
    by_hand_at(Path::new("/"), resources.as_deref(), bundle_type().as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCES: &str = "Types: deb\nURIs: https://tandem.ink/linux/apt\nSuites: stable\n\
        Components: main\nSigned-By: /etc/apt/keyrings/tandem.asc\n";
    const REPO: &str = "[tandem]\nname=Tandem\nbaseurl=https://tandem.ink/linux/rpm\nenabled=1\n";

    /// What the app says with `text` in `file` under an otherwise empty root.
    fn with(file: &str, text: &str, bundle: Option<BundleType>) -> Option<ByHand> {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        by_hand_at(root.path(), Some(root.path()), bundle.as_ref())
    }
    fn command(found: Option<ByHand>) -> Option<&'static str> {
        found.and_then(|f| f.command)
    }

    #[test]
    fn each_package_manager_gets_its_own_command() {
        for ((file, _, expected), text, bundle) in [
            (APT, SOURCES, BundleType::Deb),
            (DNF, REPO, BundleType::Rpm),
            (ZYPPER, REPO, BundleType::Rpm),
        ] {
            assert_eq!(command(with(file, text, Some(bundle))), Some(expected));
        }
    }

    #[test]
    fn a_source_that_is_off_or_not_ours_does_not_count() {
        let off = |text: &str| with(APT.0, text, Some(BundleType::Deb));
        for text in [
            format!("Enabled: no\n{SOURCES}"),
            format!("{SOURCES}enabled: False\n"),
            SOURCES.replace("URIs", "#URIs"),
            SOURCES.replace("tandem.ink", "example.com"),
            String::new(),
        ] {
            assert_eq!(off(&text), None, "{text}");
        }
        assert!(off(&format!("#Enabled: no\nEnabled: yes\n{SOURCES}")).is_some());
        let repo_off = REPO.replace("enabled=1", "enabled = 0");
        assert_eq!(with(DNF.0, &repo_off, Some(BundleType::Rpm)), None);
    }

    #[test]
    fn only_the_package_that_the_source_is_for() {
        for bundle in [Some(BundleType::AppImage), Some(BundleType::Rpm), None] {
            assert_eq!(with(APT.0, SOURCES, bundle), None);
        }
    }

    #[test]
    fn a_package_can_say_so_itself() {
        // The AUR package is made from the .deb, so the binary says "deb" there.
        for bundle in [Some(BundleType::Deb), None] {
            assert_eq!(with(MARKER, "", bundle), Some(ByHand { command: None }));
        }
    }
}
