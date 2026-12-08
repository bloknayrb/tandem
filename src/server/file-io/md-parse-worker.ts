/**
 * Worker entry for `md-parse.ts` (#2610): parse one markdown string and post
 * the tree back as JSON, or a refusal when it nests too deeply.
 *
 * Bundled as its own tsup entry, `dist/server/file-io/md-parse-worker.js`, so it
 * imports the parser and nothing else: no server module, no log sink, nothing
 * with an import-time side effect. Its console goes to the stream the parent
 * pipes to stderr (stdout is reserved, Critical Rule 3).
 */

import { parentPort } from "node:worker_threads";
import { mdParser } from "./md-parser.js";
import { stripPositionsAndMeasureDepth } from "./md-tree.js";

export type WorkerReply = { ok: true; json: string } | { ok: false; depth: number };

parentPort?.once("message", (message: { text: string; maxDepth: number }) => {
  const tree = mdParser.parse(message.text);
  const depth = stripPositionsAndMeasureDepth(tree);
  const reply: WorkerReply =
    depth > message.maxDepth ? { ok: false, depth } : { ok: true, json: JSON.stringify(tree) };
  parentPort?.postMessage(reply);
});
