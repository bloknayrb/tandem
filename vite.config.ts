import { svelte } from "@sveltejs/vite-plugin-svelte";
import { createHash } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import { defineConfig, type Plugin, type Rolldown } from "vite";

/**
 * Records which modules each emitted chunk actually contains, for
 * scripts/third-party-notices/generate.mjs (the licence notices that ship with
 * every artifact). The tsup bundles need no equivalent: their sourcemaps
 * already list their inputs. The client ships no sourcemap, so this is its
 * only record.
 *
 * Runs in `writeBundle`, after the files are on disk, and stores each chunk's
 * SHA-256 so the generator can refuse a trace that does not describe the
 * files it sits next to. Keyed by the outDir's basename, so the perf harness
 * build (`--outDir dist/perf-client`) cannot overwrite the release client's.
 *
 * A web worker is bundled in a pass of its own, which reaches the main one as a
 * finished file. `worker` goes into that pass and notes what it bundled. It has no
 * `writeBundle` there, so `main` writes both.
 */
function thirdPartyTrace(): { main: Plugin; worker: () => Plugin } {
  let root = "";
  let outDir = "";
  const chunks: Record<string, { sha256: string; modules: string[] }> = {};
  const note = (bundle: Rolldown.OutputBundle) => {
    for (const [fileName, output] of Object.entries(bundle)) {
      if (output.type !== "chunk") continue;
      // Zero-length modules are dropped, except under node_modules: a CSS
      // import's JS stub renders to nothing while its styles ship in a CSS
      // asset, and over-listing a package is harmless where missing one is not.
      const modules = Object.entries(output.modules)
        .filter(([id, info]) => info.renderedLength > 0 || id.includes("/node_modules/"))
        .map(([id]) => {
          const bare = id.split("?")[0];
          // Virtual modules (`\0vite/...`) keep their id; real files go repo-relative
          // so the trace carries no machine-specific path.
          return bare.startsWith("\0") ? bare : path.relative(root, bare).split(path.sep).join("/");
        })
        .sort();
      chunks[fileName] = {
        sha256: createHash("sha256").update(output.code).digest("hex"),
        modules: [...new Set(modules)],
      };
    }
  };
  const main: Plugin = {
    name: "tandem-third-party-trace",
    apply: "build",
    configResolved(config) {
      root = config.root;
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle(_options, bundle) {
      note(bundle);
      const traceDir = path.join(path.dirname(outDir), ".third-party");
      mkdirSync(traceDir, { recursive: true });
      writeFileSync(
        path.join(traceDir, `${path.basename(outDir)}.json`),
        // Only what this build wrote: a watching build would still hold the last one's files.
        `${JSON.stringify({ chunks: Object.fromEntries(Object.entries(chunks).filter(([name]) => name in bundle)) }, null, 2)}\n`,
      );
    },
  };
  const worker = (): Plugin => ({
    name: "tandem-third-party-trace-worker",
    apply: "build",
    generateBundle: (_options, bundle) => note(bundle),
  });
  return { main, worker };
}

/**
 * KaTeX's stylesheet names each of its 20 fonts in three formats. Every engine
 * Tandem runs in reads woff2, so the other two would only add 40 files (1 MB)
 * to the package that nothing ever requests.
 */
function katexWoff2Only(): Plugin {
  return {
    name: "tandem-katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css(\?|$)/.test(id)) return;
      const css = code.replace(
        /,\s*url\([^)]*\.(?:woff|ttf)["']?\)\s*format\(["'][^"']+["']\)/g,
        "",
      );
      if (/\.(?:woff|ttf)\b/.test(css)) {
        this.error("KaTeX's font list changed shape: update katexWoff2Only in vite.config.ts");
      }
      return { code: css, map: null };
    },
  };
}

const trace = thirdPartyTrace();

export default defineConfig({
  plugins: [svelte(), katexWoff2Only(), trace.main],
  worker: { plugins: () => [trace.worker()] },
  root: ".",
  resolve: {
    alias: {
      "@shared": path.resolve(__dirname, "src/shared"),
      "@client": path.resolve(__dirname, "src/client"),
    },
    dedupe: [
      "yjs",
      "@hocuspocus/provider",
      "y-prosemirror",
      "prosemirror-model",
      "prosemirror-state",
      "prosemirror-view",
      "prosemirror-transform",
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: "dist/client",
    // A font stays a file, so its licence text (public/fonts/OFL-*.txt) ships beside it.
    assetsInlineLimit: (file) => (/KaTeX_[^/\\]*\.woff2$/.test(file) ? false : undefined),
  },
});
