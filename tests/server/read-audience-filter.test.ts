/**
 * #1619 / #1710 — the audience gate was closed on push only.
 *
 * `narrowForChannel` has required `audience === "outbound" && type !== "note"`
 * since it landed, but the PULL surfaces — the ones CLAUDE.md makes
 * authoritative over every push path — tested type alone:
 * `tandem_getAnnotations` and `tandem_exportAnnotations` on `type !== "note"`,
 * `channelVisibleReplies` on `type === "comment"`, and both `checkInbox`
 * buckets on their own type predicates. So a stored
 * `{comment, audience: "private"}` record was withheld from the channel and
 * delivered on the next poll — and every user HIGHLIGHT, which ADR-027 has said
 * is "not sent to Claude" since the ADR was written, was returned on every read.
 *
 * All four now share `isClaudeFacing`, stated once beside the push-side
 * conjunction it mirrors.
 */

import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { isClaudeFacing, narrowForChannel } from "../../src/server/annotations/projection.js";
import { addDoc, setActiveDocId } from "../../src/server/documents/registry-testing.js";
import { processInboxAnnotations } from "../../src/server/inbox/annotations.js";
import { resetInbox } from "../../src/server/inbox/state.js";
import {
  channelVisibleReplies,
  registerAnnotationTools,
} from "../../src/server/mcp/annotations.js";
import { populateYDoc } from "../../src/server/mcp/document.js";
import { registerAwarenessTools } from "../../src/server/mcp/inbox-tools.js";
import { getOrCreateDocument, removeDocument } from "../../src/server/yjs/provider.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../src/shared/constants.js";
import { withInternal } from "../../src/shared/origins.js";
import { sanitizeAnnotation } from "../../src/shared/sanitize.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";
import { setCtrlMode } from "../helpers/ctrl-mode.js";
import { clearOpenDocs } from "../helpers/doc-service.js";
import { parseResult, setupMcpServer } from "../helpers/mcp-harness.js";
import { ownershipTestDispatch } from "../helpers/ownership-caller.js";
import { reconciledReplies } from "../helpers/reconciled-replies.js";
import { noRelay } from "../helpers/ydoc-factory.js";

const DOC_ID = "read-audience-doc";

let doc: Y.Doc;
let client: Client;
let close: (() => Promise<void>) | undefined;

/** The three fixtures every row below shares, plus one non-private reply. */
function seedFixtures(): void {
  const map = doc.getMap(Y_MAP_ANNOTATIONS);
  const replies = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
  withInternal(doc, () => {
    // The private user comment: reachable by a legacy envelope or a stale-tab
    // merge, and `sanitizeAnnotation` does not heal one.
    map.set("priv", {
      id: "priv",
      author: "user",
      type: "comment",
      audience: "private",
      range: { from: 0, to: 5 },
      content: "private comment",
      status: "pending",
      timestamp: 1,
      rev: 1,
    });
    // The control.
    map.set("ctl", {
      id: "ctl",
      author: "claude",
      type: "comment",
      audience: "outbound",
      range: { from: 6, to: 11 },
      content: "claude comment",
      status: "pending",
      timestamp: 2,
      rev: 1,
    });
    // #1710: a USER highlight with NO stored audience — sanitize derives
    // `private`. Kills a filter that reads the stored field instead of the
    // sanitized one.
    map.set("hl", {
      id: "hl",
      author: "user",
      type: "highlight",
      range: { from: 0, to: 5 },
      content: "",
      status: "pending",
      timestamp: 3,
      rev: 1,
    });
    replies.set("r1", {
      id: "r1",
      annotationId: "priv",
      author: "user",
      text: "a reply on the private parent",
      timestamp: 4,
      rev: 1,
    });
  });
}

beforeEach(async () => {
  clearOpenDocs();
  removeDocument(DOC_ID);
  resetInbox();
  doc = getOrCreateDocument(DOC_ID);
  populateYDoc(doc, "Hello world here");
  addDoc(DOC_ID, {
    id: DOC_ID,
    filePath: `/tmp/${DOC_ID}.md`,
    format: "md",
    readOnly: false,
    source: "file",
  });
  setActiveDocId(DOC_ID);
  seedFixtures();
  setCtrlMode("tandem");
  ({ client, close } = await setupMcpServer([registerAnnotationTools, registerAwarenessTools], {
    dispatch: ownershipTestDispatch,
  }));
});

afterEach(async () => {
  await close?.();
  close = undefined;
  clearOpenDocs();
  removeDocument(DOC_ID);
  setCtrlMode(null);
  resetInbox();
});

