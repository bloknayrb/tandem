#!/usr/bin/env node
/**
 * Put codex-acp, which speaks ACP for the user's Codex (ADR-060), in the build:
 * `dist/codex-acp/index.js`, exactly as its package has it. It is one file with
 * its own dependencies already in it, so it is copied, never bundled again.
 *
 * The version is pinned by package-lock.json. A newer one needs the checks in
 * `src/server/acp/adapters/codex-policy.ts` measured again.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "..");
const out = join(root, "dist", "codex-acp");
mkdirSync(out, { recursive: true });
copyFileSync(
  join(root, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
  join(out, "index.js"),
);
