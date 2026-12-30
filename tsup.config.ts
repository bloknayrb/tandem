import { copyFileSync, cpSync, mkdirSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { join } from "node:path";
import { defineConfig } from "tsup";
import { ACP_ENABLED, CODEX_AGENT_ENABLED } from "./src/shared/acp/contract.js";
import { OWNERSHIP_ENABLED } from "./src/shared/constants.js";

const require = createRequire(import.meta.url);
const pkg = require("./package.json") as { version: string };
const mcpSdkPkg = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "node_modules/@modelcontextprotocol/server/package.json"),
    "utf8",
  ),
) as { version: string };

// License gate (ADR-040): on since v1.0 (dark in every earlier release). Injected as
// __LICENSE_GATE_ENABLED__ into every bundle whose tree imports src/server/license/*
// (server + cli today). Flips together with LICENSE_UPDATE_ENDPOINT in src-tauri/src/lib.rs;
// tests/docs/license-flip-consts.test.ts refuses a half-flip.
const LICENSE_GATE_ENABLED = true;
// An armed gate ships only from v1.0 (#2708 review): a 0.x build cut after the
// flip would enforce licensing in a release every doc calls free. Pinned at
// `check` time by tests/docs/license-flip-consts.test.ts.
const pkgMajor = Number.parseInt(pkg.version.split(".")[0], 10);
// A malformed version (NaN major) is refused too: `NaN < 1` is false.
if (LICENSE_GATE_ENABLED && !(Number.isInteger(pkgMajor) && pkgMajor >= 1)) {
  throw new Error(
    `tsup.config.ts: LICENSE_GATE_ENABLED is true but package.json is ${pkg.version}; the licence gate ships only at 1.0.0 or later.`,
  );
}

// Multi-session document ownership (#2358, ADR-054): on since the flip.
// The value lives in src/shared/constants.ts and is only carried into the server and
// cli bundles here, as __OWNERSHIP_ENABLED__, so a release ignores TANDEM_OWNERSHIP.
// Derived from the literal and nothing else: no environment variable is read for
// it, so a shell export cannot build a half-on bundle. A `check` step boots the
// built server and proves it is on by this define, not by the variable.
// Only the server bundle reaches src/server/ownership-flag.ts today; the cli
// block carries it too so a future cli import cannot read a bare free global.
const OWNERSHIP_DEFINE = JSON.stringify(OWNERSHIP_ENABLED);

// Managed OpenCode via ACP (#2764, ADR-060): on since 1.2. Injected into
// server + cli bundles only.
const ACP_DEFINE = JSON.stringify(ACP_ENABLED);
// Codex as one of those agents (ADR-060). Same rules.
const CODEX_AGENT_DEFINE = JSON.stringify(CODEX_AGENT_ENABLED);

