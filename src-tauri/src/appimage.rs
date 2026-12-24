//! Settings only the Linux AppImage needs.

use std::ffi::OsString;
use std::path::PathBuf;

/// Give the AppImage's GStreamer its own registry file (#2575).
///
/// The AppImage carries its own sound plugins at a mount path that changes on
/// every launch. GStreamer's default registry (`~/.cache/gstreamer-1.0/`) is
/// shared by every program of the user's, so each Tandem start would rewrite it
/// with paths that are gone at the next one, and make the others scan again.
///
/// Called before anything starts a thread or a process: the WebView's process
/// reads it from the environment it inherits.
pub(crate) fn use_own_gstreamer_registry() {
    if let Some(path) = registry_path(
        std::env::var_os("APPDIR"),
        std::env::var_os("GST_REGISTRY"),
        dirs::cache_dir(),
    ) {
        std::env::set_var("GST_REGISTRY", path);
    }
}

/// `None` leaves the environment alone: not an AppImage, or the user chose one.
fn registry_path(
    app_dir: Option<OsString>,
    chosen: Option<OsString>,
    cache_dir: Option<PathBuf>,
) -> Option<PathBuf> {
    if app_dir.is_none() || chosen.is_some() {
        return None;
    }
    Some(cache_dir?.join("com.tandem.editor").join("gstreamer-registry.bin"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_appimage_without_a_chosen_registry_gets_its_own() {
        let mount = || Some(OsString::from("/tmp/.mount_TandemAbc"));
        let cache = || Some(PathBuf::from("/home/bo/.cache"));
        assert_eq!(
            registry_path(mount(), None, cache()),
            Some(PathBuf::from(
                "/home/bo/.cache/com.tandem.editor/gstreamer-registry.bin"
            ))
        );
        assert_eq!(registry_path(None, None, cache()), None);
        assert_eq!(registry_path(mount(), Some("/x".into()), cache()), None);
        assert_eq!(registry_path(mount(), None, None), None);
    }
}
