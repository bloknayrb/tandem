#!/usr/bin/env node
/**
 * #2687 — carry the macOS floor into the release's `latest.json`, and prove it
 * is there before a human publishes.
 *
 * The desktop updater refuses an update whose manifest names a `minimum_macos`
 * above the Mac it runs on (`src-tauri/src/os_floor.rs`), because macOS will
 * not launch an app below its `LSMinimumSystemVersion` and the bundled Node has
 * a floor of its own. The value comes from ONE place,
 * `src-tauri/tauri.conf.json`'s `bundle.macOS.minimumSystemVersion` — the same
 * value tauri-bundler writes into Info.plist — and
 * `tests/scripts/macos-floor-wiring.test.ts` holds that value at or above
 * `NODE_MIN_MACOS` in `scripts/node-sidecar-version.mjs`.
 *
 * Two modes, two jobs in `tauri-release.yml`:
 *
 *  - `stamp` (job `stamp-release-manifest`, after every build leg). tauri-action
 *    REBUILDS `latest.json` on each leg's upload and keeps only `.platforms`
 *    from the previous copy, so a field written earlier would be dropped; this
 *    runs once, after all of them. It uploads the stamped copy under a
 *    temporary name first, then deletes the old asset and renames the new one:
 *    a failed upload changes nothing, the gap without a `latest.json` is the
 *    delete-to-rename round trip, and a re-run finishes a rename that failed
 *    (`interruptedStamp`). A published release is stamped too (a
 *    re-run's legs have already rewritten its live manifest WITHOUT the field,
 *    which is the dangerous state), with a warning.
 *  - `verify` (a step in `verify-release-manifest`). The finished manifest's
 *    `minimum_macos` must equal the configured floor, or be absent when none is
 *    configured.
 *
 * The value bound (1–3 components of 1–3 digits) is `os_floor::parse`'s, so a
 * value this script accepts always parses in every shipped client. Node
 * builtins only: these jobs run no `npm ci`.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { githubCall, listReleaseAssets, loadReleaseManifest } from "./release-assets.mjs";

export const MANIFEST_KEY = "minimum_macos";
export const FLOOR_RE = /^\d{1,3}(\.\d{1,3}){0,2}$/;
const TEMP_NAME = "latest.json.stamping";

/** The configured floor, or `null` when none is set. Throws on a bad value. */
export function floorFromConf(conf) {
  const value = conf?.bundle?.macOS?.minimumSystemVersion;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !FLOOR_RE.test(value)) {
    throw new Error(
      `tauri.conf.json bundle.macOS.minimumSystemVersion ${JSON.stringify(value)} is not ` +
        "1-3 dot-separated numbers of 1-3 digits; every shipped updater would refuse it",
    );
  }
  return value;
}

/** The manifest as it should be published: `floor` set, or the key absent. */
export function stampManifest(manifest, floor) {
  const { [MANIFEST_KEY]: _dropped, ...rest } = manifest;
  return floor === null ? rest : { ...rest, [MANIFEST_KEY]: floor };
}

/** `{ ok, reason }`: does the published manifest carry exactly the configured floor? */
export function checkManifestFloor(manifest, floor) {
  const has = Object.hasOwn(manifest, MANIFEST_KEY);
  if (floor === null) {
    return has
      ? {
          ok: false,
          reason: `${MANIFEST_KEY} is ${JSON.stringify(manifest[MANIFEST_KEY])} but no floor is configured`,
        }
      : { ok: true, reason: "no floor configured, none stamped" };
  }
  if (!has) {
    return {
      ok: false,
      reason: `${MANIFEST_KEY} is missing; configured floor is ${floor}. Every Mac below it would install an app it cannot open`,
    };
  }
  if (manifest[MANIFEST_KEY] !== floor) {
    return {
      ok: false,
      reason: `${MANIFEST_KEY} is ${JSON.stringify(manifest[MANIFEST_KEY])}, configured floor is ${floor}`,
    };
  }
  return { ok: true, reason: `${MANIFEST_KEY} = ${floor}` };
}

/**
 * The temporary copy to rename back into place, or `null`. A stamp that died
 * between deleting `latest.json` and renaming its stamped copy leaves only
 * `latest.json.stamping`, which is the complete stamped manifest; without this
 * a re-run would fail at "latest.json is not attached" and never repair it.
 */
export function interruptedStamp(assets) {
  if (assets.some((a) => a.name === "latest.json")) return null;
  return assets.find((a) => a.name === TEMP_NAME) ?? null;
}

// --- CLI -------------------------------------------------------------------

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export async function main(mode) {
  if (mode !== "stamp" && mode !== "verify") {
    throw new Error(`usage: release-macos-floor.mjs stamp|verify (got ${JSON.stringify(mode)})`);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const floor = floorFromConf(
    JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8")),
  );
  const token = requireEnv("GH_TOKEN");
  const repo = requireEnv("GH_REPO");
  const releaseId = requireEnv("RELEASE_ID");

  const call = githubCall(token);
  const api = `https://api.github.com/repos/${repo}/releases`;
  let assets = await listReleaseAssets(call, repo, releaseId);
  const orphan = mode === "stamp" ? interruptedStamp(assets) : null;
  if (orphan) {
    console.log("::warning::a previous stamp was interrupted; renaming its copy to latest.json");
    await call(orphan.url, {
      method: "PATCH",
      body: JSON.stringify({ name: "latest.json" }),
      contentType: "application/json",
    });
    assets = await listReleaseAssets(call, repo, releaseId);
  }
  const { asset, manifest } = await loadReleaseManifest(call, releaseId, assets);

  const current = checkManifestFloor(manifest, floor);
  if (mode === "verify") {
    if (!current.ok) throw new Error(`${current.reason}. Do NOT publish.`);
    console.log(`manifest OK: ${current.reason}`);
    return;
  }
  if (current.ok) {
    console.log(`nothing to stamp: ${current.reason}`);
    return;
  }
  const stamped = stampManifest(manifest, floor);
  const release = await (await call(`${api}/${releaseId}`)).json();
  if (release.draft === false) {
    console.log(
      `::warning::release ${releaseId} is already published; restamping its live latest.json ` +
        "(a re-run's build legs rewrote it without the floor)",
    );
  }
  for (const stale of assets.filter((a) => a.name === TEMP_NAME)) {
    await call(stale.url, { method: "DELETE" });
  }
  const uploadUrl = `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=${TEMP_NAME}`;
  const uploaded = await (
    await call(uploadUrl, {
      method: "POST",
      body: `${JSON.stringify(stamped, null, 2)}\n`,
      // The original asset's own type (tauri-action stores `application/zip`).
      // octokit picks its parser from the stored type, so `application/json`
      // would hand a re-run's tauri-action a parsed object where it expects
      // bytes, and its merge of `latest.json` would throw or drop platforms.
      contentType: asset.content_type || "application/octet-stream",
    })
  ).json();
  await call(asset.url, { method: "DELETE" });
  await call(uploaded.url, {
    method: "PATCH",
    body: JSON.stringify({ name: "latest.json" }),
    contentType: "application/json",
  });
  console.log(`stamped latest.json: ${checkManifestFloor(stamped, floor).reason}`);
}

function realpathOrNull(candidate) {
  if (!candidate) return null;
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
}

const invokedPath = realpathOrNull(process.argv[1]);
if (invokedPath !== null && invokedPath === realpathOrNull(fileURLToPath(import.meta.url))) {
  main(process.argv[2]).catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