describe("the Claude-facing reads honour audience (#1619, #1710)", () => {
  it("tandem_getAnnotations returns only the outbound control and discloses the count", async () => {
    const parsed = parseResult(
      await client.callTool({ name: "tandem_getAnnotations", arguments: {} }),
    );

    expect(parsed.data.annotations.map((a: Annotation) => a.id)).toEqual(["ctl"]);
    expect(parsed.data.privateExcluded).toBe(2);
    expect(parsed.data.notesExcluded).toBeUndefined();
  });

  it("returns a CLAUDE-authored outbound highlight, so highlights are not dropped by type", async () => {
    // #1710 row 2 — the tutorial's first card was exactly this shape until
    // #1725 made that seed the user's; a store from before then still holds
    // one, and a fix that filtered highlights by type would erase it from
    // Claude's view.
    withInternal(doc, () => {
      doc.getMap(Y_MAP_ANNOTATIONS).set("chl", {
        id: "chl",
        author: "claude",
        type: "highlight",
        audience: "outbound",
        range: { from: 6, to: 11 },
        content: "",
        status: "pending",
        timestamp: 5,
        rev: 1,
      });
    });

    const parsed = parseResult(
      await client.callTool({
        name: "tandem_getAnnotations",
        arguments: { type: "highlight" },
      }),
    );

    expect(parsed.data.annotations.map((a: Annotation) => a.id)).toEqual(["chl"]);
    expect(parsed.data.privateExcluded).toBe(1);
  });

  it("tandem_exportAnnotations carries the two floors side by side", async () => {
    const jsonParsed = parseResult(
      await client.callTool({
        name: "tandem_exportAnnotations",
        arguments: { format: "json" },
      }),
    );
    expect(jsonParsed.data.annotations.map((a: Annotation) => a.id)).toEqual(["ctl"]);
    expect(jsonParsed.data.privateExcluded).toBe(2);
    expect(jsonParsed.data.heldFromExport).toBeUndefined();

    // In Solo an outbound USER comment is held — a SECOND, independent floor.
    withInternal(doc, () => {
      doc.getMap(Y_MAP_ANNOTATIONS).set("uo", {
        id: "uo",
        author: "user",
        type: "comment",
        audience: "outbound",
        range: { from: 6, to: 11 },
        content: "outbound user comment",
        status: "pending",
        timestamp: 6,
        rev: 1,
      });
    });
    setCtrlMode("solo");

    const solo = parseResult(
      await client.callTool({
        name: "tandem_exportAnnotations",
        arguments: { format: "json" },
      }),
    );
    expect(solo.data.heldFromExport).toBe(1);
    expect(solo.data.privateExcluded).toBe(2);

    const md = parseResult(
      await client.callTool({
        name: "tandem_exportAnnotations",
        arguments: { format: "markdown" },
      }),
    );
    expect(md.data.heldFromExport).toBe(1);
    expect(md.data.privateExcluded).toBe(2);
    // The markdown TEXT carries neither count — no footer exists and none is added.
    expect(md.data.markdown).not.toContain("privateExcluded");
    expect(md.data.markdown).not.toContain("heldFromExport");
  });

  it("tandem_exportAnnotations markdown shows status and the same replies as JSON (#2113)", async () => {
    withInternal(doc, () => {
      const replies = doc.getMap(Y_MAP_ANNOTATION_REPLIES);
      replies.set("rv", {
        id: "rv",
        annotationId: "ctl",
        author: "user",
        text: "visible user reply",
        timestamp: 10,
        rev: 1,
      });
      replies.set("rp", {
        id: "rp",
        annotationId: "ctl",
        author: "user",
        text: "secret private reply",
        private: true,
        timestamp: 11,
        rev: 1,
      });
      replies.set("rc", {
        id: "rc",
        annotationId: "ctl",
        author: "claude",
        text: "claude reply",
        timestamp: 12,
        rev: 1,
      });
      replies.set("rh", {
        id: "rh",
        annotationId: "ctl",
        author: "user",
        text: "held solo reply",
        heldInSolo: true,
        timestamp: 13,
        rev: 1,
      });
    });

    const exportMd = async (): Promise<string> =>
      parseResult(
        await client.callTool({
          name: "tandem_exportAnnotations",
          arguments: { format: "markdown" },
        }),
      ).data.markdown;

    const md = await exportMd();
    expect(md).toContain("visible user reply");
    expect(md).toContain("claude reply");
    // Tandem mode releases a reply stamped in Solo.
    expect(md).toContain("held solo reply");
    expect(md).not.toContain("secret private reply");
    // Pins only that `priv` stays out — its parent never reaches the exporter.
    expect(md).not.toContain("a reply on the private parent");
    expect(md).toContain("Status: Pending");

    // Parity: the markdown renders exactly the JSON `replies` of `ctl`.
    const json = parseResult(
      await client.callTool({ name: "tandem_exportAnnotations", arguments: { format: "json" } }),
    );
    const ctl = json.data.annotations.find((a: { id: string }) => a.id === "ctl");
    const jsonReplies = ctl.replies as AnnotationReply[];
    expect(jsonReplies.map((r) => r.id).sort()).toEqual(["rc", "rh", "rv"]);
    for (const r of jsonReplies) expect(md).toContain(r.text);

    // Solo: user replies are hidden from the AI; Claude's own reply stays.
    setCtrlMode("solo");
    const solo = await exportMd();
    expect(solo).not.toContain("visible user reply");
    expect(solo).not.toContain("held solo reply");
    expect(solo).toContain("claude reply");

    // Indeterminate (mode lost): fail closed on exactly the Solo-stamped reply.
    setCtrlMode(null);
    const lost = await exportMd();
    expect(lost).not.toContain("held solo reply");
    expect(lost).toContain("visible user reply");
    expect(lost).toContain("claude reply");
  });

  it("processInboxAnnotations puts a private record in neither bucket and writes no ledger entry", () => {
    // The ledger check is what kills a filter placed AFTER `surfaced.set`: such
    // a filter would return nothing this poll AND permanently dedup-skip the
    // record, so an arm-only assertion cannot see it.
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    withInternal(doc, () => {
      map.set("cpriv", {
        id: "cpriv",
        author: "claude",
        type: "comment",
        audience: "private",
        range: { from: 0, to: 5 },
        content: "claude private",
        status: "dismissed",
        timestamp: 7,
        rev: 1,
      });
    });
    const all = [...map.values()].map((v) => sanitizeAnnotation(v as Annotation, noRelay));
    const ledger = new Map<string, number>();

    const { userActions, userResponses } = processInboxAnnotations(
      all,
      "Hello world here",
      ledger,
      (anns) => anns,
      {
        modeState: "tandem",
        documentId: DOC_ID,
        wasChannelEmitted: () => false,
        admit: (_bucket, item) => item,
      },
    );

    expect(userActions.map((a) => a.id)).toEqual([]);
    expect(userResponses.map((a) => a.id)).toEqual([]);
    expect([...ledger.keys()].some((k) => k.includes("priv"))).toBe(false);
    expect([...ledger.keys()].some((k) => k.includes("cpriv"))).toBe(false);
  });

  it("channelVisibleReplies refuses a private parent and serves an outbound one", () => {
    const map = doc.getMap(Y_MAP_ANNOTATIONS);
    const priv = sanitizeAnnotation(map.get("priv") as Annotation, noRelay);
    const ctl = sanitizeAnnotation(map.get("ctl") as Annotation, noRelay);
    const load = (id: string) =>
      reconciledReplies([{ id: "x", annotationId: id, author: "user", text: "hi", timestamp: 1 }]);

    expect(channelVisibleReplies(load(priv.id), priv)).toEqual([]);
    expect(channelVisibleReplies(load(ctl.id), ctl)).toHaveLength(1);
  });

  it("agrees with narrowForChannel over every (type × audience) cell", () => {
    // The grid pin: `isClaudeFacing` and the push-side pair are the same
    // conjunction written twice, and this is what stops them drifting.
    //
    // CLAUDE-authored on purpose: sanitize demotes a USER outbound
    // note/highlight/flag, which would collapse two cells into their private
    // twins. The `{highlight, outbound}` cell is what separates
    // `type !== "note"` from `type === "comment"`.
    for (const type of ["highlight", "note", "comment"] as const) {
      for (const audience of ["private", "outbound"] as const) {
        const ann = sanitizeAnnotation(
          {
            id: `g_${type}_${audience}`,
            author: "claude",
            type,
            audience,
            range: { from: 0, to: 5 },
            content: "x",
            status: "pending",
            timestamp: 1,
          } as unknown as Annotation,
          noRelay,
        );
        // Pre-assert the cell survived sanitize, or the row below compares
        // two functions on a record that is no longer the cell under test.
        expect([ann.type, ann.audience], `cell ${type}/${audience}`).toEqual([type, audience]);
        expect(isClaudeFacing(ann), `cell ${type}/${audience}`).toBe(
          narrowForChannel(ann, {}) !== null,
        );
      }
    }
  });
});
