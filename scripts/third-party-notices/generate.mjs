#!/usr/bin/env node
/**
 * Generate the third-party licence notices that ship with every Tandem artifact.
 *
 *   node scripts/third-party-notices/generate.mjs npm
 *     Runs at the end of `npm run build`. Writes dist/THIRD_PARTY_NOTICES.txt
 *     (shipped in the npm tarball via `files: ["dist/"]`) and a PLACEHOLDER
 *     dist/desktop/THIRD_PARTY_NOTICES.txt carrying DESKTOP_PLACEHOLDER_MARKER,
 *     so `cargo test`'s tauri_build resource check passes in any built tree.
 *
 *   node scripts/third-party-notices/generate.mjs desktop [--target <triple>]
 *     Runs from tauri.conf.json's beforeBuildCommand, after `npm run build`.
 *     Overwrites dist/desktop/THIRD_PARTY_NOTICES.txt with the npm packages the
 *     desktop resources ship, plus the Rust crates linked into the app and the
 *     reaper, the Rust standard library, and the bundled Node.js runtime.
 *
 *   node scripts/third-party-notices/generate.mjs verify-desktop --target <triple>
 *     Release CI, after tauri-action: the desktop file is the real one (not the
 *     placeholder), names the target, and is byte-identical to the copy Tauri
 *     staged as a bundle resource.
 *
 *   node scripts/third-party-notices/generate.mjs verify-pack
 *     CI `check`, after the build: `npm pack --dry-run` lists the notices file
 *     and none of the build-only files beside it.
 *
 * WHERE THE LIST COMES FROM — what each build actually bundled, never the
 * dependency tree. The production tree is wrong in both directions: it misses
 * devDependencies the client inlines (svelte's runtime) and lists packages no
 * bundle contains.
 *   - tsup bundles (server, channel, stdio-bridge, cli): the `sources`
 *     of the sourcemap tsup writes beside each bundle in the same pass, so the
 *     list cannot describe a different build than the file it sits next to.
 *   - codex-acp: a finished bundle that is copied in. It names each file it
 *     holds in a comment, and must be the installed package's, byte for byte.
 *   - client (Vite): dist/.third-party/client.json, written by the
 *     `thirdPartyTrace` plugin in vite.config.ts, with a SHA-256 per chunk that
 *     is checked against the files on disk here.
 *   - Rust: `cargo metadata --filter-platform <triple>`, following normal
 *     dependency edges only (build- and dev-dependencies are not shipped).
 *   - Node.js: the LICENSE file from the pinned Node archive, which
 *     scripts/download-node-sidecar.mjs extracts beside the sidecar.
 *
 * FAILS CLOSED (exit 1) on: an unknown dist file or bundle, a stale client
 * trace, a desktop resource or externalBin it does not know, a component with
 * no FULL licence text (see LICENCE_FINGERPRINTS) and no override, an override
 * whose licence no longer matches or that nothing uses, a licence outside the
 * permissive allowlist that reviewed-licences.json does not record, a linked
 * crate shipping prebuilt native objects that native-code.json does not
 * record, a client file that is neither a traced chunk nor a known asset, a missing
 * positive anchor, an empty Rust closure, or a missing Node LICENSE.
 * A notices file that is silently empty or partial is the outcome this exists
 * to prevent; a red build is the cheap one.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_NODE_VERSION } from "../node-sidecar-version.mjs";
import { uncoveredOverlaySettings } from "./config-overlays.mjs";
import {
  byCodeUnit,
  chimeLicenceProblems,
  classifyLicence,
  findVendoredLicenceFiles,
  fontLicenceProblems,
  hasFullLicenceText,
  licenceCovered,
  licenceFullyCovered,
  normalizeText,
  packageRootOf,
  readComponentTexts,
  readNpmPackage,
  renderSection,
} from "./lib.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = join(REPO, "dist");
const TRACE_DIR = join(DIST, ".third-party");
const OVERRIDES_DIR = join(REPO, "scripts", "third-party-notices", "overrides");
const NPM_NOTICES = join(DIST, "THIRD_PARTY_NOTICES.txt");
const DESKTOP_NOTICES = join(DIST, "desktop", "THIRD_PARTY_NOTICES.txt");
const DESKTOP_PLACEHOLDER_MARKER = "DESKTOP-SECTIONS-NOT-GENERATED";
const REVIEWED_LICENCES = join(REPO, "scripts", "third-party-notices", "reviewed-licences.json");
const NATIVE_CODE = join(REPO, "scripts", "third-party-notices", "native-code.json");

/**
 * The page-layout engine (pmd-render page-layout plan, PR 2): a WebAssembly
 * module tsup copies beside the server bundle, with its pin. No sourcemap
 * lists what it contains; `vendor/pmd-web/notices.json`, written by
 * `scripts/build-pmd-wasm.mjs` from the same build, does, and `pmdEngine()`
 * holds that file to the module's hash.
 */
const ENGINE_FILES = new Set([
  "server/pmd-web/pmd.wasm",
  "server/pmd-web/pin.json",
  "server/file-io/harfbuzz-subset/harfbuzz-subset.wasm",
  "server/file-io/harfbuzz-subset/pin.json",
  "server/file-io/harfbuzz-subset/LICENSE",
]);
/**
 * The font rebuild's HarfBuzz (ADR-063 rule 5), copied by tsup beside the
 * pages worker. Its vendored LICENSE carries every notice the module needs
 * (harfbuzzjs, HarfBuzz, its Unicode data, Emscripten, musl).
 */
const HB_DIR = join(REPO, "vendor", "harfbuzz-subset");
const HB_LABEL = "font rebuild (server/file-io/harfbuzz-subset/harfbuzz-subset.wasm)";
/** The fonts a new `.pmd` starts with, copied by tsup beside the pages worker. */
const STARTER_FONTS = "server/file-io/pmd-starter-fonts";
const ENGINE_NOTICES = join(REPO, "vendor", "pmd-web", "notices.json");
const ENGINE_LABEL = "page-layout engine (server/pmd-web/pmd.wasm)";
const ENGINE_TITLE =
  "Code compiled into the page-layout engine (server/pmd-web/pmd.wasm) and the font rebuild (server/file-io/harfbuzz-subset/)";

/** dist/ subdirectories that are not shipped bundles. perf-client is excluded from `files`. */
const NOT_BUNDLES = new Set([".third-party", "desktop", "perf-client"]);

/**
 * Triples the release matrix builds (tauri-release.yml `node-target`; the
 * wiring test pins the two lists together). Used to tell an override for a
 * crate another platform links from one nothing links any more.
 */
const RELEASE_TRIPLES = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu",
];

/**
 * Every `bundle.resources` key that is NOT a traced dist bundle, with why it
 * needs no third-party notice. A resource missing from both this list and the
 * dist-bundle pattern fails the build rather than shipping unattributed.
 */
const FIRST_PARTY_RESOURCES = new Map([
  ["../sample/", "Tandem's own sample documents"],
  ["../skills/", "Tandem's own Claude skill"],
  ["../opencode-plugin/", "Tandem's own plugin for OpenCode, which imports nothing (#2764)"],
  ["../CHANGELOG.md", "Tandem's own changelog"],
  ["../docs/workflows.md", "Tandem's own documentation"],
  ["resources/dist-package.json", "Tandem's own ESM module-type marker (#2763)"],
  // No LICENSE resource ships yet; these rows let one be added without
  // tripping this check.
  ["../LICENSE", "Tandem's own licence"],
  ["../LICENSE.txt", "Tandem's own licence"],
  ["../dist/desktop/THIRD_PARTY_NOTICES.txt", "this file"],
]);

