/**
 * The recorded edits hold text the user removed or replaced, for the user to
 * review. No tool, event, route or channel may hand them to an AI, so every
 * server file that can read them is listed here. A new one needs a reason it
 * doesn't answer an AI with them.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIRS = ["src/server", "src/channel", "src/monitor", "src/cli"];

it("only the files that record and keep direct edits can read them", () => {
  const readers = DIRS.flatMap((dir) =>
    readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => `${dir}/${name.replaceAll("\\", "/")}`),
  ).filter((file) =>
    /\bY_MAP_DIRECT_EDITS\b|["'`]directEdits["'`]|\/direct-edits(\/|\.js|["'])/.test(
      readFileSync(path.join(ROOT, file), "utf8"),
    ),
  );
  expect(readers.sort()).toEqual([
    "src/server/documents/attribution.ts", // over a content swap
    "src/server/documents/closed-attribution.ts", // over closing the tab
    "src/server/documents/direct-edits.ts", // the map itself
    "src/server/documents/open-state-cap.ts", // drops them first when a document is too large
    "src/server/documents/open.ts", // brings them back on open
    "src/server/mcp/direct-edit-recording.ts", // writes them; answers nothing
  ]);
});
