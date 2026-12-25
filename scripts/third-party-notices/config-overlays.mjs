/**
 * What a Tauri config overlay may set without the third-party notices knowing.
 *
 * Tauri merges tauri.<platform>.conf.json and every `--config` (which it hands
 * to the before-build command as TAURI_CONFIG) over tauri.conf.json. The notices
 * read only tauri.conf.json, so an overlay could ship files or crate features
 * they never name. Each setting listed here either ships nothing or ships
 * something the notices already state; everything else is refused.
 */
const COVERED = [
  // An editor hint, not a setting.
  /^\$schema$/,
  // The GStreamer plugins in the Linux AppImage (#2575), named in the desktop
  // notices' text.
  /^bundle\.linux\.appimage\.bundleMediaFramework$/,
  // Whether signed update files are written beside the installers.
  /^bundle\.createUpdaterArtifacts$/,
];

/**
 * A Debian package's copyright file, put where it already was. The source is
 * checked too, or an overlay could ship any file under that name.
 */
const COPYRIGHT_FILE = /^\/usr\/share\/doc\/[\w.+-]+\/copyright$/;

function isCopyrightFile(at, source) {
  return COPYRIGHT_FILE.test(source) && at === `bundle.linux.appimage.files.${source}`;
}

/** The settings in `overlay` (a parsed config) that the notices would miss, as dotted paths. */
export function uncoveredOverlaySettings(overlay) {
  const found = [];
  const walk = (value, at) => {
    if (value !== null && typeof value === "object" && Object.keys(value).length > 0) {
      for (const [key, inner] of Object.entries(value)) walk(inner, at ? `${at}.${key}` : key);
    } else if (!COVERED.some((pattern) => pattern.test(at)) && !isCopyrightFile(at, value)) {
      found.push(at);
    }
  };
  walk(overlay, "");
  return found;
}