/**
 * Non-script files the client build emits, and why none needs a trace:
 * first-party HTML and images, the fonts (their OFL texts ship in fonts/),
 * the reply-sound recordings (CC0; their licence file ships beside them and
 * must name each one, `chimeLicenceProblems`), the Console theme's sounds (ours:
 * `scripts/chimes/console-synth.py` makes them), and the CSS Vite extracts. CSS
 * can only carry third-party styles by import: an import from JS shows up in
 * the chunk trace, and the wiring test refuses an `@import` from node_modules
 * in client CSS, which the trace cannot see.
 */
const CLIENT_KNOWN_ASSETS = [
  /^index\.html$/,
  /^(favicon|logo)\.png$/,
  /^fonts\/[^/]+\.(woff2?|ttf|otf)$/,
  /^fonts\/OFL-[^/]+\.txt$/,
  /^chimes\/[^/]+\.wav$/,
  /^chimes\/LICENSE-VCSL\.txt$/,
  /^chimes\/console\/[^/]+\.wav$/,
  /^assets\/[^/]+\.css$/,
  // KaTeX's fonts: SIL OFL 1.1, though KaTeX's code is MIT (fonts/OFL-KaTeX.txt).
  /^assets\/KaTeX_[^/]+\.woff2$/,
];

/** The desktop externalBins, each covered by a section of the desktop notices. */
const EXPECTED_EXTERNAL_BINS = ["binaries/node-sidecar", "binaries/tandem-reaper"];

/** Rust roots linked into the desktop bundle: the app itself and the reaper externalBin. */
const RUST_ROOTS = [
  { manifest: "src-tauri/Cargo.toml", label: "desktop app" },
  { manifest: "reaper/Cargo.toml", label: "tandem-reaper" },
];

