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

/// Where a package manager keeps its sources, the address ours names, and what the
/// user types. Each refreshes first: dnf and zypper can otherwise be days behind.
/// Any file there counts, because people name them as they like: our setup writes
/// `tandem.sources` or `tandem.repo`, and `zypper addrepo` takes the name it is given.
struct PackageManager {
    sources: &'static [&'static str],
    address: &'static str,
    command: &'static str,
}
const APT: PackageManager = PackageManager {
    sources: &["etc/apt/sources.list.d", "etc/apt/sources.list"],
    address: "tandem.ink/linux/apt",
    command: "sudo apt update && sudo apt install --only-upgrade tandem",
};
const DNF: PackageManager = PackageManager {
    sources: &["etc/yum.repos.d"],
    address: "tandem.ink/linux/rpm",
    command: "sudo dnf upgrade --refresh tandem",
};
const ZYPPER: PackageManager = PackageManager {
    sources: &["etc/zypp/repos.d"],
    address: "tandem.ink/linux/rpm",
    command: "sudo zypper refresh && sudo zypper update tandem",
};

/// How the user updates Tandem themselves.
#[derive(Debug, PartialEq)]
pub(crate) struct ByHand {
    /// None when the package manager is not one of the three above.
    pub(crate) command: Option<&'static str>,
}

/// Whether one entry names `address` and is on. `Enabled: no` in a .sources file
/// and `enabled=0` in a .repo file switch it off; it is on when it doesn't say.
/// An indented line goes on with the field above it.
fn entry_is_on(entry: &[&str], address: &str) -> bool {
    let mut names_us = false;
    let mut key = String::new();
    for line in entry {
        let value = if line.starts_with([' ', '\t']) {
            *line
        } else if let Some((name, value)) = line.split_once([':', '=']) {
            key = name.trim().to_ascii_lowercase();
            value
        } else {
            continue;
        };
        match key.as_str() {
            "enabled" => {
                let value = value.trim().to_ascii_lowercase();
                if ["no", "false", "0", "off", "without", "disable"].contains(&value.as_str()) {
                    return false;
                }
            }
            "uris" | "baseurl" => names_us |= names(value, address),
            _ => {}
        }
    }
    names_us
}

