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
 *
 * A new MAJOR also needs its macOS floor (`NODE_MIN_MACOS` and
 * `tests/scripts/macos-floor-wiring.test.ts`), the shared libraries its Linux
 * binary needs (`tests/build/linux-runtime-deps.test.ts`), and CI's
 * `node-version` (`tests/scripts/node-ci-lines-wiring.test.ts`).
 */

/** Pinned Node.js version for the bundled sidecar. Verified against nodejs.org's release index. */
export const DEFAULT_NODE_VERSION = "26.15.1";

/**
 * The oldest macOS that `DEFAULT_NODE_VERSION`'s official darwin binaries run
 * on, from that line's `BUILDING.md` "Platform list" (22.x: 11.0; 24.x and
 * 26.x: 13.5). `tauri.conf.json`'s `bundle.macOS.minimumSystemVersion` must be
 * at least this: it is what macOS checks at launch, and the release workflow
 * stamps it into `latest.json` as `minimum_macos`, which the updater's floor
 * guard reads (#2687). `tests/scripts/macos-floor-wiring.test.ts` holds both.
 */
export const NODE_MIN_MACOS = "13.5";

/**
 * SHA-256 of each release archive for `DEFAULT_NODE_VERSION`, keyed by Rust
 * target triple. Taken from the official SHASUMS256.txt on 2026-12-22; its signature
 * (`SHASUMS256.txt.sig`) verified against releaser key
 * 890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4 from nodejs/release-keys.
 */
export const NODE_ARCHIVE_SHA256 = {
  "x86_64-pc-windows-msvc": "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e",
  "aarch64-pc-windows-msvc": "41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a",
  "x86_64-apple-darwin": "e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32",
  "aarch64-apple-darwin": "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515",
  "x86_64-unknown-linux-gnu": "1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd",
  "aarch64-unknown-linux-gnu": "445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5",
};
