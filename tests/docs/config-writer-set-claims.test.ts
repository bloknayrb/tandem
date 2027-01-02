import { readdirSync, readFileSync, statSync } from "fs";
import { extname, join, relative, resolve } from "path";
import { describe, expect, it } from "vitest";
import { hasExtension } from "../helpers/source-extensions.js";

/**
 * Pins the scope of the config-mutation race accepted in
 * `docs/security.md#accepted-bounded--decided-not-fixed` (issue #1599).
 *
 * An accepted risk whose scope can widen silently is indistinguishable from
 * having missed the problem. The acceptance covers a specific set of
 * unsynchronized durable writers; this test derives that set **from source**
 * and fails when a site appears that nobody classified, so a new writer cannot
 * join the accepted set unnoticed.
 *
 * **Four surfaces, because three of them exist to cover the first one's blind
 * spots.** Two review rounds defeated earlier drafts four times — a write idiom
 * the regex did not know, a file outside the scan roots, a `.mts` file inside
 * one, and a `.mjs` file anywhere at all, which was invisible to every surface
 * at once because this file's own extension list gated the repo-wide walk too.
 * Each is closed below. The pattern is worth naming: every defeat was a scope
 * that looked total and was not.
 *
 * 1. **The writer set** (`WRITER_SITES`), scoped to `src/server/integrations/`
 *    and `src/cli/`. Derivation is by CALL-SITE COUNT, not by function name: a
 *    seventh `atomicWrite` inside `apply.ts` is a new writer and must fail,
 *    while a name-keyed check would see the same key and pass. `DURABLE_WRITE`
 *    covers plain `writeFile` as well as the atomic idioms — a bare
 *    `writeFile(configPath, …)` is a perfectly good unsynchronized writer, and
 *    a scan that knows only `atomicWrite`/`rename` cannot see one.
 * 2. **The extension sweep.** `sourceFiles` filters by a pinned extension
 *    list, so a source file using an unlisted extension inside a scanned
 *    directory was invisible to (1) — see the sweep's own test below for the
 *    concrete failure mode. It asserts that every extension actually present
 *    in the scan roots is either scanned or explicitly ignored, so a new file
 *    type cannot appear unnoticed. Same failure this repo hit in `typecheck:tests`.
 * 3. **The resource surfaces**, scoped to ALL of `src/`:
 *    - `CONFIG_API_REFERENCES` — every module reaching the config-mutation API
 *      or the config-path producers (the two ways to get one — see `CONFIG_API`
 *      below). (1) is directory-scoped by design, so a writer placed anywhere
 *      else in `src/` was invisible to it. Rather than pin every durable write
 *      in the repo (a list that churns with unrelated work and would be
 *      rubber-stamped), this pins who can reach the *resource* instead.
 *    - `DURABLE_WRITER_FILES` — every file in `src/` that durably writes at
 *      all, **and how many times**. This said the opposite until 2026-08-28:
 *      only the file set was pinned, on the reasoning that counts outside the
 *      scan roots would churn on unrelated work and get rubber-stamped.
 *
 *      That reasoning is not wrong, and the cost is accepted rather than
 *      denied — an unrelated PR adding a durable write to one of these files
 *      now has to update a number. What changed is the discovery of what
 *      presence-only cannot see: review of ADR-034 Unit 7c pointed out that a
 *      write ADDED to a file already on the list is invisible, because the file
 *      was always there. A refactor that moves a module is precisely where such
 *      a write can ride along, and "this move is a rename, not a change of set"
 *      was a claim no test in this repo could check. The churn is the price of
 *      that check, and the failure message names the two distinct causes so the
 *      update is a decision rather than a rubber stamp.
 *    - `TOKEN_FILE_REFERENCES` — the load-bearing invariant behind the
 *      acceptance: the server's accepted-token source is written independently
 *      of every config writer, which is what keeps a lost update from
 *      resurrecting a *live* credential rather than merely stranding a dead
 *      one. `token-store.ts` lives outside both directories in (1), so a
 *      directory-scoped check would be blind to this **by construction**.
 *
 * Derivation, not description: seeding any of these from `docs/security.md`
 * would only confirm the docs against themselves. See the header of
 * `tests/docs/loopback-gate-claims.test.ts` for the same rule.
 *
 * **Known limit, stated rather than papered over.** `stripComments` truncates a
 * line containing a regex literal with an unescaped `//` not preceded by `:`
 * (e.g. `/a\/\/b/`). No such literal exists in the scanned files today. If one
 * appears, the effect is an under-count — a false negative, not a false alarm —
 * so it fails toward hiding a writer. Prefer a character class over `//` in a
 * regex literal in these files.
 *
 * **What still gets through, stated rather than implied.** A durable write that
 * names none of the `DURABLE_WRITE` idioms — a raw `fd` from a native module, a
 * child process invoked to write the file — is invisible here. The idiom list has
 * already had to be widened twice, so treat it as a floor, not a proof.
 */

const ROOT = resolve(__dirname, "../..");

/** Scan roots for the writer set. Pinned so a silent narrowing fails. */
const SCAN_ROOTS = ["src/server/integrations", "src/cli"] as const;

/**
 * Source extensions the scan reads. `.svelte.ts` is covered by `.ts`.
 *
 * The JS family is here because a `.mjs` writer placed anywhere under `src/`
 * was once invisible to ALL FOUR surfaces at once — wrong directory for the
 * writer set, and filtered out of the repo-wide walk by this very list. Nothing
 * about these checks needs a TypeScript parse; they read source as text.
 */
const SCANNED_EXTENSIONS = [
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".svelte",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
] as const;