/// Whether a word of `text` is `address` or something below it, over http or https.
fn names(text: &str, address: &str) -> bool {
    text.split_whitespace().any(|word| {
        let rest = word.split_once("://").and_then(|(_, place)| place.strip_prefix(address));
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// Whether a source of ours in this file is on. A file can hold several entries: a
/// .repo file's start with a `[name]`, a .sources file's are blank lines apart, and
/// in a .list file each line is one. A line that starts with `#` says nothing.
fn is_switched_on(file: &Path, address: &str) -> bool {
    let kind = file.extension().and_then(|ext| ext.to_str());
    if !matches!(kind, Some("sources" | "list" | "repo")) {
        return false; // apt, dnf and zypper don't read it either
    }
    let Ok(text) = std::fs::read_to_string(file) else { return false };
    let lines: Vec<&str> = text.lines().map(str::trim_end).filter(|l| !l.trim_start().starts_with('#')).collect();
    match kind {
        Some("list") => lines.iter().any(|l| l.split_whitespace().next() == Some("deb") && names(l, address)),
        Some("sources") => lines.split(|l| l.is_empty()).any(|e| entry_is_on(e, address)),
        _ => lines.split(|l| l.starts_with('[')).any(|e| entry_is_on(e, address)),
    }
}

impl PackageManager {
    fn has_our_source(&self, root: &Path) -> bool {
        self.sources.iter().map(|source| root.join(source)).any(|path| {
            match std::fs::read_dir(&path) {
                Ok(dir) => dir.flatten().any(|file| is_switched_on(&file.path(), self.address)),
                Err(_) => is_switched_on(&path, self.address),
            }
        })
    }
}

fn by_hand_at(root: &Path, resources: Option<&Path>, bundle: Option<&BundleType>) -> Option<ByHand> {
    if resources.is_some_and(|dir| dir.join(MARKER).is_file()) {
        return Some(ByHand { command: None });
    }
    // Not for an AppImage on a computer that has the repository as well.
    let candidates: &[PackageManager] = match bundle? {
        BundleType::Deb => &[APT],
        BundleType::Rpm => &[DNF, ZYPPER],
        _ => return None,
    };
    let manager = candidates.iter().find(|manager| manager.has_our_source(root))?;
    Some(ByHand { command: Some(manager.command) })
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
    const APT_FILE: &str = "etc/apt/sources.list.d/tandem.sources";
    const DNF_FILE: &str = "etc/yum.repos.d/tandem.repo";
    const LINE: &str = "deb [signed-by=/etc/apt/keyrings/tandem.asc] https://tandem.ink/linux/apt/ stable main\n";

    #[test]
    fn each_package_manager_gets_its_own_command_whatever_the_file_is_called() {
        for (file, text, bundle, expected) in [
            (APT_FILE, SOURCES, BundleType::Deb, APT.command),
            ("etc/apt/sources.list.d/mine.list", LINE, BundleType::Deb, APT.command),
            ("etc/apt/sources.list", LINE, BundleType::Deb, APT.command),
            (DNF_FILE, REPO, BundleType::Rpm, DNF.command),
            ("etc/zypp/repos.d/my-alias.repo", REPO, BundleType::Rpm, ZYPPER.command),
        ] {
            assert_eq!(command(with(file, text, Some(bundle))), Some(expected), "{file}");
        }
    }

    #[test]
    fn our_address_counts_however_it_is_written() {
        for (file, text, bundle) in [
            (DNF_FILE, REPO.replace("/rpm", "/rpm/$basearch"), BundleType::Rpm),
            (DNF_FILE, REPO.replace("https", "http"), BundleType::Rpm),
            (APT_FILE, SOURCES.replace("URIs: ", "URIs:\n https://example.com\n# ours\n\t"), BundleType::Deb),
            ("etc/apt/sources.list", LINE.replace("deb [", "  deb\t["), BundleType::Deb),
        ] {
            assert!(with(file, &text, Some(bundle)).is_some(), "{text}");
        }
        for other in ["/linux/apt-old", "/linux"] {
            let text = SOURCES.replace("/linux/apt", other);
            assert_eq!(with(APT_FILE, &text, Some(BundleType::Deb)), None, "{text}");
        }
        let text = SOURCES.replace("Signed-By:", "Signed-By:\n");
        assert!(with(APT_FILE, &text, Some(BundleType::Deb)).is_some());
    }

    #[test]
    fn a_source_that_is_off_or_not_ours_does_not_count() {
        let apt = |file: &str, text: &str| with(file, text, Some(BundleType::Deb));
        for text in [
            format!("Enabled: no\n{SOURCES}"),
            format!("{SOURCES}enabled: False\n"),
            SOURCES.replace("URIs", "#URIs"),
            SOURCES.replace("tandem.ink", "example.com"),
            String::new(),
        ] {
            assert_eq!(apt(APT_FILE, &text), None, "{text}");
        }
        assert!(apt(APT_FILE, &format!("#Enabled: no\nEnabled: yes\n{SOURCES}")).is_some());
        assert_eq!(apt("etc/apt/sources.list.d/tandem.list", &format!("# {LINE}")), None);
        // Ubuntu leaves such copies behind when it upgrades itself.
        assert_eq!(apt("etc/apt/sources.list.d/tandem.sources.save", SOURCES), None);
        let repo_off = REPO.replace("enabled=1", "enabled = 0");
        assert_eq!(with(DNF_FILE, &repo_off, Some(BundleType::Rpm)), None);
    }

    #[test]
    fn another_entry_in_the_file_says_nothing_about_ours() {
        let other = "[tandem-source]\nbaseurl=https://example.com\n\nenabled=0\n";
        for text in [format!("{REPO}\n{other}"), format!("{other}\n{REPO}")] {
            assert!(with(DNF_FILE, &text, Some(BundleType::Rpm)).is_some(), "{text}");
        }
        let off = REPO.replace("enabled=1", "\nenabled=0");
        let on = other.replace("enabled=0", "enabled=1");
        assert_eq!(with(DNF_FILE, &format!("{off}{on}"), Some(BundleType::Rpm)), None);
        let other = "Types: deb\nURIs: https://example.com\nEnabled: no\n";
        assert!(with(APT_FILE, &format!("{other}\n{SOURCES}"), Some(BundleType::Deb)).is_some());
    }

    #[test]
    fn only_the_package_that_the_source_is_for() {
        for bundle in [Some(BundleType::AppImage), Some(BundleType::Rpm), None] {
            assert_eq!(with(APT_FILE, SOURCES, bundle), None);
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