/** Virtual modules the client build injects, mapped to the package whose code they are. */
const VIRTUAL_MODULE_PACKAGES = [
  [/^\0rolldown\//, "rolldown"],
  [/^\0vite\//, "vite"],
];

const PERMISSIVE_TEXT = "Permission is hereby granted";

function fail(message) {
  process.stderr.write(`[third-party-notices] ${message}\n`);
  process.exit(1);
}

function getArg(name) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

// ── Overrides ───────────────────────────────────────────────────────────────

/**
 * Licence text for components whose published package/crate carries no FULL
 * licence text of its own. Each file is `overrides/<ecosystem>/<name>.txt`
 * (`/` in a scoped npm name becomes `+`): header lines, a `---` line, then the
 * text. Headers:
 *   Source:  where the text was copied from (required)
 *   License: the component's declared licence expression, exactly (required).
 *            The override stops applying, loudly, if a new version changes it.
 *   Note:    shown in the notices beside the component (optional; following
 *            lines that are not another header continue it)
 * Applied only when the component has no full text of its own; the override's
 * text is added to whatever partial files it does ship. An override no
 * component uses fails the build, so the set cannot rot.
 */
function parseOverrideFile(path, label) {
  const raw = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  const sep = raw.indexOf("\n---\n");
  if (sep === -1) fail(`override ${label} has no "---" separator`);
  const headers = {};
  let last = null;
  for (const line of raw.slice(0, sep).split("\n")) {
    const m = /^(Source|License|Note):\s*(.*)$/.exec(line);
    if (m) {
      last = m[1];
      headers[last] = m[2].trim();
    } else if (last === "Note" && line.trim()) {
      headers.Note += ` ${line.trim()}`;
    } else if (line.trim()) {
      fail(`override ${label} has an unknown header line: ${line}`);
    }
  }
  if (!headers.Source) fail(`override ${label} has no Source: line`);
  if (!headers.License) fail(`override ${label} has no License: line`);
  const text = normalizeText(raw.slice(sep + 5));
  if (!hasFullLicenceText([{ text }]))
    fail(`override ${label} does not contain a full licence text`);
  return { source: headers.Source, license: headers.License, note: headers.Note, text };
}

function loadOverrides(ecosystem) {
  const dir = join(OVERRIDES_DIR, ecosystem);
  const map = new Map();
  if (!existsSync(dir)) return map;
  for (const file of readdirSync(dir).sort(byCodeUnit)) {
    if (!file.endsWith(".txt")) continue;
    map.set(file.slice(0, -4).replace(/\+/g, "/"), {
      file,
      ...parseOverrideFile(join(dir, file), `${ecosystem}/${file}`),
      used: false,
    });
  }
  return map;
}

/**
 * `otherTargets` names components some other release target links (a
 * Windows-only crate on a Linux build): their overrides are not "unused" just
 * because this target does not.
 */
function applyOverrides(components, overrides, ecosystem, otherTargets = new Set()) {
  const missing = [];
  for (const c of components) {
    if (licenceCovered(c.license, c.texts)) continue;
    const o = overrides.get(c.name);
    if (!o) {
      const had = c.texts.length > 0 ? `only ${c.texts.map((t) => t.file).join(", ")}` : "nothing";
      missing.push(`${c.name}@${c.version} (${c.license}) — ships ${had}`);
      continue;
    }
    if (o.license !== c.license) {
      fail(
        `override ${ecosystem}/${o.file} is for licence "${o.license}", but ${c.name}@${c.version} ` +
          `declares "${c.license}". Re-check the upstream text and update the override.`,
      );
    }
    o.used = true;
    c.texts = [...c.texts, { file: `overrides/${ecosystem}/${o.file}`, text: o.text }];
    // With an override in play, EVERY option must end up reproduced: carrying
    // one text of "MIT OR Apache-2.0" would pick a licence on the owner's behalf.
    if (!licenceFullyCovered(c.license, c.texts)) {
      fail(
        `with override ${ecosystem}/${o.file}, ${c.name} still lacks the text of a licence in ` +
          `"${c.license}" — reproduce every option, so the notices make no choice between them`,
      );
    }
    c.textSource = o.source;
    if (o.note) c.notes = [...(c.notes ?? []), o.note];
  }
  if (missing.length > 0) {
    fail(
      `${missing.length} ${ecosystem} component(s) ship no full licence text and have no override in ` +
        `scripts/third-party-notices/overrides/${ecosystem}/:\n  ${missing.join("\n  ")}\n` +
        "Copy the text from the component's upstream repository; the file format is described at loadOverrides().",
    );
  }
  const unused = [...overrides.entries()]
    .filter(([name, o]) => !o.used && !otherTargets.has(name))
    .map(([, o]) => o.file);
  if (unused.length > 0) {
    fail(
      `unused ${ecosystem} override(s): ${unused.join(", ")} — the component now ships its own ` +
        "licence text or no release target includes it. Delete the override.",
    );
  }
}

// ── npm ─────────────────────────────────────────────────────────────────────

/** Module paths (absolute or virtual) per shipped dist bundle. */
function collectBundleModules() {
  if (!existsSync(DIST)) fail("dist/ does not exist — run the build first");
  const bundles = new Map();
  const entries = readdirSync(DIST, { withFileTypes: true });
  // Anything shipped straight under dist/ is outside every bundle trace.
  for (const e of entries) {
    if (!e.isDirectory() && e.name !== "THIRD_PARTY_NOTICES.txt") {
      fail(`dist/${e.name} sits outside every bundle, so nothing records what it contains`);
    }
  }
  // esbuild injects its own runtime helpers (__commonJS, __export, …) into
  // every tsup bundle; resolve the copy tsup actually runs.
  const esbuildPkg = createRequire(join(REPO, "node_modules", "tsup", "package.json")).resolve(
    "esbuild/package.json",
  );
  const dirs = entries
    .filter((d) => d.isDirectory() && !NOT_BUNDLES.has(d.name))
    .map((d) => d.name)
    .sort(byCodeUnit);
  for (const name of dirs) {
    const dir = join(DIST, name);
    if (name === "client") {
      bundles.set(name, collectClientModules(dir));
      continue;
    }
    if (name === "codex-acp") {
      bundles.set(name, collectCodexAcpModules(dir));
      continue;
    }
    // Every script file in the directory, not just index.js: a second entry or
    // a split chunk ships too. Each must carry the sourcemap tsup writes in the
    // same pass, which is what lists its inputs.
    const files = walkFiles(dir);
    const inDist = (f) => relative(DIST, f).split("\\").join("/");
    const strays = files.filter(
      (f) =>
        !/\.[cm]?js(\.map)?$/.test(f) &&
        !ENGINE_FILES.has(inDist(f)) &&
        !inDist(f).startsWith(`${STARTER_FONTS}/`),
    );
    if (name === "server") checkFontLicences(join(DIST, STARTER_FONTS));
    if (strays.length > 0) {
      fail(
        `dist/${name}/ holds files no sourcemap describes: ${strays.map((f) => relative(REPO, f)).join(", ")}`,
      );
    }
    const scripts = files.filter((f) => /\.[cm]?js$/.test(f));
    if (scripts.length === 0)
      fail(`dist/${name}/ holds no script — this script does not know what it is`);
    const modules = [esbuildPkg];
    for (const script of scripts) {
      const mapPath = `${script}.map`;
      if (!existsSync(mapPath)) {
        fail(
          `${relative(REPO, script)} has no sourcemap beside it and is not the client — nothing records ` +
            "what it contains. Keep `sourcemap: true` on every tsup entry.",
        );
      }
      const map = JSON.parse(readFileSync(mapPath, "utf8"));
      const base = dirname(script);
      for (const s of map.sources) modules.push(resolve(base, map.sourceRoot ?? "", s));
    }
    bundles.set(name, modules);
  }
  return bundles;
}

/** esbuild, unminified, writes `// <path>` above each file it bundles. */
function collectCodexAcpModules(dir) {
  const host = join(REPO, "node_modules", "@agentclientprotocol", "codex-acp");
  const files = walkFiles(dir).map((f) => relative(dir, f));
  const text = readFileSync(join(host, "dist", "index.js"), "utf8");
  if (files.join() !== "index.js" || readFileSync(join(dir, "index.js"), "utf8") !== text) {
    fail("dist/codex-acp/ is not the installed codex-acp's one file — run the build again");
  }
  const bundled = [...text.matchAll(/^\/\/ (node_modules\/\S+)$/gm)].map((m) => join(host, m[1]));
  if (!bundled.some((m) => m.includes(join("node_modules", "vscode-jsonrpc")))) {
    fail("codex-acp no longer names the files it holds — nothing records what it contains");
  }
  return [join(host, "package.json"), ...bundled];
}

/** Every font in the folder has its licence beside it and nothing else is there, or the build stops. */
function checkFontLicences(dir) {
  const names = walkFiles(dir).map((f) => relative(dir, f).split("\\").join("/"));
  const read = (f) => readFileSync(join(dir, f), "utf8");
  for (const problem of fontLicenceProblems(names, read)) {
    fail(`${relative(REPO, dir)}: ${problem}`);
  }
}

function collectClientModules(dir) {
  const tracePath = join(TRACE_DIR, "client.json");
  if (!existsSync(tracePath)) {
    fail(
      "dist/.third-party/client.json is missing — the vite.config.ts thirdPartyTrace plugin did not run",
    );
  }
  const { chunks } = JSON.parse(readFileSync(tracePath, "utf8"));
  const onDisk = walkFiles(dir).map((f) => relative(dir, f).split("\\").join("/"));
  // The header says each font's OFL text ships in the client's fonts/ folder; hold it to that.
  const fonts = join(dir, "fonts");
  if (existsSync(fonts)) checkFontLicences(fonts);
  if (
    onDisk.some((f) => /^assets\/KaTeX_[^/]+\.woff2$/.test(f)) &&
    !onDisk.includes("fonts/OFL-KaTeX.txt")
  ) {
    fail("dist/client/assets has KaTeX fonts, but fonts/OFL-KaTeX.txt is missing");
  }
  // Likewise the reply sounds' CC0 licence file, which must name every clip.
  for (const problem of chimeLicenceProblems(onDisk, (f) => readFileSync(join(dir, f), "utf8"))) {
    fail(`dist/client: ${problem}`);
  }
  for (const file of onDisk) {
    if (/\.[cm]?js$/.test(file)) {
      if (!chunks[file])
        fail(`dist/client/${file} has no record in the client trace — stale trace`);
    } else if (!CLIENT_KNOWN_ASSETS.some((re) => re.test(file))) {
      // A worker, wasm file or stylesheet dropped into public/ ships with no
      // trace at all. Know each kind of file, or trace it.
      fail(
        `dist/client/${file} is neither a traced chunk nor a known first-party asset (CLIENT_KNOWN_ASSETS)`,
      );
    }
  }
  const modules = [];
  for (const [file, chunk] of Object.entries(chunks)) {
    const path = join(dir, file);
    if (!existsSync(path))
      fail(`client trace names dist/client/${file}, which does not exist — stale trace`);
    if (sha256(readFileSync(path)) !== chunk.sha256) {
      fail(`dist/client/${file} does not match its trace hash — stale trace`);
    }
    for (const id of chunk.modules) {
      if (id.startsWith("\0")) {
        const hit = VIRTUAL_MODULE_PACKAGES.find(([re]) => re.test(id));
        if (!hit) {
          fail(
            `client chunk ${file} contains virtual module ${JSON.stringify(id)} of unknown origin`,
          );
        }
        modules.push(join(REPO, "node_modules", hit[1], "package.json"));
      } else {
        modules.push(join(REPO, id));
      }
    }
  }
  return modules;
}

/**
 * overrides/npm-inlined.json: packages a dependency inlined into its own build
 * that are not installed anywhere, mapped to the host that inlined them. The
 * version, licence and text are read from the host's own third-party notices
 * file, so the table holds only the attribution, which the sourcemap path
 * loses. An entry nothing used fails the build.
 *
 * A host with no notices file needs `version` and `license` in the entry, and
 * the text in overrides/npm/. The version must match the one in the sourcemap
 * path, so a host upgrade that inlines another version fails here.
 *
 * `publishedIn` is for a workspace package the same project never publishes by
 * itself: the host's own licence covers it, and the host has no notices file
 * for it. It must share the host's npm scope, so it can't be used to put a
 * third party's code under the wrong licence.
 */
const inlinedTable = (() => {
  const path = join(OVERRIDES_DIR, "npm-inlined.json");
  const table = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  delete table.$comment;
  return { table, used: new Set() };
})();

/** The version in a pnpm store path (`.pnpm/ajv@8.18.0/…`), or undefined for a path without one. */
function inlinedVersion(name, mod) {
  const store = `/.pnpm/${name.replace("/", "+")}@`;
  const path = mod.split("\\").join("/");
  const at = path.lastIndexOf(store);
  return at < 0 ? undefined : /^[^/_(]+/.exec(path.slice(at + store.length))?.[0];
}

function inlinedComponent(name, bundle, mod) {
  const entry = inlinedTable.table[name];
  if (!entry) {
    fail(
      `bundle ${bundle} contains ${name} (via ${relative(REPO, mod)}), which is not installed — a dependency ` +
        "inlined it, or inlined another version than the installed one. Add it to scripts/third-party-notices/overrides/npm-inlined.json with the host package.",
    );
  }
  inlinedTable.used.add(name);
  if (entry.publishedIn) {
    const scope = /^@[^/]+\//.exec(name)?.[0];
    if (!scope || !entry.publishedIn.startsWith(scope)) {
      fail(`${name} is mapped to ${entry.publishedIn} by publishedIn, but they share no npm scope`);
    }
    const host = join(REPO, "node_modules", entry.publishedIn);
    if (!existsSync(join(host, "package.json"))) fail(`${entry.publishedIn} is not installed`);
    return {
      ...readNpmPackage(host),
      name,
      textSource: `${entry.publishedIn} (published only as part of it)`,
      includedIn: [],
    };
  }
  if (entry.version) {
    if (inlinedVersion(name, mod) !== entry.version) {
      fail(
        `${name} is listed as ${entry.version} in npm-inlined.json, but ${relative(REPO, mod)} does not ` +
          "name that version. Check what the host inlined now, and its licence text.",
      );
    }
    return {
      name,
      version: entry.version,
      license: entry.license,
      repository: "",
      texts: [],
      includedIn: [],
    };
  }
  const hostRoot = join(REPO, "node_modules", entry.inlinedBy);
  const hostFiles = existsSync(hostRoot) ? findVendoredLicenceFiles(hostRoot) : [];
  const esc = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  for (const file of hostFiles) {
    const text = readFileSync(join(hostRoot, file), "utf8").replace(/\r\n?/g, "\n");
    const m = new RegExp(
      `^Name: ${esc}\\nVersion: (.+)\\nLicense: (.+)\\n([\\s\\S]*?)(?:\\n---\\n|(?![\\s\\S]))`,
      "m",
    ).exec(text);
    if (!m) continue;
    const body = /License Text:\n===\n([\s\S]*)$/.exec(m[3])?.[1];
    if (!body?.trim()) {
      fail(`${entry.inlinedBy}'s ${file} lists ${name} without its licence text`);
    }
    return {
      name,
      version: m[1].trim(),
      license: m[2].trim(),
      repository: (/^Repository: (.+)$/m.exec(m[3])?.[1]?.trim() ?? "").replace(/^undefined$/, ""),
      texts: [{ file, text: normalizeText(body) }],
      textSource: `${entry.inlinedBy}/${file} (inlined by ${entry.inlinedBy})`,
      includedIn: [],
    };
  }
  fail(`${name} is mapped to ${entry.inlinedBy}, whose third-party notices do not list it`);
}

/** `{ components, byBundle }`: one component per name@version, tagged with the bundles holding it. */
function collectNpm() {
  const bundles = collectBundleModules();
  const byKey = new Map();
  const byBundle = new Map();
  const pkgCache = new Map(); // ~2,300 modules but ~270 package roots
  for (const [bundle, modules] of bundles) {
    const keys = new Set();
    for (const mod of modules) {
      const hit = packageRootOf(mod);
      if (!hit) {
        // esbuild chains a dependency's own sourcemap, so a source can name a
        // file from the dependency's repo, and a crafted one can even resolve
        // into our src/. So first-party means a REAL file under src/: anything
        // else would be mis-read as ours and its package silently dropped.
        const rel = relative(REPO, mod).split("\\").join("/");
        if (!rel.startsWith("src/") || !existsSync(mod)) {
          fail(
            `bundle ${bundle} has a source that is neither in node_modules nor a file in src/: ${rel}`,
          );
        }
        continue;
      }
      let root = hit.root;
      if (!existsSync(join(root, "package.json"))) {
        // Same chaining: a dependency that inlined ANOTHER package into its own
        // dist reports it under a path that only existed in its build tree
        // (@hocuspocus/server → .../node_modules/node_modules/lib0). That code
        // ships too, so attribute it to the installed package of that name,
        // unless the path names a version that is not the installed one.
        root = join(REPO, "node_modules", hit.name);
        const inlined = inlinedVersion(hit.name, mod);
        if (
          !existsSync(join(root, "package.json")) ||
          (inlined && inlined !== readNpmPackage(root).version)
        ) {
          const c = inlinedComponent(hit.name, bundle, mod);
          const key = `${c.name}@${c.version}`;
          if (!byKey.has(key)) byKey.set(key, c);
          if (!byKey.get(key).includedIn.includes(bundle)) byKey.get(key).includedIn.push(bundle);
          keys.add(key);
          continue;
        }
      }
      if (!pkgCache.has(root)) pkgCache.set(root, readNpmPackage(root));
      const pkg = pkgCache.get(root);
      const key = `${pkg.name}@${pkg.version}`;
      if (!byKey.has(key)) byKey.set(key, { ...pkg, includedIn: [] });
      const c = byKey.get(key);
      if (!c.includedIn.includes(bundle)) c.includedIn.push(bundle);
      keys.add(key);
    }
    byBundle.set(bundle, keys);
  }
  const components = [...byKey.values()];
  for (const c of components) c.includedIn.sort(byCodeUnit);
  if (components.length === 0) fail("no npm packages found in any bundle — the trace is broken");
  const unusedInlined = Object.keys(inlinedTable.table).filter((n) => !inlinedTable.used.has(n));
  if (unusedInlined.length > 0) {
    fail(
      `unused npm-inlined.json entries: ${unusedInlined.join(", ")} — no bundle contains them now. Delete them.`,
    );
  }
  applyOverrides(components, loadOverrides("npm"), "npm");

  // Positive anchors: prove the tsup and Vite traces each still see real
  // packages AND that licence text is still being read, not merely names.
  for (const [bundle, name] of [
    ["server", "yjs"],
    ["client", "svelte"],
  ]) {
    const c = components.find((x) => x.name === name && x.includedIn.includes(bundle));
    if (!c)
      fail(`anchor ${name} not found in the ${bundle} bundle — the ${bundle} trace is broken`);
    if (!c.texts.some((t) => t.text.includes(PERMISSIVE_TEXT))) {
      fail(`anchor ${name} has no MIT text — licence files are not being read`);
    }
  }
  return { components, byBundle };
}

/**
 * This script reads only tauri.conf.json, so refuse any overlay that could add
 * resources or features it never sees (see config-overlays.mjs). A file named
 * tauri.<platform>.conf.json is merged by its name, others through --config.
 */
function refuseTauriConfigOverlays() {
  const overlays = readdirSync(join(REPO, "src-tauri"))
    .filter((f) => /^tauri\..+\.conf\.json5?$/.test(f) || /^Tauri(\..+)?\.toml$/.test(f))
    .map((f) => [f, () => readFileSync(join(REPO, "src-tauri", f), "utf8")]);
  const merged = process.env.TAURI_CONFIG;
  if (merged) overlays.push(["TAURI_CONFIG", () => merged]);
  for (const [name, read] of overlays) {
    let uncovered;
    try {
      uncovered = uncoveredOverlaySettings(JSON.parse(read()));
    } catch {
      uncovered = ["(not readable as JSON)"];
    }
    if (uncovered.length > 0) {
      fail(
        `Tauri config overlay ${name} sets ${uncovered.join(", ")}; the notices read only ` +
          "tauri.conf.json. Teach desktopBundles and walkCrates to merge it first.",
      );
    }
  }
}

/** Bundles the desktop app ships, read from tauri.conf.json's resources so a new one cannot be missed. */
function desktopBundles(npm) {
  refuseTauriConfigOverlays();
  const conf = JSON.parse(readFileSync(join(REPO, "src-tauri", "tauri.conf.json"), "utf8"));
  const names = [];
  const resources = conf.bundle?.resources ?? {};
  if (Array.isArray(resources))
    fail("tauri.conf.json bundle.resources is a list; expected the map form");
  for (const src of Object.keys(resources)) {
    if (FIRST_PARTY_RESOURCES.has(src)) continue;
    const m = /^\.\.\/dist\/([^/]+)\/$/.exec(src);
    if (!m) {
      fail(
        `tauri.conf.json ships resource ${src}, which is neither a traced dist bundle nor in ` +
          "FIRST_PARTY_RESOURCES. Trace it, or add it there with why it needs no notice.",
      );
    }
    if (!npm.byBundle.has(m[1])) fail(`tauri.conf.json ships dist/${m[1]}/ but no trace covers it`);
    names.push(m[1]);
  }
  if (names.length === 0) fail("tauri.conf.json bundle.resources names no dist bundle");
  const bins = [...(conf.bundle?.externalBin ?? [])].sort(byCodeUnit);
  if (JSON.stringify(bins) !== JSON.stringify(EXPECTED_EXTERNAL_BINS)) {
    fail(
      `tauri.conf.json externalBin is ${JSON.stringify(bins)}; the notices cover exactly ` +
        `${JSON.stringify(EXPECTED_EXTERNAL_BINS)}. A new binary needs its own section.`,
    );
  }
  return names.sort(byCodeUnit);
}

function npmForBundles(npm, bundles) {
  return npm.components
    .filter((c) => c.includedIn.some((b) => bundles.includes(b)))
    .map((c) => ({ ...c, includedIn: c.includedIn.filter((b) => bundles.includes(b)) }));
}

// ── Rust ────────────────────────────────────────────────────────────────────

function hostTriple() {
  const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const m = /^host:\s*(.+)$/m.exec(out);
  if (!m) fail("could not read the host triple from `rustc -vV`");
  return m[1].trim();
}

/**
 * The crates linked for one target: `[{ pkg, label }]`, one per root that
 * reaches the crate. Follows only edges with a normal (kind: null) entry, so
 * build- and dev-dependencies, and anything reachable only through them, are
 * left out. Proc-macro crates stay in: they are normal dependencies that run at
 * compile time, and listing them over-attributes harmlessly.
 */
function walkCrates(triple) {
  // `cargo metadata` resolves default features. Features passed to the Tauri
  // build (tauri.conf.json build.features; the release matrix args are pinned
  // by the wiring test) would link crates this walk never sees.
  refuseTauriConfigOverlays();
  const tauriConf = JSON.parse(readFileSync(join(REPO, "src-tauri", "tauri.conf.json"), "utf8"));
  if (tauriConf.build?.features?.length) {
    fail(
      `tauri.conf.json build.features is ${JSON.stringify(tauriConf.build.features)}; walkCrates resolves ` +
        "default features only. Pass those features to cargo metadata here before enabling them.",
    );
  }
  const out = [];
  for (const { manifest, label } of RUST_ROOTS) {
    const meta = JSON.parse(
      execFileSync(
        "cargo",
        [
          "metadata",
          "--format-version",
          "1",
          "--locked",
          "--filter-platform",
          triple,
          "--manifest-path",
          join(REPO, manifest),
        ],
        { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      ),
    );
    const packages = new Map(meta.packages.map((p) => [p.id, p]));
    const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
    const rootId = meta.resolve.root;
    const seen = new Set([rootId]);
    const queue = [rootId];
    while (queue.length > 0) {
      const node = nodes.get(queue.shift());
      for (const dep of node?.deps ?? []) {
        if (!dep.dep_kinds.some((k) => k.kind === null)) continue;
        if (seen.has(dep.pkg)) continue;
        seen.add(dep.pkg);
        queue.push(dep.pkg);
      }
    }
    seen.delete(rootId);
    if (seen.size === 0) fail(`${manifest} resolved to zero dependencies for ${triple}`);
    for (const id of seen) out.push({ pkg: packages.get(id), label });
  }
  return out;
}

/**
 * Crate names another release target links but this one does not: an override
 * for one of those is "used elsewhere". A crate linked HERE whose override went
 * unused is never exempt — its published files are the same on every target, so
 * it now ships its own text and the override is stale.
 */
function crateNamesOnlyElsewhere(triple, linkedHere) {
  const here = new Set(linkedHere);
  const names = new Set();
  for (const t of RELEASE_TRIPLES) {
    if (t === triple) continue;
    for (const { pkg } of walkCrates(t)) if (!here.has(pkg.name)) names.add(pkg.name);
  }
  return names;
}

const NATIVE_OBJECT_RE = /\.(a|dll|dylib|lib|o|obj|so)$/i;

/**
 * Code a crate compiles INTO the binary from a non-Rust file: tauri-plugin-sentry
 * include_str!s a 351 KB minified @sentry/browser build. Only code-like targets
 * over 4 KB count; README and test-data includes are not shipped code.
 *
 * Scope, deliberately narrow: an include_str!/include_bytes! of a LITERAL path.
 * It does not see include!/concat!(env!("OUT_DIR"), ...), proc-macro templates
 * (tauri's own serialize-to-javascript #[default_template("...js")]), or
 * build.rs output. What those reach today is tauri's own code, under tauri's own
 * licence; a third-party file arriving that way would go unseen.
 */
const EMBEDDED_CODE_RE = /\.(c?js|mjs|wasm|css|html?)$/i;

/** crate dir → ships native objects or embedded code; check-crates walks four triples. */
const foreignCodeScan = new Map();

function embedsCode(dir) {
  const rs = walkFiles(dir).filter(
    (f) =>
      f.endsWith(".rs") &&
      !/[\\/](target|tests?|examples|benches)[\\/]/.test(`/${relative(dir, f)}`),
  );
  for (const f of rs) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/include_(?:str|bytes)!\s*\(\s*"([^"]+)"\s*\)/g)) {
      if (!EMBEDDED_CODE_RE.test(m[1])) continue;
      const target = resolve(dirname(f), m[1]);
      if (existsSync(target) && statSync(target).size > 4096) return true;
    }
  }
  return false;
}

function hasNativeObjects(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      // Test fixtures and examples never link (libloading ships tests/*.dll).
      if (/^(target|tests?|examples|benches)$/.test(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      if (hasNativeObjects(join(dir, entry.name))) return true;
    } else if (NATIVE_OBJECT_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

/**
 * A crate can ship prebuilt native objects whose code is not the crate
 * author's: webview2-com-sys statically links Microsoft's
 * WebView2LoaderStatic.lib. Licence files at the crate root say nothing about
 * that, so every linked crate that ships a native object must be recorded in
 * native-code.json, either with the text of whoever wrote those objects
 * (`extraText`, an override-format file under overrides/) or with why its own
 * licence already covers them. An entry no release target needs fails too.
 */
function applyNativeCode(crates, elsewhere) {
  const doc = JSON.parse(readFileSync(NATIVE_CODE, "utf8"));
  const entries = doc.entries ?? {};
  const used = new Set();
  const missing = [];
  for (const c of crates) {
    if (!foreignCodeScan.has(c.dir)) {
      foreignCodeScan.set(c.dir, hasNativeObjects(c.dir) || embedsCode(c.dir));
    }
    if (!foreignCodeScan.get(c.dir)) continue;
    const entry = entries[c.name];
    if (!entry) {
      missing.push(`${c.name}@${c.version}`);
      continue;
    }
    if (!entry.why) fail(`native-code.json entry ${c.name} has no "why"`);
    used.add(c.name);
    if (entry.extraText) {
      const extra = parseOverrideFile(join(OVERRIDES_DIR, entry.extraText), entry.extraText);
      c.texts = [
        ...c.texts,
        { file: `overrides/${entry.extraText}`, text: extra.text, vendored: true },
      ];
      c.notes = [...(c.notes ?? []), extra.note ?? entry.why];
    }
  }
  if (missing.length > 0) {
    fail(
      `linked crate(s) ship prebuilt native objects or embed non-Rust code not recorded in ${relative(REPO, NATIVE_CODE)}:\n  ` +
        `${missing.join("\n  ")}\nFind out whose code the objects are, and record their licence or why the crate's covers them.`,
    );
  }
  const stale = Object.keys(entries).filter((name) => !used.has(name) && !elsewhere.has(name));
  if (stale.length > 0) {
    fail(
      `stale ${relative(REPO, NATIVE_CODE)} entries (no linked crate ships native objects under them): ${stale.join(", ")}`,
    );
  }
}

function collectCrates(triple) {
  const byId = new Map();
  for (const { pkg: p, label } of walkCrates(triple)) {
    if (!byId.has(p.id)) {
      byId.set(p.id, {
        name: p.name,
        version: p.version,
        license: p.license ?? (p.license_file ? `SEE LICENSE IN ${p.license_file}` : "UNKNOWN"),
        repository: p.repository ?? "",
        dir: dirname(p.manifest_path),
        texts: readComponentTexts(dirname(p.manifest_path), p.license_file ? [p.license_file] : []),
        includedIn: [],
      });
    }
    const c = byId.get(p.id);
    if (!c.includedIn.includes(label)) c.includedIn.push(label);
  }
  const crates = [...byId.values()];
  const elsewhere = crateNamesOnlyElsewhere(
    triple,
    crates.map((c) => c.name),
  );
  applyNativeCode(crates, elsewhere);
  applyOverrides(crates, loadOverrides("cargo"), "cargo", elsewhere);
  const tauri = crates.find((c) => c.name === "tauri");
  if (!tauri) fail("anchor crate tauri not found — the cargo walk is broken");
  if (!tauri.texts.some((t) => t.text.includes("Apache License"))) {
    fail("anchor crate tauri has no Apache-2.0 text — crate licence files are not being read");
  }
  return { crates, elsewhere };
}

/**
 * The Rust standard library is statically linked into both binaries but is not
 * a crate `cargo metadata` reports. Its text comes from overrides/rust/std.txt
 * because the sysroot copy ships only with the rust-docs component, which CI's
 * minimal toolchain does not install.
 */
function rustStd() {
  const overrides = loadOverrides("rust");
  const std = overrides.get("std");
  if (!std) fail("overrides/rust/std.txt is missing");
  const version = /^rustc\s+(\S+)/.exec(execFileSync("rustc", ["-V"], { encoding: "utf8" }))?.[1];
  if (!version) fail("could not read the rustc version");
  return {
    name: "Rust standard library",
    version,
    license: "MIT OR Apache-2.0",
    repository: "https://github.com/rust-lang/rust",
    texts: [{ file: "overrides/rust/std.txt", text: std.text }],
    textSource: std.source,
    notes: std.note ? [std.note] : [],
    includedIn: RUST_ROOTS.map((r) => r.label),
  };
}

function nodeRuntime(triple) {
  const isWindows = triple.includes("windows");
  const sidecar = join(
    REPO,
    "src-tauri",
    "binaries",
    `node-sidecar-${triple}${isWindows ? ".exe" : ""}`,
  );
  const licencePath = join(REPO, "src-tauri", "binaries", `node-sidecar-${triple}.LICENSE`);
  if (!existsSync(licencePath)) {
    fail(
      `${relative(REPO, licencePath)} is missing — run \`node scripts/download-node-sidecar.mjs --target ${triple}\`, ` +
        "which extracts Node's LICENSE beside the binary",
    );
  }
  const marker = existsSync(`${sidecar}.version`)
    ? readFileSync(`${sidecar}.version`, "utf8").trim()
    : null;
  if (marker !== DEFAULT_NODE_VERSION) {
    fail(
      `sidecar version marker says ${marker ?? "nothing"}, pin is ${DEFAULT_NODE_VERSION} — re-run the download`,
    );
  }
  const text = normalizeText(readFileSync(licencePath, "utf8"));
  if (!text.includes("Node.js is licensed for use as follows")) {
    fail(`${relative(REPO, licencePath)} does not look like Node's LICENSE`);
  }
  return {
    name: "Node.js",
    version: DEFAULT_NODE_VERSION,
    license: "MIT, plus the licences of the components Node.js bundles (listed in its text)",
    repository: "https://github.com/nodejs/node",
    texts: [{ file: "LICENSE", text }],
    includedIn: ["node-sidecar"],
  };
}

/**
 * The crates compiled into the page-layout engine, and the Rust standard
 * library it links, from the notices its own build wrote. Refused unless they
 * describe the module this build ships.
 */
function pmdEngine() {
  const wasm = join(DIST, "server", "pmd-web", "pmd.wasm");
  if (!existsSync(wasm))
    fail("dist/server/pmd-web/pmd.wasm is missing — tsup did not copy the engine");
  const doc = JSON.parse(readFileSync(ENGINE_NOTICES, "utf8"));
  if (doc.wasmSha256 !== sha256(readFileSync(wasm))) {
    fail(
      `${relative(REPO, ENGINE_NOTICES)} describes a different pmd.wasm — rebuild with scripts/build-pmd-wasm.mjs`,
    );
  }
  const crates = doc.crates.map((c) => ({ ...c, includedIn: [ENGINE_LABEL] }));
  for (const c of crates) {
    if (!licenceCovered(c.license, c.texts))
      fail(`engine crate ${c.name} ships no full licence text`);
  }
  if (!crates.some((c) => c.name === "harfrust"))
    fail("anchor crate harfrust not in the engine notices");
  const std = loadOverrides("rust").get("std");
  if (!std) fail("overrides/rust/std.txt is missing");
  const version = /^rustc\s+(\S+)/.exec(doc.rustc ?? "")?.[1];
  if (!version) fail(`${relative(REPO, ENGINE_NOTICES)} names no rustc version`);
  crates.push({
    name: "Rust standard library",
    version,
    license: "MIT OR Apache-2.0",
    repository: "https://github.com/rust-lang/rust",
    texts: [{ file: "overrides/rust/std.txt", text: std.text }],
    textSource: std.source,
    notes: std.note ? [std.note] : [],
    includedIn: [ENGINE_LABEL],
  });
  const hb = harfbuzzSubset();
  if (!licenceCovered(hb.license, hb.texts))
    fail("harfbuzz-subset's vendored LICENSE does not cover its licence");
  crates.push(hb);
  return crates;
}

/** The font rebuild's HarfBuzz module, refused unless dist ships the pinned copy. */
function harfbuzzSubset() {
  const dir = join(DIST, "server", "file-io", "harfbuzz-subset");
  const pin = JSON.parse(readFileSync(join(HB_DIR, "pin.json"), "utf8"));
  for (const f of ["harfbuzz-subset.wasm", "pin.json", "LICENSE"]) {
    if (!existsSync(join(dir, f)))
      fail(
        `dist/server/file-io/harfbuzz-subset/${f} is missing — tsup did not copy the font rebuild`,
      );
  }
  if (sha256(readFileSync(join(dir, "harfbuzz-subset.wasm"))) !== pin.sha256)
    fail("dist/server/file-io/harfbuzz-subset/harfbuzz-subset.wasm does not match its pin");
  return {
    name: "harfbuzz-subset (harfbuzzjs)",
    version: pin.version,
    license: "MIT AND MIT-Modern-Variant AND Unicode-3.0 AND (MIT OR NCSA)",
    repository: "https://github.com/harfbuzz/harfbuzzjs",
    texts: [
      {
        file: "vendor/harfbuzz-subset/LICENSE",
        // The component's own licence, as harfbuzzjs ships it: not `vendored`,
        // which marks an aggregate a package carries for code it bundled.
        text: readFileSync(join(HB_DIR, "LICENSE"), "utf8"),
      },
    ],
    notes: [
      "HarfBuzz's subsetter compiled to WebAssembly, copied unmodified from the npm package.",
    ],
    includedIn: [HB_LABEL],
  };
}

// ── Output ──────────────────────────────────────────────────────────────────

function header(kind, extra = [], extraNotes = []) {
  const { version } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  // The release's own tag, not master: each version's licence terms are its own.
  return [
    `THIRD-PARTY SOFTWARE NOTICES — Tandem ${version} (${kind})`,
    ...extra,
    "",
    "Generated at build time by scripts/third-party-notices/generate.mjs from what this build",
    "actually contains. Do not edit.",
    "",
    "Tandem itself is licensed under the Business Source License 1.1, published at",
    `https://github.com/bloknayrb/tandem/blob/v${version}/LICENSE. The software listed below is`,
    "not Tandem's: each component is included under its own licence, whose text follows.",
    "",
    "Not repeated here: the bundled fonts' licences (SIL Open Font License 1.1), which ship",
    "in the client's fonts/ folder and the server's pmd-starter-fonts/ folder; Tandem's own",
    "box font, CC0 1.0, whose text is in the latter; and the reply-sound recordings,",
    "excerpts of the Versilian Community Sample Library dedicated to the public domain under",
    "CC0 1.0, credited in the client's chimes/LICENSE-VCSL.txt.",
    ...extraNotes,
    "",
    "",
  ].join("\n");
}

/**
 * The crate half of desktop mode, for every release triple, with no Node
 * sidecar needed. CI `check` runs it so a dependency bump that needs a new
 * override, native-code or reviewed-licence entry (or leaves one stale) fails
 * the PR, not the release matrix after tagging. Writes only its report under
 * dist/.third-party/.
 */
function runCheckCrates() {
  for (const triple of RELEASE_TRIPLES) {
    const { crates, elsewhere } = collectCrates(triple);
    checkFlagged(`crates-${triple}`, [["crate", crates]], elsewhere);
    process.stderr.write(`[third-party-notices] ${triple}: ${crates.length} crates checked\n`);
  }
}

/**
 * Every component whose licence is not plainly permissive must be recorded in
 * reviewed-licences.json under its exact licence expression, so a new
 * copyleft, unknown or unallowlisted dependency fails the build instead of
 * shipping without anyone having looked at it. Recording one is a decision for
 * the project owner, not for this script. The full list is also written to
 * dist/.third-party/report-<mode>.json.
 */
/** An entry counts only once its status records the owner's acceptance: `accepted <date>: …`. */
function isAccepted(entry) {
  return typeof entry?.status === "string" && /^accepted \d{4}-\d{2}-\d{2}\b/.test(entry.status);
}

function checkFlagged(mode, sections, onlyElsewhere = new Set()) {
  const flagged = [];
  for (const [section, components] of sections) {
    for (const c of components) {
      const cls = classifyLicence(c.license);
      if (cls !== "permissive") {
        flagged.push({
          section,
          name: c.name,
          version: c.version,
          license: c.license,
          class: cls,
          includedIn: c.includedIn,
        });
      }
    }
  }
  flagged.sort(
    (a, b) =>
      byCodeUnit(a.section, b.section) ||
      byCodeUnit(a.name, b.name) ||
      byCodeUnit(a.version, b.version),
  );
  mkdirSync(TRACE_DIR, { recursive: true });
  writeFileSync(join(TRACE_DIR, `report-${mode}.json`), `${JSON.stringify(flagged, null, 2)}\n`);

  const reviewed = JSON.parse(readFileSync(REVIEWED_LICENCES, "utf8")).entries ?? {};
  const unrecorded = [];
  const used = new Set();
  for (const f of flagged) {
    const key = `${f.section}:${f.name}`;
    used.add(key);
    if (reviewed[key]?.license !== f.license) {
      unrecorded.push(`[${f.class}] ${key}@${f.version} — ${f.license}`);
    } else if (!isAccepted(reviewed[key])) {
      // Recorded but not yet decided: an entry is the owner's answer, not a note that one is owed.
      unrecorded.push(`[awaiting the owner] ${key}@${f.version} — ${f.license}`);
    }
  }
  if (unrecorded.length > 0) {
    fail(
      `${unrecorded.length} component(s) carry a licence outside the permissive allowlist and are not ` +
        `recorded, with that exact licence, in ${relative(REPO, REVIEWED_LICENCES)}:\n  ${unrecorded.join("\n  ")}\n` +
        "Bring them to the project owner; record each only once someone has looked.",
    );
  }
  // npm entries only in npm mode, the one that sees every npm bundle (desktop
  // mode sees only the bundles the desktop ships);
  // crate entries only in desktop mode, and not for crates only another target links.
  const stale = Object.keys(reviewed).filter((key) => {
    if (used.has(key)) return false;
    if (key.startsWith("npm:") || key.startsWith("engine:")) return mode === "npm";
    return mode !== "npm" && !onlyElsewhere.has(key.slice("crate:".length));
  });
  if (stale.length > 0) {
    fail(
      `stale ${relative(REPO, REVIEWED_LICENCES)} entries (nothing ships them now): ${stale.join(", ")}`,
    );
  }
  if (flagged.length > 0) {
    process.stderr.write(
      `[third-party-notices] ${flagged.length} component(s) outside the permissive allowlist, all recorded in reviewed-licences.json\n`,
    );
  }
}

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content.endsWith("\n") ? content : `${content}\n`);
  process.stderr.write(
    `[third-party-notices] wrote ${relative(REPO, path)} (${statSync(path).size} bytes)\n`,
  );
}

const NPM_TITLE = "JavaScript packages bundled into Tandem";

// Every check runs before the first write, so a failing run leaves no
// freshly written file that looks like a good one.
function runNpm() {
  const npm = collectNpm();
  const desktop = npmForBundles(npm, desktopBundles(npm));
  const engine = pmdEngine();
  checkFlagged("npm", [
    ["npm", npm.components],
    ["engine", engine],
  ]);
  writeFile(
    NPM_NOTICES,
    `${header("npm package") + renderSection("npm", NPM_TITLE, npm.components)}\n${renderSection("engine", ENGINE_TITLE, engine)}`,
  );
  // Placeholder so a plain `npm run build` leaves a desktop resource in place for
  // `cargo test`'s tauri_build check. It carries the marker that verify-desktop
  // refuses, so it can never pass for the real file in a release.
  writeFile(
    DESKTOP_NOTICES,
    header("desktop app — INCOMPLETE", [
      `${DESKTOP_PLACEHOLDER_MARKER}: written by \`npm run build\`. The desktop build's`,
      "beforeBuildCommand replaces this file with the complete notices.",
    ]) +
      renderSection("npm", NPM_TITLE, desktop) +
      "\n" +
      renderSection("engine", ENGINE_TITLE, engine),
  );
}

function runDesktop() {
  const triple = process.env.TAURI_ENV_TARGET_TRIPLE || getArg("--target") || hostTriple();
  const npm = collectNpm();
  const desktop = npmForBundles(npm, desktopBundles(npm));
  const { crates, elsewhere } = collectCrates(triple);
  const engine = pmdEngine();
  const std = rustStd();
  const node = nodeRuntime(triple);
  checkFlagged(
    "desktop",
    [
      ["npm", desktop],
      ["crate", crates],
      ["engine", engine],
    ],
    elsewhere,
  );
  writeFile(
    DESKTOP_NOTICES,
    header(
      "desktop app",
      [`Target: ${triple}`],
      [
        "",
        ...(triple.includes("windows")
          ? ["Also not listed: code the NSIS and WiX installers themselves carry."]
          : []),
        ...(triple.includes("linux")
          ? ["Also not listed: the AppImage runtime, which the AppImage format itself carries."]
          : []),
        ...(triple.includes("linux")
          ? [
              "The Linux AppImage also bundles system libraries (GTK, WebKitGTK, GStreamer with",
              "the plugins that play sound, PulseAudio's client library, and their",
              "dependencies) taken from the build machine's distribution, under the licences of",
              "that distribution's packages.",
            ]
          : []),
        // MPL-2.0 §3.2(a): an executable must tell recipients where the source is.
        ...(crates.some((c) => /\bMPL-2\.0\b/.test(c.license))
          ? [
              "",
              "Components licensed under the Mozilla Public License 2.0 are included unmodified.",
              "Their source code is available from crates.io at the name and version listed",
              "below (https://crates.io/crates/<name>/<version>).",
            ]
          : []),
      ],
    ) +
      renderSection("npm", NPM_TITLE, desktop) +
      "\n" +
      renderSection("engine", ENGINE_TITLE, engine) +
      "\n" +
      renderSection(
        "crate",
        "Rust crates linked into the desktop app and tandem-reaper (with their compile-time proc-macro crates)",
        crates,
      ) +
      "\n" +
      renderSection("rust", "Rust standard library", [std]) +
      "\n" +
      renderSection("node", "Node.js runtime (binaries/node-sidecar)", [node]),
  );
}

function runVerifyDesktop() {
  const triple = getArg("--target");
  if (!triple) fail("verify-desktop needs --target <triple>");
  if (!existsSync(DESKTOP_NOTICES)) fail(`${relative(REPO, DESKTOP_NOTICES)} does not exist`);
  const text = readFileSync(DESKTOP_NOTICES, "utf8");
  if (text.includes(DESKTOP_PLACEHOLDER_MARKER)) {
    fail(
      "the desktop notices are still the npm-build placeholder — beforeBuildCommand did not run desktop mode",
    );
  }
  for (const needle of [
    `Target: ${triple}`,
    "Rust crates linked",
    "Rust standard library",
    "Node.js is licensed for use as follows",
  ]) {
    if (!text.includes(needle)) fail(`desktop notices lack ${JSON.stringify(needle)}`);
  }
  // tauri-build copies each declared resource into the target directory at
  // compile time. A byte-identical copy there proves the resource path in
  // tauri.conf.json resolved to this file for this build.
  const staged = [
    join(REPO, "src-tauri", "target", triple, "release", "THIRD_PARTY_NOTICES.txt"),
    join(REPO, "src-tauri", "target", "release", "THIRD_PARTY_NOTICES.txt"),
  ].filter(existsSync);
  if (staged.length === 0)
    fail(`no staged THIRD_PARTY_NOTICES.txt under src-tauri/target for ${triple}`);
  for (const path of staged) {
    if (readFileSync(path, "utf8") !== text)
      fail(`${relative(REPO, path)} differs from ${relative(REPO, DESKTOP_NOTICES)}`);
  }
  process.stderr.write(`[third-party-notices] desktop notices verified for ${triple}\n`);
}

function runVerifyPack() {
  // One fixed command string through the shell: npm is a .cmd shim on Windows,
  // and an args array with `shell: true` is deprecated (DEP0190).
  const res = spawnSync("npm pack --dry-run --json --ignore-scripts", {
    cwd: REPO,
    encoding: "utf8",
    shell: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) fail(`npm pack --dry-run failed:\n${res.stderr}`);
  const files = JSON.parse(res.stdout)[0].files.map((f) => f.path);
  if (!files.includes("dist/THIRD_PARTY_NOTICES.txt"))
    fail("the npm tarball does not include dist/THIRD_PARTY_NOTICES.txt");
  // Sourcemaps are build inputs (the trace above reads them), not runtime ones:
  // nothing starts Node with --enable-source-maps, and they were most of the
  // tarball's size (#1825). package.json's `files` excludes them.
  const leaked = files.filter(
    (f) =>
      f.startsWith("dist/desktop/") || f.startsWith("dist/.third-party/") || f.endsWith(".map"),
  );
  if (leaked.length > 0) fail(`the npm tarball includes build-only files: ${leaked.join(", ")}`);
  const notices = readFileSync(NPM_NOTICES, "utf8");
  if (!notices.includes(PERMISSIVE_TEXT))
    fail("dist/THIRD_PARTY_NOTICES.txt carries no licence text");
  process.stderr.write("[third-party-notices] npm tarball includes the notices\n");
}

const MODES = {
  "check-crates": runCheckCrates,
  npm: runNpm,
  desktop: runDesktop,
  "verify-desktop": runVerifyDesktop,
  "verify-pack": runVerifyPack,
};
const mode = process.argv[2];
if (!MODES[mode]) fail(`usage: generate.mjs <${Object.keys(MODES).join("|")}>`);
MODES[mode]();