// The ORIGINAL `sample/welcome.md`, baked into the server bundle so Settings >
// Replay tutorial can put it back (#2605). On disk there may be no unedited
// copy: an npm install opens and autosaves the package's own file, and a
// desktop install's resource copy can predate #2728's fix. Normalized to LF
// (a CRLF-stale Windows checkout must not change what ships) and refused with
// a BOM. Read by `src/server/welcome-pristine.ts` alone, which only the server
// entry reaches (`tests/build/welcome-pristine-define.test.ts` pins both).
const WELCOME_PRISTINE_TEXT = readFileSync(
  new URL("./sample/welcome.md", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
if (WELCOME_PRISTINE_TEXT.startsWith("\uFEFF")) {
  throw new Error("sample/welcome.md must not start with a BOM (#2605)");
}
const WELCOME_PRISTINE_DEFINE = JSON.stringify(WELCOME_PRISTINE_TEXT);

// Node builtins must stay external — CJS deps that call require("fs") etc.
// fail with "Dynamic require not supported" if bundled into ESM.
const nodeBuiltins = builtinModules.flatMap((m) => [m, `node:${m}`]);

// Native modules must stay external — they dispatch to platform-specific
// `.node` binaries at runtime via dynamic require, which esbuild cannot trace
// into a single-file bundle. Bundling the JS dispatcher without its native
// counterpart causes a runtime "Cannot find module" inside @napi-rs/keyring.
// The keychain module guards the require behind try/catch and surfaces a
// typed KeychainUnavailableError, so the production install ships the package
// directly from node_modules.
const nativeExternals = [/^@napi-rs\/keyring/];

// Shared config for self-contained bundles (Tauri ships these without node_modules)
const selfContained = {
  noExternal: [/.*/],
  external: [...nodeBuiltins, ...nativeExternals],
  banner: {
    js: 'import { createRequire as __cjsRequireCreator } from "module"; const require = __cjsRequireCreator(import.meta.url);',
  },
} as const;

/**
 * A standalone sidecar bundle: one entry, self-contained, spawned by something
 * that is not us (an MCP client, a plugin host) and therefore unable to rely on
 * a sibling `node_modules`.
 *
 * Three of these exist and they differed only in `entry`/`outDir`, so the shape
 * is the factory rather than a block to copy. The CLI is deliberately NOT one of
 * them — see its own note below.
 */
const sidecarBundle = (name: string) =>
  ({
    entry: [`src/${name}/index.ts`],
    outDir: `dist/${name}`,
    format: ["esm"],
    target: "node22",
    platform: "node",
    splitting: false,
    clean: true,
    dts: false,
    sourcemap: true,
    ...selfContained,
  }) as const;

export default defineConfig([
  {
    // The markdown parse worker (#2610) is its own self-contained bundle. With
    // two entries tsup keeps their common base, so it lands at
    // `dist/server/file-io/md-parse-worker.js`, the path `md-parse.ts` resolves.
    // The `.pmd` pages worker the same way, at `dist/server/file-io/pmd-pages-worker.js`;
    // its layout engine (`vendor/pmd-web/`) is copied to `dist/server/pmd-web/` below.
    entry: [
      "src/server/index.ts",
      "src/server/file-io/md-parse-worker.ts",
      "src/server/file-io/pmd-pages-worker.ts",
    ],
    outDir: "dist/server",
    format: ["esm"],
    target: "node22",
    platform: "node",
    splitting: false,
    clean: true,
    dts: false,
    sourcemap: true,
    ...selfContained,
    define: {
      __MCP_SDK_VERSION__: JSON.stringify(mcpSdkPkg.version),
      __APP_VERSION__: JSON.stringify(pkg.version),
      // apply.ts (bundled here) reads __TANDEM_VERSION__ first to pin the npx
      // spec; define it in the server bundle too so it isn't a bare free global.
      __TANDEM_VERSION__: JSON.stringify(pkg.version),
      __LICENSE_GATE_ENABLED__: JSON.stringify(LICENSE_GATE_ENABLED),
      __OWNERSHIP_ENABLED__: OWNERSHIP_DEFINE,
      __ACP_ENABLED__: ACP_DEFINE,
      __CODEX_AGENT_ENABLED__: CODEX_AGENT_DEFINE,
      __WELCOME_PRISTINE__: WELCOME_PRISTINE_DEFINE,
    },
    onSuccess: async () => {
      mkdirSync("dist/server/pmd-web", { recursive: true });
      for (const f of ["pmd.wasm", "pin.json"])
        copyFileSync(`vendor/pmd-web/${f}`, `dist/server/pmd-web/${f}`);
      // The font rebuild's HarfBuzz (ADR-063 rule 5), read by the pages worker
      // bundle beside it (`fonts/hb-subset.ts` resolves `./harfbuzz-subset/`).
      mkdirSync("dist/server/file-io/harfbuzz-subset", { recursive: true });
      for (const f of ["harfbuzz-subset.wasm", "pin.json", "LICENSE"])
        copyFileSync(`vendor/harfbuzz-subset/${f}`, `dist/server/file-io/harfbuzz-subset/${f}`);
      // The fonts a new `.pmd` starts with, read by the same bundle beside it
      // (`pmd/new-file/starter.ts`), with their OFL texts.
      cpSync("vendor/pmd-starter-fonts", "dist/server/file-io/pmd-starter-fonts", {
        recursive: true,
      });
    },
  },
  sidecarBundle("channel"),
  // The `tandem` stdio entry's script, kept out of `dist/cli` because that
  // bundle is deliberately NOT self-contained (see the CLI block below) and so
  // cannot run from a Tauri resource dir, which ships no `node_modules`.
  //
  // No `define` block, like its siblings: nothing in this entry's import
  // closure reads `__TANDEM_VERSION__` / `__APP_VERSION__` /
  // `__LICENSE_GATE_ENABLED__` / `__OWNERSHIP_ENABLED__`.
  // If that changes, add them — esbuild leaves an
  // absent define as a bare free global, a runtime ReferenceError with no
  // build error.
  sidecarBundle("stdio-bridge"),
  {
    // NOT `...selfContained`, deliberately: `noExternal: [/.*/]` would inline
    // `src/cli/start.ts` and with it a second copy of the whole server, and
    // `selfContained`'s `createRequire` banner would be overwritten by the
    // shebang banner below. The cost is that this bundle needs a sibling
    // `node_modules` — fine for an npm global install, which is the only place
    // it ships. Anything that must run without one gets its own entry above.
    entry: ["src/cli/index.ts"],
    outDir: "dist/cli",
    format: ["esm"],
    target: "node22",
    platform: "node",
    splitting: false,
    clean: true,
    dts: false,
    sourcemap: true,
    banner: {
      js: "#!/usr/bin/env node",
    },
    define: {
      __TANDEM_VERSION__: JSON.stringify(pkg.version),
      __LICENSE_GATE_ENABLED__: JSON.stringify(LICENSE_GATE_ENABLED),
      __OWNERSHIP_ENABLED__: OWNERSHIP_DEFINE,
      __ACP_ENABLED__: ACP_DEFINE,
      __CODEX_AGENT_ENABLED__: CODEX_AGENT_DEFINE,
    },
  },
]);
