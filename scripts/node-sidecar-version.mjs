/**
 * The Node.js runtime bundled as the Tauri sidecar: which version, and the
 * hashes that prove the download is that version.
 *
 * **Why this is its own module.** `download-node-sidecar.mjs` runs its work at
 * the top level — importing it spawns `rustc -vV`, can `process.exit(0)`, and
 * reaches a top-level `await download(...)`. Anything that needs to *read* the
 * pinned version (the CI drift check, its wiring test) therefore cannot import
 * it from there without triggering a real download.
 *
 * **Why the hashes live here (#1747).** `verifyChecksum` in the downloader
 * fetches `SHASUMS256.txt` from nodejs.org — the same host, same TLS session
 * class and same CDN as the tarball itself, with no check of
 * `SHASUMS256.txt.sig` against Node's release signing keys. Anything able to
 * serve a malicious tarball can serve the matching hash, so that check detects
 * transport corruption and truncated downloads and nothing else. It is worth
 * keeping and it is not an integrity control. These committed hashes are: they
 * change only in a reviewed commit, and they sit beside the version so that
 * bumping one without the other is a visible omission rather than a silent one.
 *
 * When bumping: change `DEFAULT_NODE_VERSION`, then replace every entry below
 * with the values from `https://nodejs.org/dist/v<version>/SHASUMS256.txt`.
 * `tests/scripts/node-sidecar-pin-wiring.test.ts` asserts the key set matches
 * the downloader's `TRIPLE_MAP`, so a dropped entry fails `check` rather than
 * surfacing on someone's first real download.
 */

/** Pinned Node.js version for the bundled sidecar. Verified against nodejs.org's release index. */
export const DEFAULT_NODE_VERSION = "22.24.0";

/**
 * The oldest macOS that `DEFAULT_NODE_VERSION`'s official darwin binaries run
 * on, from that line's `BUILDING.md` "Platform list" (22.x: 11.0; 24.x and
 * 26.x: 13.5). `tauri.conf.json`'s `bundle.macOS.minimumSystemVersion` must be
 * at least this: it is what macOS checks at launch, and the release workflow
 * stamps it into `latest.json` as `minimum_macos`, which the updater's floor
 * guard reads (#2687). `tests/scripts/macos-floor-wiring.test.ts` holds both.
 */
export const NODE_MIN_MACOS = "11.0";

/**
 * SHA-256 of each release archive for `DEFAULT_NODE_VERSION`, keyed by Rust
 * target triple. Taken from the official SHASUMS256.txt on 2026-12-09; its signature
 * (`SHASUMS256.txt.sig`) verified against releaser key
 * 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 from nodejs/release-keys.
 */
export const NODE_ARCHIVE_SHA256 = {
  "x86_64-pc-windows-msvc": "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366",
  "aarch64-pc-windows-msvc": "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61",
  "x86_64-apple-darwin": "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741",
  "aarch64-apple-darwin": "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b",
  "x86_64-unknown-linux-gnu": "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
  "aarch64-unknown-linux-gnu": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
};
