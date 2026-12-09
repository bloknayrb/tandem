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

export type WorkerReply =
  | { ok: true; json: string }
  | { ok: false; reason: "parse-depth" | "parse-memory" };

export interface WorkerRequest {
  text: string;
  maxDepth: number;
  /** A longer reply is refused here, before it is copied to the main thread (#2610 review). */
  maxReplyChars: number;
}

parentPort?.once("message", (message: WorkerRequest) => {
  parentPort?.postMessage(reply(message));
});

function reply(message: WorkerRequest): WorkerReply {
  const tree = mdParser.parse(message.text);
  if (stripPositionsAndMeasureDepth(tree) > message.maxDepth) {
    return { ok: false, reason: "parse-depth" };
  }
  const json = JSON.stringify(tree);
  return json.length > message.maxReplyChars
    ? { ok: false, reason: "parse-memory" }
    : { ok: true, json };
}