/**
 * Extensions that may appear under `src/` without being source. `.json` is
 * data (`src/cli/node-security-floors.json`, #2305) and cannot call a writer.
 */
const IGNORED_EXTENSIONS = [".md", ".css", ".json"] as const;

/**
 * Durable-write idioms. All are needed and none subsumes the others:
 * `apply.ts` commits through a module-private `atomicWrite` helper,
 * `uninstall-scrub.ts` hand-rolls tmp-then-`rename`, and a plain `writeFile`
 * straight onto the destination is the simplest writer of the three. The `open`
 * forms are here because a file-handle write (`(await fs.promises.open(p,
 * "w")).write(…)`) reaches disk without naming any of the others; matching the
 * open rather than the write avoids the 60-odd `process.stdout.write` calls that
 * a bare `.write(` would drag in. `publishFile` and `publishFileSync`
 * (`file-io/publish-file.ts`) are the shared temp-then-rename helper: a call to
 * one is a durable write, and counting it here is what keeps a writer from
 * hiding behind the helper.
 */
const DURABLE_WRITE =
  /\b(atomicWrite\w*|publishFile\w*|rename|renameSync|writeFile|writeFileSync|appendFile|appendFileSync|copyFile|copyFileSync|cp|cpSync|createWriteStream)\s*\(|\b(?:fs|promises)\.open\s*\(|\bopenSync\s*\(/g;

/**
 * Every durable-write call site in the scan roots, keyed `file` -> total count,
 * with the disposition that classifies it. `covered` means the acceptance in
 * #1599 extends to this file's races; `out-of-scope` means the site writes
 * something the acceptance does not reach, and says what instead.
 *
 * Counts are the enforcement mechanism. When one legitimately changes, change
 * it here **and** say why in `docs/security.md`'s accepted entry — a count
 * bumped in isolation silently widens an accepted risk.
 */
const WRITER_SITES: Record<
  string,
  { sites: number; disposition: "covered" | "out-of-scope"; why: string }
> = {
  "src/server/integrations/apply.ts": {
    sites: 10,
    disposition: "covered",
    why:
      "Six `atomicWrite` calls, plus the helper's own tmp `writeFile`, its " +
      "`rename`, the single `copyFile` of its EXDEV fallback, and " +
      "`prepareAtomicTmp`'s `promises.open` (#2358 PR 2b: the boot sweep creates " +
      "its temp, empty and restricted, before its authoritative read; the same " +
      "temp, renamed by the same `rename`, so no new writer of a config). Four of the " +
      "six write the Claude config (applyConfig, removeConfigEntries, " +
      "refreshMcpEntryBinary, refreshAllMcpEntryBinaries); two write " +
      "~/.claude/skills/tandem/SKILL.md (installSkill, " +
      "refreshExistingSkillIfStale), harmless today only because both write " +
      "identical content. Was 10 until #1802 deleted the malformed-JSON " +
      "`.broken-backups` copy — the site the old `why` never named, having " +
      "reached its total by counting the EXDEV fallback as two `copyFile` " +
      "calls when it is one.",
  },
  "src/server/integrations/backup.ts": {
    sites: 3,
    disposition: "out-of-scope",
    why:
      "Backups of a Claude config under Tandem's own app-data root (.backups/): " +
      "`writeBackup`'s and `reserveBackup`'s `wx` opens, and the `.part` -> `.json` " +
      "rename that commits a reserved sweep backup (#2358 PR 2b). Fresh names, no " +
      "read-modify-write, never a Claude config file — named in the #1599 entry " +
      "in docs/security.md so the accepted scope is unchanged.",
  },
  "src/server/integrations/install-claude-cli.ts": {
    sites: 2,
    disposition: "out-of-scope",
    why:
      "Writes a launcher script to a fresh path, never a shared config file. No " +
      "read-modify-write cycle, so no lost update is possible.",
  },
  "src/server/integrations/storage.ts": {
    sites: 8,
    disposition: "out-of-scope",
    why:
      "Five write/rename/copy sites plus three `fs.promises.open` file-handle opens. " +
      "atomicWriteConfigFile writes integrations.json, not the Claude config. Same " +
      "read-modify-write shape, different target, and the RMW lives in its callers " +
      "rather than here. Not covered by #1599; if it acquires a Claude-config " +
      "caller, that is a new finding.",
  },
  "src/server/integrations/bridge-copy.ts": {
    sites: 1,
    disposition: "out-of-scope",
    why:
      "#2358 PR 2b: the Linux AppImage's copy of the stdio bridge, under Tandem's " +
      "own app-data root (bin/<version>/), written through `publishFile` (one `wx` " +
      "temp file and its `rename`; the script and its package.json marker share the call). No " +
      "read-modify-write cycle and never a Claude config file — named in the #1599 " +
      "entry in docs/security.md so the accepted scope is unchanged.",
  },
  "src/server/integrations/client-config-write.ts": {
    sites: 2,
    disposition: "covered",
    why:
      "The one whole-file replace (temp `writeFile`, backup, `rename`) behind the writers of other " +
      "programs' configs, moved out of `opencode-config.ts` (ADR-060 D3, #2764, re-accepted by " +
      "Bryan 2026-12-20). It checks no paths itself, so each caller does, and " +
      "`REPLACE_CLIENT_CONFIG_CALLERS` below pins who may call it.",
  },
  "src/server/integrations/opencode-plugin-file.ts": {
    sites: 3,
    disposition: "out-of-scope",
    why:
      "#2764: `plugins/tandem-wake.js` in OpenCode's settings folder, a whole file of " +
      "Tandem's own, through one `wx` temp file and its `rename`. No read-modify-write, " +
      "never a client's config, no token; a file without Tandem's first line is left " +
      "alone. Named in the #1599 entry in docs/security.md so the accepted scope is unchanged.",
  },
  "src/server/integrations/walkthrough.ts": {
    sites: 1,
    disposition: "out-of-scope",
    why:
      "#2198: v1-walkthrough.json (the v1.0 setup walkthrough was confirmed), in " +
      "Tandem's own app-data root, through atomicWriteConfigFile. One write, no " +
      "read-modify-write cycle, and never a Claude config file — named in the " +
      "#1599 entry in docs/security.md so the accepted scope is unchanged.",
  },
  "src/cli/rotate-token.ts": {
    sites: 2,
    disposition: "out-of-scope",
    why:
      "Writes the auth token FILE (write plus restore-on-failure, each one " +
      "`publishFile` call), never a config " +
      "file. This separation is the invariant the acceptance rests on — see " +
      "TOKEN_FILE_REFERENCES below.",
  },
  "src/cli/uninstall-scrub.ts": {
    sites: 2,
    disposition: "out-of-scope",
    why:
      "rewriteJson mutates the three Cowork workspace JSON files, never a Claude " +
      "config. Since #1600 it takes the same cross-process lock as the Rust side's " +
      "with_locked_json (a share-mode-0 open of the sibling .tandem-lock file), so " +
      "it is neither part of this acceptance nor an unlocked writer.",
  },
};

/**
 * A durable write to the Claude config needs a config path, and there are two
 * sources: `apply.ts`'s own mutation API, or the path producers in
 * `client-config-paths.ts`. Pinning who reaches either is what bounds the
 * writer set repo-wide without pinning every unrelated `writeFile` in `src/`.
 */
const CONFIG_API =
  /\b(applyConfig|applyConfigWithToken|applyOpencodeConfig|removeConfigEntries|removeTargetConfigEntries|removeOpencodeTandemEntry|removeOpencodeTandemEntryOrThrow|removeOpencodeConfigEntryForScrub|rotateOpencodeToken|rotateOtherClient|removeOtherClientEntry|applyCodexConfig|removeCodexTandemEntry|removeCodexConfigEntryForScrub|codexConfigTarget|readConfigForMutation|refreshMcpEntryBinary|refreshAllMcpEntryBinaries|detectTargets|claudeCodeConfigPath|claudeDesktopConfigPath|claudeDesktopConfigTarget|opencodeConfigTarget)\b/;

const CONFIG_API_REFERENCES = [
  "src/cli/doctor-opencode.ts",
  "src/cli/doctor.ts",
  "src/cli/rotate-token.ts",
  "src/cli/setup-codex.ts",
  "src/cli/setup.ts",
  "src/cli/uninstall-scrub.ts",
  "src/server/integrations/api-routes.ts",
  // #2764: the apply route's OpenCode item, split out of `api-routes.ts`. It
  // writes through `opencode-config.ts`, so the writer set is unchanged.
  "src/server/integrations/apply-item.ts",
  "src/server/integrations/apply.ts",
  "src/server/integrations/codex-config.ts",
  "src/server/integrations/existing-config.ts",
  "src/server/integrations/opencode-config.ts",
  // #2764: finds OpenCode's settings folder, for the wake plugin beside the config. Reads only.
  "src/server/integrations/opencode-plugin-read.ts",
  // Sends each non-Claude client to its own writer; it writes nothing itself.
  "src/server/integrations/other-clients.ts",
  // #1610: runs the boot sweep for `src/server/index.ts` (and marks it settled);
  // the sweep's writes stay in `apply.ts`, so the writer set is unchanged.
  "src/server/integrations/stale-entry-nudge.ts",
  "src/shared/integrations/client-config-paths.ts",
  // Reads Codex's file for the writer and doctor. It writes nothing.
  "src/shared/integrations/codex-config-file.ts",
] as const;

/**
 * Every file under `src/` that performs a durable write, by any idiom, keyed
 * `file` -> call count.
 *
 * **Pinned by COUNT, not merely as a set.** It was a bare array, and review of
 * ADR-034 Unit 7c found what that could not see: a durable write ADDED to a
 * file already on the list is invisible, because presence never changed. The
 * per-file counts in `WRITER_SITES` above are the enforcement mechanism inside
 * `SCAN_ROOTS`, and everything outside them had presence only — so "this move
 * is a rename, not a change of set" was a sentence no test could check. It can
 * now: move a file, keep its count, and this stays green; smuggle a write in
 * with the move and it does not.
 *
 * Most entries have nothing to do with the #1599 acceptance and never will.
 * The questions this asks are "is this writer new?" and "did an existing one
 * grow?" — a new FILE means a config writer could have arrived outside
 * `SCAN_ROOTS`; a bumped COUNT means an existing file gained a write. Either
 * one needs a deliberate answer, and if it writes a Claude config file, a
 * deliberate widening in `docs/security.md`'s accepted entry.
 */
const DURABLE_WRITER_FILES: Record<string, number> = {
  "src/cli/rotate-token.ts": 2,
  // ADR-060: both files write Tandem's own app-data root (`acp-settings.json`
  // and `managed-agent.json`), never a Claude or OpenCode user config file.
  "src/server/acp/acp-settings.ts": 1,
  "src/server/acp/managed-agent.ts": 1,
  // #1787: the app-data ownership stamp. THREE durable writes, not one — the
  // `fs.cp` one-time legacy migration is in the counted idiom set alongside the
  // stamp's own `atomicWrite`, and the review added a third: the migration's
  // completion marker (`npm-migration-complete`), which is what stops the
  // desktop refusal message's "delete owner.json" advice from re-importing the
  // whole legacy npm tree. All three write Tandem's own state root, never a
  // Claude config file, so `docs/security.md`'s accepted #1599 scope is
  // unchanged.
  // 4 since review round 2: the legacy migration copies entry by entry through
  // a temp-then-rename (`copyFileAtomically`) instead of one `fs.cp`. Its
  // destinations are all inside Tandem's OWN app-data root — no Claude config
  // file is reachable from it — so this is a census update, not a widening of
  // the accepted scope in docs/security.md.
  "src/server/app-data-owner.ts": 4,
  "src/cli/uninstall-scrub.ts": 2,
  "src/client/tabs/TabItem.svelte": 1,
  // 7 since #1791: `loadOne` gained a `fs.copyFile` that preserves a
  // partially-readable envelope before returning the partial doc, and a
  // second `fs.rename` that archives the previous `.future` park instead of
  // unlinking it. Both destinations are inside Tandem's OWN annotations dir —
  // no Claude config file is reachable from either — so this is a census
  // update, not a widening of the accepted scope in docs/security.md.
  "src/server/annotations/store.ts": 3,
  // The three `fs.rename` moves of store.ts, now one in `moveAside`. The same
  // files in the same folder, no scope change.
  "src/server/annotations/write-retry.ts": 1,
  // The `fs.copyFile` above, moved out of store.ts with `preservePartialEnvelope`
  // (#2777). Same destination, no scope change.
  "src/server/annotations/partial-envelope.ts": 2,
  // #2009: rename recovery's bounded READ of its target envelope's head, an
  // `fs.open(file, "r")`. The idiom list counts every `fs.open`
  // conservatively; this one writes nothing, and never a Claude config, so the
  // accepted #1599 scope is unchanged.
  "src/server/annotations/rename-recovery.ts": 1,
  "src/server/auth/token-store.ts": 3,
  // `sessions/closed/<hash>.json`, the colours a closed file keeps (#1517). Under
  // Tandem's own app-data root, never a Claude config file.
  "src/server/documents/closed-attribution.ts": 1,
  // 4 since ADR-057 PR 2: `kept-unseen.json` (which kept edits the user has
  // not been shown), a temp `writeFile` plus a `rename`, in the per-path
  // doc-backups folder. Tandem's OWN app-data root, never a Claude config
  // file, so the accepted #1599 scope is unchanged.
  "src/server/file-io/doc-backup.ts": 3,
  // A2a: the handle `flushCopiedFile` opens to fsync a file `copyFile` just
  // made (the app-data migration, a preserved partial envelope). It writes
  // nothing, so the accepted #1599 scope is unchanged.
  "src/server/file-io/flush-copy.ts": 1,
  // The shared temp-then-rename helper (tech-debt plan A2b): a write and a
  // rename in each of its two forms. It writes where its caller says and holds no path of its own, so
  // what it can reach is its callers' rows: the licence grace record, the
  // chat-answerer setting, the kept-edits list, the bridge copy and the token
  // file. None is a Claude config file, and a NEW caller shows up as a changed
  // count in its own file, here or in `WRITER_SITES`.
  "src/server/file-io/publish-file.ts": 4,
  "src/server/file-io/index.ts": 2,
  // #2266: `hardenPrivateDir`'s `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` open of
  // an app-data store DIRECTORY, so it can `fchmod` the descriptor. The idiom
  // list counts every `fs.open` conservatively; this one writes no file at
  // all, and never a Claude config, so the accepted #1599 scope is unchanged.
  "src/server/file-io/private-dir.ts": 1,
  "src/server/file-io/regular-file.ts": 1,
  "src/server/integrations/apply.ts": 10,
  "src/server/integrations/backup.ts": 3,
  "src/server/integrations/client-config-write.ts": 2,
  "src/server/integrations/install-claude-cli.ts": 2,
  // #2764: `plugins/tandem-wake.js`, a whole file of Tandem's own, and the
  // `tandem-wake.off` note beside it.
  "src/server/integrations/opencode-plugin-file.ts": 3,
  "src/server/integrations/storage.ts": 8,
  // #2198: `v1-walkthrough.json`, same app-data root, never a Claude config.
  "src/server/integrations/bridge-copy.ts": 1,
  "src/server/integrations/walkthrough.ts": 1,
  // #2195: `launcher-settings.json` (start mode and lifetime of Tandem's
  // Claude), through `atomicWriteConfigFile`. Tandem's OWN app-data root, never
  // a Claude config file, so the accepted #1599 scope is unchanged.
  "src/server/launcher/settings.ts": 1,
  // #2197: `first-run-greeting.json` (whether the one-time greeting is owed),
  // through `atomicWriteConfigFile`, in the same app-data root.
  "src/server/launcher/greeting.ts": 1,
  // #2358 PR 3a: the run files (the run MCP config and the run settings
  // file), one exclusive `open(…, "wx", 0o600)` in `writeRunFile`. Tandem's
  // own per-spawn files, not a Claude Code config: WRITER_SITES and
  // CONFIG_API_REFERENCES do not change.
  "src/server/launcher/run-files.ts": 1,
  "src/server/launcher/supervisor/saved.ts": 1,
  // #2231: `license-grace.json` (the licence grace period's first-failure
  // record), a temp-file write plus a rename, in Tandem's own app-data root —
  // never a Claude config file, so the accepted #1599 scope is unchanged.
  "src/server/license/grace.ts": 1,
  "src/server/license/license-state.ts": 2,
  "src/server/mcp/annotations.ts": 1,
  // ADR-057 PR 4: the compare view's bounded READ, an `fs.open` with
  // O_RDONLY | O_NONBLOCK so the size comes from the opened handle. The idiom
  // list counts every `fs.open` conservatively; this one writes nothing, and
  // never a Claude config, so the accepted #1599 scope is unchanged.
  "src/server/mcp/routes/compare.ts": 1,
  // A document's copy in another format, beside the document: the empty
  // file that takes the name, the write over it, its Windows internet mark, and
  // the bounded read of the original's. Never a Claude config, so the accepted
  // #1599 scope is unchanged.
  "src/server/file-io/new-file-beside.ts": 4,
  // A picture a document names, for such a copy or for the editor: one bounded READ.
  "src/server/file-io/plain-file.ts": 1,
  // pmd-render PR A: `GET /api/pmd/view`'s bounded READ of an open `.pmd`, the
  // same `fs.open(O_RDONLY | O_NONBLOCK)` idiom as compare above. It writes
  // nothing, and never a Claude config, so the accepted #1599 scope is unchanged.
  // #2605: Replay tutorial recreates a deleted `welcome.md` from the shipped
  // text, one exclusive `writeFile(…, { flag: "wx" })` at the welcome path
  // `resolveWelcomeSamplePath()` names. A document, never a Claude config, so
  // the accepted #1599 scope is unchanged.
  "src/server/mcp/routes/replay-tutorial.ts": 1,
  "src/server/mcp/document-service.ts": 3,
  "src/server/mcp/document.ts": 1,
  // The write of one restore triple (moved out of reload-family.ts with the
  // shared write-and-reload core, #2605).
  "src/server/documents/replace-content.ts": 1,
  // A .pmd's explicit save: the user's own document, merged into its file.
  "src/server/documents/pmd-save.ts": 1,
  // `pmd-comments.json` in app data: which `.pmd` files the user said yes or no to.
  "src/server/annotations/pmd-comment-store.ts": 1,
  // #2404: `local-model-announced.json` (what the user last set in Tandem's own
  // window, or was told, about local-model commenting and the answering model)
  // and `local-model-baseline.json` (the once-only marker of the first start
  // with local models switched on), both through `atomicWriteConfigFile`.
  // Tandem's OWN app-data root, never a Claude config file, so the accepted
  // #1599 scope is unchanged.
  "src/server/models/local-model-announced.ts": 2,
  // #1123: `local-model-settings.json` (whether a local model may comment and
  // suggest), through `atomicWriteConfigFile`; its `fs.promises.rm` fallback
  // names no counted idiom. Tandem's OWN app-data root, never a Claude config
  // file, so the accepted #1599 scope is unchanged.
  "src/server/models/local-model-settings.ts": 1,
  // #2900: `just-opened.json` (which files were opened seconds ago), through
  // `publishFileSync`. Tandem's OWN app-data root, never a Claude config file.
  "src/server/documents/just-opened.ts": 1,
  // #1123: `chat-answerer.json` (who answers chat: Claude or the local model).
  // Two `atomicWriteConfigFile` calls (the local write, and the async Claude
  // write that is the last fallback) plus the synchronous Claude write's
  // `publishFileSync` (temp then rename, so the disk says Claude
  // before the route answers), and the `renameSync` of Tandem's own removal of
  // the file to its `.removed-by-tandem` marker in the same directory, plus
  // the `openSync` that leaves an empty marker when only the delete worked
  // (round 5), plus the `openSync` that empties the file in place when the
  // rename to the marker fails (#1123 A2, R7.3). Its `fs.rmSync` calls name no
  // counted idiom. Tandem's OWN app-data root, never a Claude config file, so
  // the accepted #1599 scope is unchanged.
  "src/server/models/chat-answerer.ts": 6,
  "src/server/models/store.ts": 1,
  // `codex-wake.json` (whether Tandem may wake a Codex the user opened),
  // through `atomicWriteConfigFile`. Tandem's OWN app-data root, never a Claude
  // or Codex config file, so the accepted #1599 scope is unchanged.
  "src/server/codex-wake/setting.ts": 1,
  // `model-keys.json`, a local model's API keys (#2778).
  "src/server/models/model-keys.ts": 1,
  // 4th is `touchSession`, which rewrites one metadata field of a session
  // record in SESSION_DIR; 5th is `restampMovedSession`'s `atomicWrite`, which
  // rewrites the stored path of a session moved from a short spelling's key
  // (#2400). Neither is a config writer, so the accepted scope in
  // docs/security.md is unchanged. That move's `fs.link` / `fs.unlink` (here
  // and in `annotations/store.ts`) are outside this census by design: it
  // counts the idioms that write file CONTENT, and a link or unlink gives an
  // existing file another name or takes one away without writing a byte.
  "src/server/session/manager.ts": 5,
  // `markToldOfStrandedEdits`: an empty marker beside a session file (#2619).
  "src/server/session/session-sweep.ts": 1,
  "src/server/version-check.ts": 1,
};

/**
 * Every file under `src/` whose EXECUTABLE code reaches the auth-token file
 * module. Not one of them may be a config writer.
 */
const TOKEN_FILE_REFERENCES = [
  // #1787: references `TOKEN_FILE_NAME` to EXCLUDE it from the legacy
  // migration. The constant is imported rather than re-spelled as a literal,
  // which is what keeps the exclusion pinned to the writer — and is why this
  // row exists.
  "src/server/app-data-owner.ts",
  "src/cli/rotate-token.ts",
  // #1823 item 10: `setup --apply` after `rotate-token` used to drop the token
  // from the entries it wrote, because `writeTargets` called `buildMcpEntries`
  // with no `token` while `applyConfigWithToken` passed one. It now reads the
  // token file — behind the same env-token refusal `rotate-token.ts` encodes.
  // It is NOT a config writer: `setup.ts` is not a `WRITER_SITES` key and holds
  // no durable-write idiom, so the #1599 accepted scope is unchanged.
  "src/cli/setup.ts",
  "src/server/auth/token-store.ts",
  "src/server/index.ts",
  "src/server/mcp/routes/info.ts",
  "src/server/mcp/routes/rotate-token.ts",
  "src/server/mcp/server.ts",
  "src/shared/auth/token-file.ts",
  "src/shared/constants.ts",
] as const;

const TOKEN_FILE_API =
  /\b(getTokenFilePath|writeTokenToFile|readTokenFromFile|readTokenAtStartup|TOKEN_FILE_NAME)\b/;

/** Shared with `tests/docs/loopback-gate-claims.test.ts`. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    // Skip dot-directories: `src/client/.claude/.workflow-state/` is gitignored
    // tooling state, and sweeping it would report its own scratch files.
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).replace(/\\/g, "/"));
  }
  return out;
}

function sourceFiles(root: string): string[] {
  return (
    walk(join(ROOT, root))
      // `hasExtension` lowercases before comparing. `endsWith` did not, so
      // `Bypass.TS` was excluded from ALL FOUR derivation surfaces below while
      // the control beneath them — which lowercases via `extname` — counted it
      // as a known `.ts` and reported clean. A control that passes against the
      // defect it exists to catch is worse than no control, because it stops
      // the next reader looking. (`endsWith` was also the wrong shape twice
      // over: `x.mts` ends with `ts`.)
      .filter((f) => hasExtension(f, SCANNED_EXTENSIONS) && !f.includes(".test."))
      .sort()
  );
}

function codeMatches(repoPath: string, pattern: RegExp): boolean {
  return pattern.test(stripComments(readFileSync(join(ROOT, repoPath), "utf-8")));
}

/**
 * Count durable-write CALLS, excluding declarations: `async function
 * atomicWrite(` is where the idiom is defined, not a site that races.
 */
function durableWriteSites(repoPath: string): number {
  const src = stripComments(readFileSync(join(ROOT, repoPath), "utf-8")).replace(
    /\bfunction\s+\w+\s*\(/g,
    "function __decl__(",
  );
  return [...src.matchAll(DURABLE_WRITE)].length;
}

describe("config-writer set (#1599 accepted risk)", () => {
  const derived = new Map<string, number>();
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(root)) {
      const n = durableWriteSites(file);
      if (n > 0) derived.set(file, n);
    }
  }

  it("derives a non-empty writer set — an empty scan would satisfy every check below", () => {
    // The zero-of-zero guard. Every assertion in this describe is a comparison
    // against `derived`; if the walk broke, or the scan roots were renamed, all
    // of them would pass against nothing.
    expect(derived.size).toBeGreaterThan(0);
    expect([...derived.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });

  it("classifies every durable writer, with no stale entries", () => {
    const unclassified = [...derived.keys()].filter((f) => !(f in WRITER_SITES));
    const stale = Object.keys(WRITER_SITES).filter((f) => !derived.has(f));
    expect(
      unclassified,
      `durable writers with no disposition — a new one silently joins the accepted ` +
        `risk in docs/security.md unless classified here: ${unclassified}`,
    ).toEqual([]);
    expect(stale, `classified but no longer a durable writer (stale entry): ${stale}`).toEqual([]);
  });

  it("pins each writer's call-site count so a NEW writer in an existing file fails", () => {
    for (const [file, { sites }] of Object.entries(WRITER_SITES)) {
      expect(
        derived.get(file),
        `${file} changed its durable-write count. If that is a new writer, widen ` +
          `the accepted scope in docs/security.md deliberately; do not just bump ` +
          `this number.`,
      ).toBe(sites);
    }
  });

  it("scans every file type present anywhere under src/", () => {
    // `"x.mts".endsWith(".ts")` is false, so a file with an unlisted extension
    // is read by nothing. Sweeping the extensions actually on disk turns that
    // from a silent blind spot into a failure.
    //
    // The sweep covers ALL of `src/`, not just SCAN_ROOTS. Scoping it to the
    // scan roots left the rest of the tree open: a `.mjs` writer under, say,
    // `src/server/` was outside the writer set's directories AND filtered out
    // of the repo-wide walk, so no surface could see it.
    const present = new Set(walk(join(ROOT, "src")).map((f) => extname(f).toLowerCase()));
    const known: string[] = [...SCANNED_EXTENSIONS, ...IGNORED_EXTENSIONS];
    const unswept = [...present].filter((e) => e !== "" && !known.includes(e));
    expect(
      unswept,
      `file types under src/ that nothing reads: ${unswept}. Add them to ` +
        `SCANNED_EXTENSIONS, or to IGNORED_EXTENSIONS if they cannot hold code.`,
    ).toEqual([]);
    expect(present.has(".ts"), "src/ holds no .ts at all — the walk is broken").toBe(true);
  });

  it("no scanned file imports a durable-write or config API under an alias", () => {
    // All three idiom regexes above match a BARE identifier, so
    //
    //     import { writeFileSync as ws } from "node:fs";
    //     ws(configPath, data);
    //
    // reaches disk without firing any of them, and the file drops out of
    // `WRITER_SITES`, `DURABLE_WRITER_FILES` and the token-file pin at once.
    // It is cheaper than the evasions the docblock does name (native fds,
    // child processes), and a lint auto-fix resolving a name collision could
    // introduce it entirely by accident — which is the case that worries me,
    // because nobody would be looking.
    //
    // Refusing the alias beats teaching three regexes to chase it: chasing
    // would also have to keep the per-file COUNTS right under the alias, and a
    // count that silently drifts is what the census exists to prevent. This
    // way a legitimate alias fails here and earns an exemption in the open.
    const NAMES = [
      "atomicWrite",
      "rename",
      "renameSync",
      "writeFile",
      "writeFileSync",
      "appendFile",
      "appendFileSync",
      "copyFile",
      "copyFileSync",
      "cp",
      "cpSync",
      "createWriteStream",
      "open",
      "openSync",
      "applyConfig",
      "applyConfigWithToken",
      "removeConfigEntries",
      "readConfigForMutation",
      "claudeCodeConfigPath",
      "claudeDesktopConfigPath",
      "writeTokenToFile",
      "readTokenFile",
    ];
    const aliased: string[] = [];
    // `sourceFiles("src")` rather than the `all` binding: that one lives in the
    // repo-wide describe below, and this check belongs beside the writer set it
    // protects. Same derivation, same case-folding fix, wider than SCAN_ROOTS.
    for (const file of sourceFiles("src")) {
      const body = stripComments(readFileSync(join(ROOT, file), "utf-8"));
      for (const name of NAMES) {
        const re = new RegExp(`(?<![\\w$])${name}\\s+as\\s+([\\w$]+)`);
        const m = re.exec(body);
        if (m) aliased.push(`${file}: ${name} as ${m[1]}`);
      }
    }
    expect(
      aliased,
      `a durable-write or config API is imported under an alias: ${aliased}. Every ` +
        `idiom regex in this file matches the ORIGINAL name, so the aliased call is ` +
        `invisible to all four derivation surfaces. Use the real name, or add the ` +
        `alias to the idiom regexes AND re-derive the counts.`,
    ).toEqual([]);
  });

  it("the alias check would actually see one", () => {
    // The positive control. `aliased` being empty is also what a broken loop
    // looks like, and an empty-result assertion cannot tell those apart —
    // which is the exact shape that has produced a false clean bill of health
    // twice in this file's history.
    const re = new RegExp(`(?<![\\w$])writeFileSync\\s+as\\s+([\\w$]+)`);
    expect(re.test('import { writeFileSync as ws } from "node:fs";')).toBe(true);
    expect(re.test('import { writeFileSync } from "node:fs";')).toBe(false);
    expect(
      re.test('import { safeWriteFileSync as ws } from "./x.js";'),
      "a longer name that merely ENDS with the API name is a different function",
    ).toBe(false);
  });

  it("keeps the scan roots pinned — narrowing them would hide writers", () => {
    expect([...SCAN_ROOTS]).toEqual(["src/server/integrations", "src/cli"]);
  });
});

/** Every module that replaces another program's config through
 * `client-config-write.ts`. The census counts its one rename however many
 * callers it has, so a new caller has to be named here. */
const REPLACE_CLIENT_CONFIG_CALLERS = [
  // Accepted by Bryan 2026-12-22, for Codex's `config.toml`.
  "src/server/integrations/codex-config.ts",
  "src/server/integrations/opencode-config.ts",
];

describe("callers of the shared client-config replace", () => {
  it("are each named, because each one widens the accepted #1599 scope", () => {
    const callers = sourceFiles("src").filter(
      (f) =>
        f !== "src/server/integrations/client-config-write.ts" &&
        /client-config-write\b/.test(stripComments(readFileSync(join(ROOT, f), "utf8"))),
    );
    expect(callers).toEqual(REPLACE_CLIENT_CONFIG_CALLERS);
  });
});

/**
 * Who may import the shared temp-then-rename helper. It writes wherever its
 * caller says, and the durable-write pattern sees only a call spelled
 * `publishFile…(`, so an aliased import would be a writer the census cannot
 * count. A new importer is a new durable writer: name it here and give it its
 * row above. None of these writes a Claude config file.
 */
const PUBLISH_FILE_IMPORTERS = [
  "src/cli/rotate-token.ts",
  "src/server/documents/just-opened.ts",
  "src/server/file-io/doc-backup.ts",
  "src/server/integrations/bridge-copy.ts",
  "src/server/license/grace.ts",
  "src/server/models/chat-answerer.ts",
] as const;

describe("importers of the shared temp-then-rename helper", () => {
  const importers = sourceFiles("src").filter(
    (f) =>
      f !== "src/server/file-io/publish-file.ts" &&
      /publish-file\b/.test(stripComments(readFileSync(join(ROOT, f), "utf8"))),
  );

  it("are each named", () => {
    expect(importers).toEqual(PUBLISH_FILE_IMPORTERS);
  });

  it("import it under its own names, so every call is counted", () => {
    for (const f of importers) {
      const src = stripComments(readFileSync(join(ROOT, f), "utf8"));
      const clauses = [...src.matchAll(/import\s*([^;]*?)\s*from\s*"[^"]*publish-file\.js"/g)];
      expect(clauses.length, `${f}: no static import found`).toBeGreaterThan(0);
      for (const [, clause] of clauses) {
        expect(clause, `${f} must import by name, without \`as\``).toMatch(
          /^\{\s*publishFile(?:Sync)?(?:\s*,\s*publishFile(?:Sync)?)?\s*,?\s*\}$/,
        );
      }
      // Passed by reference, a call would not be spelled `publishFile(`. The
      // import clauses are taken out first, so the only place a name may
      // stand without `(` is the import itself, never an array or argument.
      const body = clauses.reduce((rest, [whole]) => rest.replace(whole, ""), src);
      expect(body.match(/\bpublishFile(?:Sync)?\b(?!\s*\()/g) ?? [], f).toEqual([]);
    }
  });
});

describe("resource surfaces (repo-wide, because the writer scan is directory-scoped)", () => {
  const all = sourceFiles("src");

  it("scans all of src/, not just the writer-set roots", () => {
    // Both invariants below depend on seeing files the SCAN_ROOTS walk cannot:
    // `token-store.ts` for the token half, and anywhere at all for the config
    // half. A directory-scoped check could not see either break.
    expect(
      all.length,
      "the src/ walk is not wider than the scan roots — it has been narrowed",
    ).toBeGreaterThan(SCAN_ROOTS.flatMap((r) => sourceFiles(r)).length);
  });

  it("pins every module that can reach a Claude config path", () => {
    const derived = all.filter((f) => codeMatches(f, CONFIG_API)).sort();
    expect(
      derived,
      `a module gained (or lost) access to the config-mutation API or the config-path ` +
        `producers. A new one can write the config from OUTSIDE the scan roots, where ` +
        `the writer set above cannot see it — classify it here and, if it writes, in ` +
        `docs/security.md's accepted entry.`,
    ).toEqual([...CONFIG_API_REFERENCES].sort());
  });

  it("pins every file in src/ that durably writes, and how many times, so a writer cannot hide outside the scan roots", () => {
    const derived: Record<string, number> = {};
    for (const f of all.sort()) {
      const n = durableWriteSites(f);
      if (n > 0) derived[f] = n;
    }
    expect(
      derived,
      `the durable-writer census changed. A NEW FILE means a writer appeared outside ` +
        `SCAN_ROOTS, where the writer set above cannot see it. A CHANGED COUNT means an ` +
        `existing file gained or lost a durable write \u2014 which is what a move can ` +
        `smuggle, since the file's presence never changes. Either way: if it writes a ` +
        `Claude config file, widen the accepted scope in docs/security.md deliberately. ` +
        `If it writes something else, update the number here.`,
    ).toEqual(DURABLE_WRITER_FILES);
  });

  it("pins exactly which modules reach the auth-token file", () => {
    const derived = all.filter((f) => codeMatches(f, TOKEN_FILE_API)).sort();
    expect(derived).toEqual([...TOKEN_FILE_REFERENCES].sort());
    expect(derived).toContain("src/server/auth/token-store.ts");
  });

  it("the extension filter is case-insensitive, so a rename cannot hide a writer", () => {
    // The negative control the fix above needs. The `scans every file type`
    // spec below CANNOT serve as one: it lowercases independently, so it
    // passed against the defect and would pass against a half-fix too.
    expect(hasExtension("src/x/Bypass.TS", SCANNED_EXTENSIONS)).toBe(true);
    expect(hasExtension("src/x/w.MJS", SCANNED_EXTENSIONS)).toBe(true);
    expect(hasExtension("src/x/notes.md", SCANNED_EXTENSIONS)).toBe(false);
    expect(
      hasExtension("src/x/foo.not-ts", SCANNED_EXTENSIONS),
      "a suffix match is not an extension match",
    ).toBe(false);
  });

  it("no unsynchronised config WRITER touches the auth-token file", () => {
    // Scope, stated because the previous failure message overstated it and a
    // message that claims more than the filter checks misdirects the reader who
    // is trusting it at 2am.
    //
    // "Config writer" here means a file that durably WRITES a Claude config —
    // `WRITER_SITES` marked covered, or anything under the integrations
    // directory. It deliberately does NOT mean `CONFIG_API_REFERENCES`, which is
    // the wider "reaches the config-mutation API" surface and includes readers.
    //
    // Review of Unit 7c proposed folding that surface in. Measured before
    // accepting: doing so fails immediately on `src/cli/rotate-token.ts` and
    // `src/server/index.ts`, which sit in BOTH lists by design — rotating a
    // token legitimately reads a config path and writes the token file, and
    // that is the feature, not the race. #1599's acceptance is bounded by the
    // config-write race specifically, so widening the filter here would turn a
    // correct guard red and teach the next person to weaken it.
    const offenders = all
      .filter((f) => codeMatches(f, TOKEN_FILE_API))
      .filter(
        (f) =>
          WRITER_SITES[f]?.disposition === "covered" || f.startsWith("src/server/integrations/"),
      );
    expect(
      offenders,
      `a durable CONFIG WRITER now also reaches the auth-token file: ${offenders}. This ` +
        `VOIDS the acceptance recorded in docs/security.md — a lost update could then ` +
        `resurrect a live credential, not merely strand a dead one. Reopen #1599. (This ` +
        `check covers durable writers only; a file that merely REFERENCES the config API ` +
        `is pinned by the CONFIG_API_REFERENCES spec above, and two entries legitimately ` +
        `appear in both.)`,
    ).toEqual([]);
  });

  it("strips comments before deciding, because a mention is not a reference", () => {
    // Positive control: today `src/server/integrations/storage.ts` names
    // `writeTokenToFile` in a docblock. Without stripping, the check above
    // would report a config writer as an offender and this guard would be
    // read as broken rather than as biting.
    const mentionOnly = "/** Mirrors writeTokenToFile in token-store.ts. */\nexport const x = 1;\n";
    expect(TOKEN_FILE_API.test(mentionOnly)).toBe(true);
    expect(TOKEN_FILE_API.test(stripComments(mentionOnly))).toBe(false);
  });
});
