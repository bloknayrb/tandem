Loaded when Claude reads or writes a file under `src-tauri/`. Cross-cutting rules stay in the root
[CLAUDE.md](../CLAUDE.md); mechanism and evidence live in [docs/gotchas.md](../docs/gotchas.md).

## Desktop app

`npm run dev:tauri` / `npm run build:tauri` (they fetch the node sidecar and build the reaper before `npx tauri`). Plugin-registration order, the
titlebar hit-test and the devtools/log exclusion all bite silently and are in
[docs/gotchas.md](../docs/gotchas.md#desktop--tauri); architecture is in
[docs/architecture.md](../docs/architecture.md).

- **Use the `TAURI_HOSTNAME` constant, never a raw `"tauri.localhost"`.** The WebView origin is `http://tauri.localhost` (Linux uses `tauri://localhost`), and it must match across CORS, the `apiMiddleware` Host check and Hocuspocus origin validation — three places a non-Tauri change can break.
- **Call `strip_win_prefix()` on every path** before passing it to the sidecar: Tauri path APIs return the `\\?\` extended-length prefix on Windows.
- **Start-at-login is opt-in and desktop-only.** The `LAUNCHER_DEFERRED` latch is **re-read on every sidecar spawn**, not captured — a snapshot would permanently re-defer after any crash-restart. The single release point is `note_user_presence`, reached through `show_main_window_for_user` — **never** the mechanical `show_main_window`, which `setup()` also calls at boot with nobody watching. A new user-intent entry point (tray item, notification click) must call the `_for_user` variant or a hidden autostart launch never starts Claude. **No `tandem:settings` field; don't add one.**
- **OS file-association cold start**: argv and the macOS `RunEvent::Opened` path share one validator, `validate_open_candidate`, so an invariant added there covers both. It must refuse UNC **before** any filesystem call — `is_file()` on a network path performs the SMB handshake the check exists to prevent — and scan the *resolved absolute* path for an NTFS ADS colon. **Rejection delivery is two-surfaced and the buffer is the load-bearing half**: the reason code is buffered unconditionally and drained by `get_startup_rejection()`; the event is a payload-free nudge, never the carrier.
- **`cargo test` requires GTK libs plus both sidecar stubs, and the pre-push hook runs it** — a fresh clone cannot push until they exist. Keep the stub list synced with `bundle.resources`, not with `dist/`. **`libxdo-dev` is required to link and is easy to miss**: it fails as a bare `rust-lld: unable to find library -lxdo`, thousands of lines into linker output. Setup recipe: [docs/gotchas.md](../docs/gotchas.md#testing--e2e).
- **The update endpoint's `.endpoints()` replaces the manifest list rather than falling back**, so a missing entitlement makes the app say "You're up to date" forever, silently ([infra/CLAUDE.md](../infra/CLAUDE.md)).
- **The licence flip has a half here:** `LICENSE_UPDATE_ENDPOINT` in `src/lib.rs`, pinned with `tsup.config.ts` by `tests/docs/license-flip-consts.test.ts`. The `Public` update route still serves every trialing device, so keep it working ([src/server/CLAUDE.md](../src/server/CLAUDE.md#licence)).

## Accepted security findings

What Bryan accepted and what would undo it. If your change meets a condition below, stop and reopen the
finding in [docs/security.md](../docs/security.md#open-findings), which has the full entry. A `fixed, unverified`
one still owes a check.

- #2161 an opted-in desktop crash report's native-crash minidump is scrubbed only in part (accepted by Bryan 2026-11-24: its environment, command line and open-file paths are zeroed, including the copies on the stack, and a dump that cannot be parsed is dropped, while raw thread stacks, a bare value copied without its `KEY=`, entries under 8 bytes and full module and mapped-file paths still leave, only to the operator's own DSN; real crashes checked 2026-12-24 on Linux and Windows, macOS unchecked; void if crash reporting stops being opt-in, the scrub stops dropping a dump it cannot parse, a stream it zeroes no longer is, the sidecar or WebView sends minidumps, or `minidump-writer` moves off 0.12.0 unchecked).
- #2410 also binds here (full bound in [src/CLAUDE.md](../src/CLAUDE.md)): void if a shipped launcher passes the E2E harness argument (named there), `src/sidecar.rs` takes that signal from the environment, or a desktop command changes the local-model settings or can write a `.json` of any of their three names into app data (`src/comments_export.rs` refuses it).
- #2855 a PDF export's bytes reach the PDF viewer unparsed, and `src/comments_export.rs` holds two of its bounds (void if the save dialog is skipped, or the internet zone mark stops being copied to the PDF).
