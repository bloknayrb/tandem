import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Root } from "mdast";
import path from "path";
import * as Y from "yjs";
import { z } from "zod";
import {
  CTRL_ROOM,
  TANDEM_MODE_DEFAULT,
  Y_MAP_ANNOTATIONS,
  Y_MAP_AUTHORSHIP,
  Y_MAP_AWARENESS,
  Y_MAP_CLAUDE,
  Y_MAP_MODE,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { flattenHeadingText, headingPrefix } from "../../shared/offsets.js";
import { withMcp } from "../../shared/origins.js";
import { isPlaintextFormat } from "../../shared/plaintext-format.js";
import type { DocumentRange, FlatOffset, RelativeRange } from "../../shared/positions/types.js";
import { isTopLevel, sameTextblock } from "../../shared/positions/types.js";
import {
  childrenOf,
  elementAtPath,
  elementOffsetToRelPos,
  resolveToTextblock,
} from "../../shared/positions/ydoc.js";
import { snapshotContradicts } from "../../shared/snapshot.js";
import type { Annotation, AuthorshipRange, ClaudeAwareness } from "../../shared/types.js";
import { TandemModeSchema, ToolErrorCodeSchema, toFlatOffset } from "../../shared/types.js";
import { generateAuthorshipId } from "../../shared/utils.js";
import { docHash } from "../annotations/doc-hash.js";
import { isStoreReadOnly } from "../annotations/store.js";
import {
  findOpenTarget,
  type OpenSuccess,
  openFromDisk,
  openScratchpad,
  resolveOpenPath,
  toWireResult,
  type UnsavedEditsHolder,
} from "../documents/open.js";
import { docxEnabled } from "../file-io/docx-flag.js";
import { appendMdast, buildListItemsFromTree } from "../file-io/mdast-ydoc.js";
import { readModeProvenance } from "../mode.js";
// Position system
import {
  anchoredRange,
  describeRangeFailure,
  relPosToFlatOffset,
  remapRangeAcrossReplacement,
  validateFlatRange,
  validateRange,
} from "../positions.js";
import { saveSession } from "../session/manager.js";
import { presenceStamp } from "../sessions/ownership.js";
import { STATUS_NOT_SHOWN_WARNING } from "../sessions/ownership-refusal.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { collectAnnotations } from "./annotations.js";
import { backupKeptFields } from "./backup-kept.js";
import { convertToMarkdown } from "./convert.js";
// Document model (pure logic)
import {
  collectBlocks,
  extractText,
  flatDocLength,
  flatOffsetWithinList,
  flatSpanOfChildren,
  getElementText,
  getElementTextLength,
  getHeadingPrefixLength,
  replaceFlatRangeAcrossBlocks,
  replaceFlatRangeInElement,
} from "./document-model.js";
// Document service (state management)
import type { SkipCode } from "./document-service.js";
import {
  activateDocument,
  canSaveToDisk,
  closeDocumentById,
  docCount,
  getActiveDocId,
  getCurrentDoc,
  getOpenDocs,
  hasDoc,
  persistSkippedSaveSession,
  renameDocument,
  requireDocument,
  saveDocumentToDisk,
  toDocListEntry,
} from "./document-service.js";
import {
  MAX_APPEND_CONTENT_BYTES,
  type ParsedArgument,
  parseInsertMarkdown,
  parseWithinCap,
  scratchpadRefusal,
} from "./md-argument.js";
import { wakeUrlField } from "./wake-url.js";

/**
 * Whether `p` names a location without reference to the server's working
 * directory (#1823). `path.isAbsolute` alone is not that on win32: a
 * root-relative path with no drive (`\docs\a.md`, `/Users/me/a.md`) counts as
 * absolute there, yet `path.resolve` prefixes the drive of the process cwd. So
 * on win32 the path must also carry a drive root (`C:\` / `C:/`) or be a
 * two-separator UNC-shaped path, which is left for `assertSafePathPrefix` to
 * refuse with its own message. `platform` is a parameter so the win32 half is
 * testable on a POSIX runner.
 */
export function isFullyQualifiedPath(
  p: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return path.posix.isAbsolute(p);
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p);
}

/**
 * `tandem_save`'s machine-readable `reason` for a save that did not reach disk
 * (#1798). Tethered to `SkipCode` so the skip branch — the one branch where the
 * two can drift — cannot pass a code this union does not name. `"upload"` and
 * `"read-only"` are this tool's own, for the two branches that short-circuit
 * before `saveDocumentToDisk` runs and so have no skip code to forward.
 */
type SaveSkipReason = SkipCode | "upload" | "read-only";

/**
 * Why a tool is refusing to mutate a read-only document, for the tools gated on
 * `readOnly` ALONE (#1798). Those gates fire for the read-only `CHANGELOG.md`
 * and every upload too, so one dictated cause would be false for most callers:
 * `md` is perfectly writable, it is this particular document that is not.
 *
 * The unsaveable arm deliberately states the consequence rather than naming
 * `AUTO_SAVE_FORMATS`/`BINARY_SAVE_FORMATS` — a user-facing string that names a
 * symbol goes stale silently on a rename, and the test asserting it goes with
 * it. The wording is the client's own copy for the same condition, so the two
 * surfaces say the same thing about the same document.
 *
 * `remedy` is a full capitalized sentence.
 */
function readOnlyToolMessage(format: string, remedy: string): string {
  return canSaveToDisk(format)
    ? `Document is read-only. ${remedy}`
    : `Document is read-only (${format}) — this format cannot be written back to disk. ${remedy}`;
}

import {
  attachItems,
  findListTarget,
  listFormatRefusal,
  removeItemAndCollapse,
} from "./list-edit.js";
import {
  getTextContentOutputShape,
  listDocumentsOutputShape,
  listDocumentsOwnershipOutputShape,
  statusOutputShape,
  statusOwnershipShape,
} from "./output-schemas.js";
import {
  callerOwnerInfo,
  focusHeldByAnother,
  noClaim,
  noOwnerRefusal,
  ownedOpen,
  ownedWrite,
  ownerLabelFor,
  ownershipOn,
  rangeDecidedByArguments,
  switchRefusal,
  takeFreshDocument,
  writeTarget,
} from "./owned-op.js";
import { noteClaudeActivity } from "./presence-expiry.js";
import {
  getErrorMessage,
  lockOrPermissionCode,
  type McpToolResult,
  mcpError,
  mcpStructured,
  mcpSuccess,
  noDocumentError,
  withErrorBoundary,
  withStructuredErrors,
} from "./response.js";
import { IDEMPOTENT_WRITE_TOOL, READ_ONLY_TOOL } from "./tool-annotations.js";
import { withTypingPresence } from "./typing-presence.js";

// ElementPosition re-exported as ResolvedOffset for backward compatibility — prefer ElementPosition.
export type {
  AnchoredRangeResult,
  ElementPosition,
  ElementPosition as ResolvedOffset,
  RangeValidation,
} from "../../shared/positions/index.js";
// Position system re-exports
// resolveToElement re-exported as resolveOffset for backward compatibility — prefer resolveToElement.
export {
  anchoredRange,
  flatOffsetToRelPos,
  refreshAllRanges,
  refreshRange,
  relPosToFlatOffset,
  resolveToElement,
  resolveToElement as resolveOffset,
  validateRange,
} from "../positions.js";
export type { RangeVerifyResult } from "./document-model.js";
// Re-export for backward compatibility with existing consumers.
export {
  collectXmlTexts,
  detectFormat,
  docIdFromPath,
  extractMarkdown,
  extractText,
  findXmlText,
  findXmlTextAtOffset,
  flatDocLength,
  getElementText,
  getElementTextLength,
  getHeadingPrefixLength,
  getOrCreateXmlText,
  mergeXmlTextDelta,
  populateYDoc,
  TEXTBLOCK_NODES,
  verifyAndResolveRange,
} from "./document-model.js";
export type { OpenDoc } from "./document-service.js";
export {
  activateDocument,
  autoSaveAllToDisk,
  closeDocument,
  docCount,
  getActiveDocId,
  getCurrentDoc,
  getOpenDocs,
  hasDoc,
  openDocument,
  requireDocument,
  restoreCtrlSession,
  restoreOpenDocuments,
  saveCurrentSession,
  saveDocumentToDisk,
  toDocListEntry,
  updateDocumentWhenReady,
  writeGenerationId,
} from "./document-service.js";

export interface OutlineEntry {
  level: number;
  text: string;
  index: number;
}

/**
 * The user-facing sentence `tandem_open` returns for a successful open.
 *
 * This used to be an inline `else if` chain over the three result booleans —
 * a **second, independent copy of `kindOfOpenResult`'s precedence** that
 * nothing tied to the first. It now switches on `OpenSuccess["kind"]`, which
 * the pipeline decided at construction, so there is one ordering rather than
 * two that agreed by inspection.
 *
 * **`readOnly` is a fifth distinction the four kinds do not name**, and the
 * old chain reached it only when the other three were false. That is preserved
 * exactly: the `readOnly` split lives under `fresh` alone, so a restored,
 * already-open or force-reloaded document that is ALSO read-only still says
 * nothing about being read only. The switch makes that a visible choice
 * instead of a fall-through consequence, but it is the same behaviour;
 * `tests/server/open-result-message.test.ts` pins all eight
 * `(kind × readOnly)` combinations so the gap stays recorded rather than
 * rediscovered. Changing the wording is a behaviour change and belongs in its
 * own PR.
 *
 * The switch has no `default`. That is deliberate — a fifth arm added to
 * `OpenSuccess` fails to compile here (TS2366, no ending return) rather than
 * silently falling through to a generic sentence. It said `OpenResultKind`
 * until review pointed out that this switches on `OpenSuccess["kind"]` and the
 * two were separate hand-maintained lists, so adding to `OpenResultKind` alone
 * compiled everywhere. `OpenResultKind` is now derived from `OpenSuccess`,
 * which is what makes the sentence true rather than aspirational.
 */
export function openResultMessage(result: OpenSuccess): string {
  switch (result.kind) {
    case "force-reloaded":
      return `Force-reloaded from disk: ${result.fileName}`;
    case "already-open":
      return `Switched to already-open document: ${result.fileName}`;
    case "restored":
      return `Session restored: ${result.fileName} (annotations preserved)`;
    case "fresh":
      return result.readOnly
        ? `Document opened (review only): ${result.fileName}`
        : `Document opened: ${result.fileName}`;
  }
}

/** Extract document outline (headings). Pure logic exported for testing. */
export function getOutline(fragment: Y.XmlFragment): OutlineEntry[] {
  const outline: OutlineEntry[] = [];
  // `childrenOf`, never `fragment.get(i)`: Θ(blocks²) on the body (#2624).
  // `index` stays the raw child index, non-element children included.
  for (const [i, node] of childrenOf(fragment).entries()) {
    if (node instanceof Y.XmlElement && node.nodeName === "heading") {
      const level = Number(node.getAttribute("level") ?? 1);
      // A heading can hold a literal newline since paragraphs gained
      // whitespace:"pre" (#1448) — flatten it so the AI is never handed an
      // outline entry that spans two lines. See flattenHeadingText.
      outline.push({ level, text: flattenHeadingText(getElementText(node)), index: i });
    }
  }
  return outline;
}

/** Extract a section by heading text (case-insensitive). Pure logic exported for testing. */
export function getSection(
  fragment: Y.XmlFragment,
  sectionName: string,
): { found: true; text: string } | { found: false } {
  const lines: string[] = [];
  let inSection = false;
  let sectionLevel = 0;

  for (const node of childrenOf(fragment)) {
    if (!(node instanceof Y.XmlElement)) continue;

    // Headings are flattened here for the same reason as in `getOutline`, and the two MUST agree:
    // the AI gets a section name from `tandem_getOutline` and passes it straight back here. If the
    // outline flattened and this comparison did not, a heading holding a newline would be listed
    // under a name that then matched nothing.
    const raw = getElementText(node);
    const text = node.nodeName === "heading" ? flattenHeadingText(raw) : raw;

    if (node.nodeName === "heading") {
      const level = Number(node.getAttribute("level") ?? 1);
      if (inSection && level <= sectionLevel) break;
      // `!inSection` is load-bearing (#2003): without it a same-named SUB-heading re-enters the
      // match arm and resets `sectionLevel` to its deeper level, so the next sibling at that depth
      // — still inside the section — satisfies the `break` above and truncates the section
      // silently. Once open, a deeper same-named heading falls through to the `if (inSection)`
      // branch and is emitted as an ordinary heading line. The conjunct cannot affect the
      // not-yet-open path, so first-match-wins is preserved by construction.
      if (!inSection && text.trim().toLowerCase() === sectionName.trim().toLowerCase()) {
        inSection = true;
        sectionLevel = level;
        lines.push(headingPrefix(level) + text);
        continue;
      }
    }

    if (inSection) {
      if (node.nodeName === "heading") {
        const level = Number(node.getAttribute("level") ?? 1);
        lines.push(headingPrefix(level) + text);
      } else {
        lines.push(text);
      }
    }
  }

  if (!inSection) return { found: false };
  return { found: true, text: lines.join("\n") };
}

/**
 * Stamp Claude authorship across an entire freshly-loaded document.
 *
 * Used by `tandem_open`'s `authoredBy: "claude"` affordance (issue #937): when
 * Claude writes a document wholesale to disk and then opens it, none of the text
 * is attributed to Claude because authorship is otherwise only stamped by
 * `tandem_edit`. This stamps one Claude `AuthorshipRange` per top-level element,
 * each spanning that element's POST-PREFIX text (heading prefixes like `# ` are
 * excluded so the CRDT anchor resolves — `flatOffsetToRelPos(doc, 0)` returns
 * null inside a heading prefix, which would otherwise degrade the whole doc to
 * flat-only).
 *
 * Idempotent via deterministic IDs (`claude-block-{index}`): re-open,
 * session-restore, and force-reload re-`set` the same keys instead of appending
 * duplicates. Never bulk-clears the authorship map, so any browser-added
 * `author:"user"` ranges are preserved (a user can reclaim a block by editing
 * it). Offsets mirror `extractText`'s top-level walk: top-level elements joined
 * by FLAT_SEPARATOR (1 char), each element offset by its heading prefix.
 *
 * `startIndex` (default 0) restricts stamping to top-level blocks at or after
 * that fragment index — used by `tandem_appendContent` to stamp only the
 * freshly-appended blocks while leaving earlier (possibly user-authored) blocks
 * untouched. The `flatCursor` still advances across the skipped earlier blocks
 * so the stamped ranges keep their ABSOLUTE flat offsets (anchoring against the
 * top of the doc would silently mis-attribute existing text).
 */
export function stampClaudeAuthorshipWholeDoc(doc: Y.Doc, startIndex = 0): void {
  const fragment = doc.getXmlFragment("default");
  const authorshipMap = doc.getMap(Y_MAP_AUTHORSHIP);
  const timestamp = Date.now();
  const entries: Array<{ key: string; entry: AuthorshipRange }> = [];
  // One materialization for the whole loop — the document is unchanged across
  // it (every write goes to the authorship map, after the loop).
  const flatText = extractText(doc);

  let flatCursor = 0;
  // One walk, and each anchor is minted from the element in hand (#2624). This
  // loop used to call `anchoredRange` per block, and each call resolved both
  // endpoints from the top of the fragment again (`resolveToElement` in
  // `validateRange`'s neighbourhood and twice in `flatOffsetToRelPos`), plus a
  // full-document length check for the hoist: Θ(blocks²), minutes on a
  // 100k-block open. `from`/`to` below are exactly the offsets those calls
  // resolved to — `from` lands at text offset 0 of block `i` and `to` at its
  // text end, never in a prefix — so minting with `elementOffsetToRelPos(node,
  // 0 | textLen)` yields the same anchors, pinned by
  // `tests/server/indexed-walk-scale.test.ts`'s oracle.
  for (const [i, node] of childrenOf(fragment).entries()) {
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);
    const textLen = getElementTextLength(node);
    const from = flatCursor + prefixLen;
    const to = from + textLen;

    // Advance the cursor past this element (prefix + text) plus the
    // FLAT_SEPARATOR that joins top-level elements. Runs for EVERY block,
    // including those before startIndex, so offsets stay absolute.
    flatCursor = to + 1;

    // Append-stamping: skip blocks before startIndex (already stamped /
    // user-authored). The cursor advance above already ran for them.
    if (i < startIndex) continue;

    // Skip zero-width spans (empty paragraphs, bare headings) —
    // resolveAuthorshipRange rejects them anyway.
    if (from >= to) continue;

    // The text-side checks `anchoredRange` ran (shape, bounds, empty,
    // surrogate), against the one materialization hoisted above (#1752). Pure
    // and O(1), so they stay per block.
    const anchored = validateFlatRange(flatText, from, to);
    if (!anchored.ok) {
      // Skipping stays the behaviour — a missing authorship overlay entry is cosmetic, the document
      // itself is untouched. But the skip is no longer SILENT: the "cosmetic" argument only covers
      // `surrogate` (a block whose text ends mid-pair). `out-of-bounds` or `non-integer` here would
      // mean this loop's own offset arithmetic disagrees with `extractText`, which is a
      // coordinate-system bug and has no business being invisible (#1752).
      //
      // NOT pinned by a spec, deliberately: this arm has no constructible input.
      // `from` starts after a heading prefix and `to` ends at the element's text
      // end, so both land on a block boundary — a newline separator or the
      // document edge — where `splitsSurrogatePair` cannot fire, and both offsets come
      // from the same walk `extractText` does, so `out-of-bounds` and
      // `non-integer` cannot either. The log exists for the day one of those
      // stops being true, which is exactly when no spec would have covered it.
      console.error(
        `[document] Authorship stamp skipped for block ${i}: range [${from}, ${to}] — ` +
          describeRangeFailure(anchored),
      );
      continue;
    }

    // `from` sticks right (assoc 0), `to` sticks left (assoc -1), the pair
    // `anchoredRange` mints. All-or-nothing, as there: one refused endpoint
    // leaves the entry flat-only.
    const fromRel = elementOffsetToRelPos(node, 0, 0);
    const toRel = elementOffsetToRelPos(node, textLen, -1);
    const relRange: RelativeRange | undefined = fromRel && toRel ? { fromRel, toRel } : undefined;
    if (!relRange) {
      // `anchoredRange` logged this case too: neither endpoint is in a heading
      // prefix here, so a refusal is unexpected.
      console.error(
        `[document] Authorship stamp: relRange creation failed for block ${i} [${from}, ${to}]`,
      );
    }

    // Key on the fragment element index (not a running stamped-block counter)
    // so IDs stay stable across re-opens even when some blocks are skipped.
    const key = `claude-block-${i}`;
    entries.push({
      key,
      entry: {
        id: key,
        author: "claude",
        range: anchored.range,
        relRange,
        timestamp,
      },
    });
  }

  if (entries.length === 0) return;

  // Split siblings must go before the base key is re-set, or idempotency is
  // only half true. The client splits an entry an insertion landed inside
  // (#1471 gap 3) into `{id}`, `{id}#1`, `{id}#2` — the derived ids exist so
  // this re-stamp can find the family it no longer fully owns. Re-setting
  // `claude-block-3` alone would restore the whole-block range on top of pieces that are still
  // there, painting the same characters twice and silently undoing the split on every re-open.
  // Durably, since the authorship map is persisted wholesale into the session file.
  //
  // Prefix, not exact `#{n}`: a piece that was itself split again is
  // `claude-block-3#1#2`, and it belongs to the same family.
  //
  // A Set lookup on the text before the first `#`, not `entries.some(...)` per
  // key: that was keys × blocks on a re-stamp (#2624). Equivalent, because a
  // base key (`claude-block-{i}`) holds no `#`.
  const stampedBases = new Set(entries.map(({ key }) => key));
  const staleSiblings = [...authorshipMap.keys()].filter((key) => {
    const hash = key.indexOf("#");
    return hash > 0 && stampedBases.has(key.slice(0, hash));
  });

  withMcp(doc, () => {
    for (const key of staleSiblings) authorshipMap.delete(key);
    for (const { key, entry } of entries) {
      authorshipMap.set(key, entry);
    }
  });
}

/**
 * Anchor a flat range and record it as Claude-authored, in one place.
 *
 * Both `tandem_edit` and `tandem_editList` need this, and the entry shape — in
 * particular `relRange` being present only when the anchor is FULL — is the kind
 * of detail that goes quietly wrong when it is written twice.
 *
 * Deliberately not `stampClaudeAuthorshipWholeDoc`: that walks top level only,
 * keys entries `claude-block-${i}` by fragment index and has no end bound, so a
 * mid-document write would re-key every later block.
 */
function stampClaudeRange(doc: Y.Doc, from: FlatOffset, to: FlatOffset): void {
  if (to <= from) return;
  // No hoisted `text` opt, deliberately: `tandem_edit` holds only its PRE-edit text and the comment
  // at the call site requires the stamp to read post-edit state. A same-length replacement ("2024"
  // → "2025") would defeat the length guard, so nothing would catch the mistake. This is a single
  // call, not a loop — let it materialize.
  const anchored = anchoredRange(doc, from, to);
  // Skipping stays the behaviour, and the one case worth naming is benign: an
  // edit whose `newText` ends on a lone high surrogate fails the surrogate check
  // and loses its authorship stamp. The edit itself already landed, so a missing
  // overlay entry is a cosmetic loss, not a corrupt document (#1752).
  //
  // The skip is still LOGGED, because that argument covers `surrogate` only.
  // `out-of-bounds` or `non-integer` here would mean the caller derived
  // `from + newText.length` against a document state that is not the one it just
  // wrote — a coordinate bug, not a cosmetic one.
  if (!anchored.ok) {
    console.error(
      `[document] Authorship stamp skipped: range [${from}, ${to}] — ${describeRangeFailure(anchored)}`,
    );
    return;
  }
  const authorshipMap = doc.getMap(Y_MAP_AUTHORSHIP);
  const rangeId = generateAuthorshipId("claude");
  withMcp(doc, () => {
    authorshipMap.set(rangeId, {
      id: rangeId,
      author: "claude",
      range: anchored.range,
      relRange: anchored.fullyAnchored ? anchored.relRange : undefined,
      timestamp: Date.now(),
    } satisfies AuthorshipRange);
  });
}

/**
 * Text a tool description gains only on a server with ownership on (#2358,
 * ownership design §12): a dark server's `tools/list` is byte-identical to
 * today's. Descriptions are built per `McpServer`, at registration.
 */
function ownedDescription(note: string): string {
  return ownershipOn() ? ` ${note}` : "";
}

/**
 * `tandem_edit`'s first three refusals, in the order it has always answered
 * them: no such document, a read-only document, a newline into plaintext.
 * All three are decided by the arguments or by facts fixed at open, so with
 * ownership on they are answered before the document's queue and never claim
 * (ownership design §5.1); the body calls this too, so there is one copy.
 */
function editEarlyRefusal(documentId: string | undefined, newText: string): McpToolResult | null {
  const r = requireDocument(documentId);
  if (!r) return noClaim(noDocumentError());

  const docState = getCurrentDoc(documentId);
  if (docState?.readOnly) {
    return noClaim(
      mcpError("READ_ONLY", readOnlyToolMessage(docState.format, "Use annotations instead.")),
    );
  }

  // #1460: enforce what this tool's own description claims — a newline
  // in newText is refused in a plain-text document.
  //
  // Inserting a newline literally is harmless in a markdown document —
  // a literal `\n` is a soft wrap the serializer can spell, which is what
  // `whitespace: "pre"` (#1448) exists to preserve. In a PLAINTEXT
  // document it is a shape the file cannot store: save joins blocks with
  // `\n`, so the bytes say two lines while the model says one block, and the next open believes the
  // bytes. The AI's one-paragraph edit reopens as two.
  //
  // Refusing rather than splitting, deliberately. newText is inserted literally into existing
  // blocks and never creates one — every offset the tool returns, and `RANGE_MOVED`'s retry
  // contract, assume the inserted text stays inside one textblock. Silently promoting it to a
  // multi-block insert would change that contract for every caller to fix a case the caller can
  // trivially avoid, and the error names the fix.
  if (isPlaintextFormat(docState?.format) && /[\r\n]/.test(newText)) {
    return noClaim(
      mcpError(
        "INVALID_ARGUMENT",
        `Cannot insert a newline into a '${docState?.format}' document: plaintext formats ` +
          "cannot represent a line break inside a paragraph, so it would reopen as " +
          "separate paragraphs. Issue one tandem_edit per line instead.",
      ),
    );
  }
  return null;
}

/**
 * `tandem_editList`'s first three refusals, in the order it has always
 * answered them; see {@link editEarlyRefusal}.
 */
function editListEarlyRefusal(documentId: string | undefined): McpToolResult | null {
  const r = requireDocument(documentId);
  if (!r) return noClaim(noDocumentError());

  const docState = getCurrentDoc(documentId);
  if (docState?.readOnly) {
    return noClaim(mcpError("READ_ONLY", "Document is read-only — cannot edit lists."));
  }
  const refusal = listFormatRefusal(docState?.format);
  if (refusal) return noClaim(mcpError("FORMAT_ERROR", refusal));
  return null;
}

/**
 * `renameDocument` refusals decided before it touches the disk. Not
 * `PATH_REJECTED`: `assertPathSafe` walks the disk to decide it, so, like
 * every refusal the disk decides, it keeps a claim (ADR-054).
 */
const RENAME_NEVER_CLAIMS: ReadonlySet<string> = new Set([
  "NOT_FOUND",
  "NOT_RENAMABLE",
  "EXTENSION_MISMATCH",
  "INVALID_NAME",
  "INVALID_PATH",
  "READ_ONLY",
]);

function ownerField(owner: ReturnType<typeof callerOwnerInfo>): { owner?: typeof owner } {
  return owner ? { owner } : {};
}

const OPEN_OWNERSHIP_NOTE =
  "Opening a document makes this session its owner: if another session was answering it by default, or had picked it up, opening takes it over from them, so open a document only when the user asked you to work on it. A document another session opened or was assigned is refused (NOT_DOC_OWNER). Reading needs no open: an already-open document can be read with its documentId from tandem_listDocuments.";
const SWITCH_OWNERSHIP_NOTE =
  "Refused (NOT_DOC_OWNER) on a document another session holds: ask the user to click its tab.";
const CLOSE_OWNERSHIP_NOTE = "Refused (NOT_DOC_OWNER) on a document another session holds.";

export function registerDocumentTools(server: McpServer): void {
  const openDocs = getOpenDocs();

  server.tool(
    "tandem_open",
    "Open an existing file in the Tandem editor as a tab and make it the active document; returns a documentId. filePath must be fully qualified (on Windows, starting with a drive letter; anything else returns INVALID_PATH) and the file must already exist — this tool never creates one. Opening a file that is already open switches to its existing tab without reloading it; pass force=true to reload from disk. .html files open read-only (annotate them, don't edit). This does not launch, show or focus the editor window: the user sees the tab the next time they look at a running editor." +
      ownedDescription(OPEN_OWNERSHIP_NOTE),
    {
      filePath: z.string().describe("Absolute path to the file to open"),
      force: z
        .boolean()
        .optional()
        .describe(
          'Reload from disk even if already open, discarding unsaved in-memory edits and the session. For an on-disk .md/.txt file, unsaved edits are first kept as a backup, named in the result as backupKept (restore it with tandem_restoreBackup); if that backup cannot be kept, nothing is reloaded and the call answers BACKUP_FAILED. Other formats keep no backup. Annotations are kept and re-anchored to the reloaded text; any whose text changed may be reported with anchor: "degraded" by tandem_getAnnotations.',
        ),
      authoredBy: z
        .literal("claude")
        .optional()
        .describe(
          "Pass 'claude' when you wrote this file wholesale before opening, to stamp Claude authorship across its content. Idempotent.",
        ),
    },
    withErrorBoundary("tandem_open", async ({ filePath, force, authoredBy }, caller) => {
      // A relative path would resolve against the SERVER's working directory, not the caller's, and
      // the desktop sidecar sets none (#1823). This is a string check on the argument, not root
      // confinement — that is #1666, and this does not decide it. `/api/open` and startup opens are
      // unchanged. Not `path.isAbsolute`: on win32 that accepts a drive-less root-relative path,
      // which still resolves against the cwd's drive.
      if (!isFullyQualifiedPath(filePath)) {
        return mcpError("INVALID_PATH", "filePath must be an absolute path.");
      }
      return ownedOpen(caller, "tandem_open", {
        // Which document this open targets, by the open path's own code. An unsafe path throws in
        // `resolveOpenPath` before any filesystem call and is left for `openFromDisk` to refuse;
        // for any other path the only disk access here is that function's own: `realpathSync`, and
        // on Windows, for a path with an 8.3-shaped component, the short-name expansion's
        // `realpathSync.native` and `lstatSync` (#2400).
        predict: () => {
          try {
            return findOpenTarget(resolveOpenPath(filePath)).id;
          } catch {
            return undefined;
          }
        },
        open: async (expectTargetId) => {
          // ADR-057: a force-reload keeps the unsaved edits it discards as a
          // backup, reported here. A fresh holder per attempt, so a retried
          // open never reports an earlier attempt's backup.
          const unsaved: UnsavedEditsHolder = {};
          try {
            const result = await openFromDisk(filePath, {
              force,
              expectTargetId,
              keepUnsavedEdits: unsaved,
            });

            // Issue #937: attribute Claude-authored documents at creation. Stamp AFTER openFromDisk
            // resolves — content is guaranteed populated, and the durable-sync/channel observers
            // attach later in wireAnnotationStore, so there is no race. Upload/scratchpad paths
            // bypass openFromDisk and are naturally excluded.
            if (authoredBy === "claude") {
              const loaded = requireDocument(result.documentId);
              if (loaded) {
                stampClaudeAuthorshipWholeDoc(loaded.doc);
              }
            }
            // `wakeUrl` rides the TOOL payload, never `toWireResult` — that
            // projection is shared with POST /api/open, /api/upload and
            // /api/scratchpad (mcp/routes/send-open-result.ts), and widening it
            // there would put a transport fact into the document-open wire contract
            // with nothing to catch it (`res.json` takes `unknown`).
            return {
              openedId: result.documentId,
              envelope: mcpSuccess({
                ...toWireResult(result),
                message: openResultMessage(result),
                ...(unsaved.kept ? backupKeptFields(unsaved.kept, "reload") : {}),
                ...wakeUrlField(),
              }),
            };
          } catch (err: unknown) {
            return openFailure(err);
          }
        },
      });
    }),
  );

  /** `tandem_open`'s error mapping, unchanged; `targetChanged` is ownership's retry signal. */
  function openFailure(err: unknown): { envelope: McpToolResult; targetChanged?: boolean } {
    return { envelope: openErrorEnvelope(err), targetChanged: isOpenTargetChanged(err) };
  }

  function isOpenTargetChanged(err: unknown): boolean {
    return (err as NodeJS.ErrnoException).code === "OPEN_TARGET_CHANGED";
  }

  function openErrorEnvelope(err: unknown): McpToolResult {
    {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT" || e.code === "FILE_NOT_FOUND") {
        return mcpError("FILE_NOT_FOUND", e.message);
      }
      if (e.code === "INVALID_PATH") {
        return mcpError("INVALID_PATH", e.message);
      }
      // A force-reload refused because the unsaved edits it would discard could
      // not be kept as a backup (ADR-057). Nothing was reloaded.
      if (e.code === "BACKUP_FAILED") {
        return mcpError("BACKUP_FAILED", e.message);
      }
      // A force-reload whose document was closed during its backup (ADR-057):
      // nothing was reloaded, and the message names any backup kept.
      if (e.code === "NO_DOCUMENT") {
        return mcpError("NO_DOCUMENT", e.message);
      }
      if (e.code === "UNSUPPORTED_FORMAT" || e.code === "FILE_TOO_LARGE") {
        return mcpError("FORMAT_ERROR", e.message);
      }
      // Retryable (#2610): the parser was busy, or a tab's connection swapped the Y.Doc.
      if (e.code === "PARSE_BUSY" || e.code === "RELOAD_IN_PROGRESS")
        return mcpError(e.code, e.message);
      // A read that is refused is not a lock (#1823): on Windows both arrive
      // as EPERM and only the syscall differs (`lockOrPermissionCode`).
      const lockOrPermission = lockOrPermissionCode(e);
      if (lockOrPermission === "FILE_LOCKED") {
        // A force-reload that failed after keeping the unsaved edits (ADR-057)
        // names the backup on the error; the fixed message must not drop it.
        const keptNote = (e as { keptBackupNote?: unknown }).keptBackupNote;
        return mcpError(
          "FILE_LOCKED",
          `File is locked — another program (likely Microsoft Word) has it open. Close it and try again.` +
            (typeof keptNote === "string" ? ` ${keptNote}` : ""),
        );
      }
      if (lockOrPermission === "PERMISSION_DENIED") {
        return mcpError("PERMISSION_DENIED", e.message);
      }
      return mcpError("FORMAT_ERROR", getErrorMessage(err));
    }
  }

  server.tool(
    "tandem_scratchpad",
    "Open a new ephemeral Scratchpad tab for drafting — never touches the filesystem; content is lost when the tab closes. Optionally seed with markdown.",
    {
      content: z
        .string()
        .optional()
        .describe(
          "Initial markdown. Block structure (headings, lists, blank-line-separated paragraphs) is parsed into real blocks.",
        ),
    },
    withErrorBoundary("tandem_scratchpad", async ({ content }, caller) => {
      const result = await openScratchpad(content).catch(scratchpadRefusal);
      if (!("kind" in result)) return result; // a size or busy refusal (#2610)
      // A document this call created is the caller's (ownership design §4.2).
      await takeFreshDocument(caller, result.documentId);
      // A scratchpad seeded with content is a COMPLETE task in one call — no
      // outline, no read, no status. That is the population the wake trigger
      // used to miss entirely: `wakeUrl` was reachable only through read-mode
      // `tandem_status`, so a session that never needed one could not arm and
      // correctly declined to guess the URL.
      return mcpSuccess({
        documentId: result.documentId,
        fileName: result.fileName,
        format: result.format,
        ...wakeUrlField(),
      });
    }),
  );

  server.registerTool(
    "tandem_getTextContent",
    {
      annotations: READ_ONLY_TOOL,
      description:
        "Read the document as plain text whose character offsets are the coordinate system every " +
        "range-taking tool uses (tandem_edit, tandem_comment, tandem_resolveRange). This is the " +
        'read to use before anchoring: the text includes heading prefixes such as "## " and ' +
        "joins blocks with newlines, so offsets taken from it line up exactly. Pass `section` " +
        "with a heading's text (case-insensitive) to read just that section; a `section` read " +
        "returns that section's text only, and its offsets are not document offsets — read " +
        "without `section`, or use tandem_search/tandem_resolveRange, before anchoring. It never returns " +
        "Markdown, even for .md files — Markdown syntax would shift offsets out of this " +
        "coordinate system; call tandem_save and read the file if you need real Markdown.",
      inputSchema: {
        section: z.string().optional().describe("Optional heading text to read only that section"),
        documentId: z
          .string()
          .optional()
          .describe("Target document ID (defaults to active document)"),
      },
      outputSchema: getTextContentOutputShape,
    },
    withStructuredErrors(
      withErrorBoundary("tandem_getTextContent", async ({ section, documentId }) => {
        const r = requireDocument(documentId);
        if (!r) return noDocumentError();

        if (section) {
          const fragment = r.doc.getXmlFragment("default");
          const result = getSection(fragment, section);
          if (!result.found) {
            return mcpError("INVALID_RANGE", `Section "${section}" not found in document.`);
          }
          return mcpStructured({ text: result.text, filePath: r.filePath, section });
        }

        // Always use extractText — its offsets match validateRange/anchoredRange.
        // extractMarkdown adds markdown syntax (e.g. `> ` for blockquotes) that
        // shifts offsets, causing RANGE_MOVED errors in annotation tools.
        const text = extractText(r.doc);
        return mcpStructured({ text, filePath: r.filePath, documentId: r.docId });
      }),
    ),
  );

  server.tool(
    "tandem_getOutline",
    "Get document structure without full content. Headings only by default (low token cost); " +
      "pass includeBlocks to also list every block — paragraphs, list items, their nesting and " +
      "checkbox state — with the character offsets tandem_edit takes.",
    {
      includeBlocks: z
        .boolean()
        .optional()
        .describe(
          "Also return every block, not just headings: node type, flat [from,to) range, nesting " +
            "path, position within its list, and checkbox state. Flat text alone cannot show " +
            "this — a list item reads as bare prose — so pass this before editing inside a list " +
            "or a table. Roughly one entry per block; omit on large documents.",
        ),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    READ_ONLY_TOOL,
    withErrorBoundary("tandem_getOutline", async ({ includeBlocks, documentId }) => {
      const r = requireDocument(documentId);
      if (!r) return noDocumentError();
      const fragment = r.doc.getXmlFragment("default");
      const outline = getOutline(fragment);
      // Opt-in: the outline is the documented cheap read, and `blocks` is
      // roughly one entry per block. Lives here rather than on
      // `tandem_getTextContent` because that tool carries an `outputSchema` (so an unlisted
      // container node would fail validation on a real document) and its `section` branch returns
      // early, which would make structure unobtainable for a section read.
      return mcpSuccess({
        outline,
        totalNodes: fragment.length,
        ...(includeBlocks ? { blocks: collectBlocks(r.doc) } : {}),
      });
    }),
  );

  server.tool(
    "tandem_edit",
    "Replace the text in [from, to) with newText. Offsets are flat offsets from tandem_getTextContent, " +
      "tandem_search, tandem_resolveRange or tandem_getOutline (includeBlocks). from === to inserts newText " +
      "at that point — the only way to insert text mid-document; omit textSnapshot there (it is refused with " +
      "INVALID_ARGUMENT). A range inside one block (including one list item, table cell or quoted " +
      "paragraph) edits that block. A range whose ends are in different top-level blocks merges " +
      "them into one and deletes every block wholly inside it; a range spanning two blocks where " +
      "either end is inside a list, blockquote or table (including two items of one list) returns " +
      "INVALID_RANGE naming the two ranges to edit separately. A range whose start, end or " +
      'interior overlaps heading markup such as "## " returns INVALID_RANGE; split the edit at the ' +
      "heading. A to at the first character of that markup counts as overlapping, so end the range " +
      "before the newline that precedes a heading. newText is inserted literally, never parsed as Markdown, except inside raw markdown source such as [^1], which it joins (use tandem_appendContent or " +
      "tandem_editList for new block structure); a newline in it is refused with INVALID_ARGUMENT in a " +
      "plain-text (.txt) document and otherwise stays a literal line break inside the same " +
      "block (a heading saves it as a space). Returns " +
      "READ_ONLY on a read-only document and EMPTY_DOCUMENT on an empty one.",
    {
      // `.int()` here rather than `.nonnegative()`: `validateRange` owns the bounds (and answers
      // with a `reason` the agent can branch on), but a fractional offset has no meaningful
      // coordinate at all — `String.slice` would silently truncate it (#1752).
      from: z.number().int().describe("Start offset (flat text, inclusive)"),
      to: z
        .number()
        .int()
        .describe(
          "End offset (flat text, exclusive — but a to at the start of heading markup is refused); equal to from for a point insertion",
        ),
      newText: z.string().describe("Replacement text, inserted literally"),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
      textSnapshot: z
        .string()
        .optional()
        .describe(
          "Expected text at [from, to) — returns RANGE_MOVED with relocated range on mismatch, or RANGE_GONE if text was deleted. Omit for a point insertion (from === to); it is refused there.",
        ),
    },
    withErrorBoundary(
      "tandem_edit",
      async ({ from: rawFrom, to: rawTo, newText, documentId: givenId, textSnapshot }, caller) =>
        ownedWrite(
          caller,
          "tandem_edit",
          {
            given: givenId,
            resolve: () => writeTarget(givenId),
            preflight: (id) => editEarlyRefusal(id, newText),
          },
          (documentId) =>
            // #651 presence: tandem_edit targets text (not an annotation), so the
            // marker is the generic status-bar "Claude is working" indicator.
            withTypingPresence({ tool: "tandem_edit", documentId, caller }, async () => {
              const early = editEarlyRefusal(documentId, newText);
              if (early) return early;
              const r = requireDocument(documentId);
              if (!r) return noClaim(noDocumentError());

              // An empty document has no addressable range — resolveToElement returns
              // null on a zero-length fragment, which would otherwise surface as a
              // confusing generic INVALID_RANGE. Point the agent at the seeding path.
              if (r.doc.getXmlFragment("default").length === 0) {
                return mcpError(
                  "EMPTY_DOCUMENT",
                  "Document is empty — no text range to edit. Seed content with tandem_appendContent({ content }) or tandem_scratchpad({ content }).",
                );
              }

              const from = toFlatOffset(rawFrom);
              const to = toFlatOffset(rawTo);

              // POINT INSERTION IS SUPPORTED, and the `allowEmpty` below is what keeps
              // it so. `replaceFlatRangeInElement` guards only its DELETE on
              // `to > from` and always inserts, so `tandem_edit(n, n, "X")` has always inserted at
              // n — and it is the only mid-document insert this server has (`tandem_appendContent`
              // appends at the document END and is markdown-only). Refusing every `from === to`
              // removed a working capability with no replacement.
              //
              // The one genuine no-op is a point range with nothing to insert. It is
              // answered HERE, ahead of `validateRange`, so the wire still carries
              // `reason: "empty"` for it. Everything downstream then runs on the empty
              // range exactly as before — in particular the heading-overlap check, so
              // `(1, 1, "X")` inside `"## "` is still HEADING_OVERLAP.
              if (from === to && newText === "") {
                // Decided by the arguments alone, so it leaves no claim (#2358).
                return noClaim(
                  mcpError(
                    "INVALID_RANGE",
                    `Invalid range: [${from}, ${to}) is empty and newText is empty — nothing to do. ` +
                      "Pass a non-empty newText to insert at this position, or a non-empty range to replace.",
                    { reason: "empty" },
                  ),
                );
              }

              // A point insertion collides with the standing "always pass textSnapshot" advice, and
              // the collision is DESTRUCTIVE, so it is refused rather than papered over. A point
              // range slices to `""`, which never equals a non-empty snapshot, so staleness fires
              // and relocation answers RANGE_MOVED naming the span of the snapshot TEXT — and the
              // documented retry ("use resolvedFrom/resolvedTo") then replaces those characters
              // with `newText`. The agent asked to insert and got a deletion, having followed both
              // documented rules.
              //
              // There is no coherent snapshot for a zero-length range to verify, so
              // the fix is to omit it, and the message says so.
              if (from === to && textSnapshot) {
                return noClaim(
                  mcpError(
                    "INVALID_ARGUMENT",
                    `A point insertion at ${from} cannot carry a textSnapshot: a zero-length range ` +
                      "matches no text, so the snapshot would always look stale and the RANGE_MOVED " +
                      "retry would turn your insert into a replacement. Omit textSnapshot for a point " +
                      "insertion, or pass the range you mean to replace.",
                  ),
                );
              }

              // `normalizeSpaceClass` (#1622): `textSnapshot` here is the CALLER's, transcribed
              // from `tandem_getTextContent`, where a U+00A0 is indistinguishable from U+0020 — so
              // an exact-only comparison answers RANGE_GONE for text that is present. The server's
              // own STORED-snapshot re-anchoring (the watcher's probe and anchor) stays byte-exact.
              //
              // `rejectHeadingInterior` (#1766). The endpoint-only check let
              // `tandem_edit(4, 13, "X")` on `"Para one\n## Head\nTail"` step straight over `"## "`
              // and produce `"ParaXead\nTail"` — the heading deleted, which is exactly what
              // Critical Rule 6 exists to prevent. The two annotation-creating callers carry the
              // same term on their SUGGESTION arm only (a stored `suggestedText` is a rewrite
              // deferred to Accept); their plain-comment arm keeps the endpoint-only rule, because
              // a comment spanning a section is legal.
              const v = validateRange(r.doc, from, to, {
                textSnapshot,
                rejectHeadingOverlap: true,
                rejectHeadingInterior: true,
                allowEmpty: true,
                normalizeSpaceClass: true,
              });
              if (!v.ok) {
                if (v.code === "RANGE_GONE") {
                  return mcpError("RANGE_GONE", "Target text no longer exists in the document.");
                }
                if (v.code === "RANGE_MOVED") {
                  return mcpError(
                    "RANGE_MOVED",
                    "Target text has moved. Use resolvedFrom/resolvedTo to retry.",
                    { resolvedFrom: v.resolvedFrom, resolvedTo: v.resolvedTo },
                  );
                }
                if (v.code === "HEADING_OVERLAP") {
                  // `tandem_edit`'s OWN message, not `rangeFailureToError`'s — that one serves
                  // `tandem_comment`, whose plain arm keeps the endpoint-only rule, and must stay
                  // as it is. Since #1766 this range may overlap a heading in its INTERIOR, where
                  // "target the text content only" is unfollowable: there is no sub-range of the
                  // caller's span that both clears the prefix and covers what they asked to
                  // replace. The split is the only real remedy, so the message names it.
                  return mcpError(
                    "INVALID_RANGE",
                    'Edit range overlaps with heading markup (e.g., "## "). Target the text content only, ' +
                      "or split the edit at the heading boundary and issue one call per block. " +
                      "Use tandem_resolveRange to find the text position.",
                  );
                }
                const refused = mcpError("INVALID_RANGE", v.message, { reason: v.reason });
                return rangeDecidedByArguments(v.reason, from) ? noClaim(refused) : refused;
              }

              const fragment = r.doc.getXmlFragment("default");
              // Resolve to the TEXTBLOCK that owns each offset, at any depth. The old
              // `resolveToElement` pair stopped at the fragment's direct children, so
              // every offset inside a list resolved to the `bulletList` CONTAINER and
              // was rejected with "edit a specific paragraph or list item instead" —
              // advice no tool could follow, because none could address a nested block.
              const startPos = resolveToTextblock(fragment, from);
              const endPos = resolveToTextblock(fragment, to);

              if (!startPos || !endPos) {
                return mcpError(
                  "INVALID_RANGE",
                  `Cannot resolve offset range [${from}, ${to}] to editable text. The range may cover only a container or an image.`,
                );
              }

              const startNode = elementAtPath(fragment, startPos.path);
              const endNode = elementAtPath(fragment, endPos.path);
              if (!startNode || !endNode) {
                return mcpError(
                  "INVALID_RANGE",
                  `Cannot resolve offset range [${from}, ${to}] in document.`,
                );
              }

              // Every rejection below MUST precede the first `withMcp` — Y.js does not
              // roll back a transaction on throw, so a late bail is a partial commit.
              if (sameTextblock(startPos, endPos)) {
                // Same textblock at any depth: a list item, a nested item, a table
                // cell, a blockquote paragraph. `replaceFlatRangeInElement` already
                // handles multi-XmlText/hardBreak interiors, so depth costs nothing.
                withMcp(r.doc, () => {
                  replaceFlatRangeInElement(
                    startNode,
                    startPos.textOffset,
                    endPos.textOffset,
                    newText,
                  );
                });
              } else if (!isTopLevel(startPos) || !isTopLevel(endPos)) {
                // Cross-block where either end is nested. The top-level algorithm below
                // is keyed on `fragment.delete` indices and cannot express "delete the
                // middle items of this list", so refuse rather than corrupt — and name
                // both retry ranges so the caller's next call is mechanical.
                //
                // NB: the test is `isTopLevel` on BOTH ends plus `sameTextblock` above, never
                // top-level-index equality. Two different list items share a top-level
                // index, so an index test reads a cross-item range as same-block and
                // edits with offsets measured against two different elements.
                const startEnd = toFlatOffset(
                  from + (getElementTextLength(startNode) - startPos.textOffset),
                );
                const endStart = toFlatOffset(to - endPos.textOffset);
                return mcpError(
                  "INVALID_RANGE",
                  `Range [${from}, ${to}] spans two blocks and at least one is nested (inside a list, ` +
                    `blockquote or table). tandem_edit replaces text within a single block. Edit them ` +
                    `separately — the first ends at ${startEnd}, the second starts at ${endStart} — or ` +
                    `use tandem_appendContent for new block structure.`,
                );
              } else {
                const startIndex = startPos.path[0];
                const endIndex = endPos.path[0];

                // #1765: this branch merges the tail block into the start block and then DELETES
                // the emptied original. Yjs cannot move items, so every RelativePosition anchored
                // in that element dies the moment the delete lands — including annotations entirely
                // AFTER the edited range, which the edit did not touch. Capture their LIVE
                // positions now, while the anchors still resolve, and re-anchor the survivors after
                // the edit.
                //
                // A live relRange is the only pre-edit position this pass can trust, so a record
                // without one is not remappable and no `refreshRange` (and therefore no flat-text
                // walk) happens here. A resolved range that has COLLAPSED is skipped too: that is
                // #1764's spurious-collapse shape, and remapping it would re-mint exactly the
                // confident anchor #1764 exists to refuse.
                const preEdit: Array<{
                  id: string;
                  ann: Annotation;
                  relRange: RelativeRange;
                  range: DocumentRange;
                }> = [];
                for (const ann of collectAnnotations(
                  r.doc.getMap(Y_MAP_ANNOTATIONS),
                  docHash(r.filePath),
                )) {
                  if (!ann.relRange) continue;
                  const liveFrom = relPosToFlatOffset(r.doc, ann.relRange.fromRel);
                  const liveTo = relPosToFlatOffset(r.doc, ann.relRange.toRel);
                  if (liveFrom === null || liveTo === null) continue;
                  if (liveFrom === liveTo && ann.range.from !== ann.range.to) continue;
                  preEdit.push({
                    id: ann.id,
                    ann,
                    relRange: ann.relRange,
                    range: { from: liveFrom, to: liveTo },
                  });
                }

                withMcp(r.doc, () => {
                  replaceFlatRangeAcrossBlocks(
                    fragment,
                    startIndex,
                    startPos.textOffset,
                    endIndex,
                    endPos.textOffset,
                    newText,
                  );
                });

                // #1765, second half. The population is exactly the captured entries whose anchor
                // no longer resolves — the ones the delete in step 5 killed. Its own transaction,
                // as `stampClaudeRange` below is: `anchoredRange` must read POST-edit state.
                const orphaned = preEdit.filter(
                  (e) =>
                    relPosToFlatOffset(r.doc, e.relRange.fromRel) === null ||
                    relPosToFlatOffset(r.doc, e.relRange.toRel) === null,
                );
                if (orphaned.length > 0) {
                  withMcp(r.doc, () => {
                    const annotationMap = r.doc.getMap(Y_MAP_ANNOTATIONS);
                    // Hoisted: this pass writes only annotation records, so the flat
                    // text is identical on every iteration.
                    const postText = extractText(r.doc);
                    for (const entry of orphaned) {
                      const next = remapRangeAcrossReplacement(
                        entry.range,
                        from,
                        to,
                        newText.length,
                      );
                      // Intersecting the replacement: no correct destination, so
                      // leave it for #1764 to report as `degraded`.
                      if (!next) continue;
                      // `rejectHeadingOverlap` is deliberately omitted — this relocates an EXISTING
                      // annotation rather than creating one, and refusing would drop exactly the
                      // records the destroyed element held. Precedent: the reload remap
                      // (`documents/reload-remap.ts`), which does the same.
                      // `allowEmpty` because point annotations are a real population
                      // (Word comment import emits them) and the remap preserves
                      // `to - from`, so it can never turn a real span into one.
                      // No `surrogates: "ignore"` — Critical Rule 4 enumerates three
                      // callers and this must not be a fourth.
                      const anchored = anchoredRange(r.doc, next.from, next.to, undefined, {
                        allowEmpty: true,
                      });
                      if (!anchored.ok) {
                        console.error(
                          `[tandem_edit] cross-block re-anchor rejected for ${entry.id}: ` +
                            describeRangeFailure(anchored),
                        );
                        continue;
                      }
                      if (!anchored.fullyAnchored) continue;
                      // The arithmetic's fail-safe. With a correct remap this never
                      // fires; a violated assumption leaves the record for #1764 to
                      // report rather than pinning it to a confident wrong anchor.
                      if (snapshotContradicts(entry.ann, postText.slice(next.from, next.to)))
                        continue;
                      annotationMap.set(entry.id, {
                        ...entry.ann,
                        range: anchored.range,
                        relRange: anchored.relRange,
                      });
                    }
                  });
                }
              }

              // Record authorship for the inserted text (Y.Map overlay strategy).
              // This runs in a separate transaction because anchoredRange() reads the
              // Y.Doc state *after* the edit to compute RelativePositions for the new
              // text. Combining it into the edit transaction would anchor against
              // pre-edit state.
              //
              // The split opens no race: `anchoredRange` is synchronous and nothing
              // between the two `withMcp` calls awaits, so Node cannot interleave a
              // remote Y update into the gap. Adding an `await` in this span would
              // create one.
              if (newText.length > 0) {
                stampClaudeRange(r.doc, from, toFlatOffset(from + newText.length));
              }

              return mcpSuccess({ edited: true, from, to, newTextLength: newText.length });
            }),
        ),
    ),
  );

  server.tool(
    "tandem_editList",
    "Change the SHAPE of a list: add an item, remove one, or tick a checkbox. Does not change " +
      "the wording of an item — use tandem_edit for that. Target an item by a flat offset " +
      "anywhere inside it; call tandem_getOutline({ includeBlocks: true }) to see the list's " +
      `items and their offsets. ${docxEnabled() ? "Markdown and .docx documents only." : "Markdown documents only."}`,
    {
      at: z
        .number()
        .describe(
          "A flat character offset anywhere inside the target list item. Take it from a blocks[] " +
            "entry in tandem_getOutline({ includeBlocks: true }) — do not reuse one from before " +
            "your last edit.",
        ),
      op: z
        .enum(["insertAfter", "insertBefore", "remove", "setChecked"])
        .describe(
          "insertAfter / insertBefore add new item(s) next to the target and need `markdown`. " +
            "remove deletes the target item and everything nested under it. setChecked ticks or " +
            "unticks its checkbox and needs `checked`. There is no move op: reordering by " +
            "composing remove + insertAfter loses the item's annotations and authorship, " +
            "because Yjs cannot move a node and the rebuild drops its anchors.",
        ),
      markdown: z
        .string()
        .optional()
        .describe(
          "insertAfter / insertBefore only. One item per line as markdown (`- text`); indent two " +
            "spaces to nest under the line above. A block that is not a list item is wrapped as " +
            "one. Only the NEW items — never re-send the text of the item you are targeting, " +
            "which is left untouched.",
        ),
      checked: z
        .union([z.boolean(), z.null()])
        .optional()
        .describe(
          "setChecked only. true ticks the box, false unticks it, null removes the checkbox and " +
            `leaves an ordinary bullet. ${docxEnabled() ? "Markdown only — Word lists have no checkbox state." : "Markdown only."}`,
        ),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    withErrorBoundary(
      "tandem_editList",
      async ({ at, op, markdown, checked, documentId: givenId }, caller) => {
        const parsedInsert = await parseInsertMarkdown(op, markdown); // before the queue (#2610)
        return ownedWrite(
          caller,
          "tandem_editList",
          { given: givenId, resolve: () => writeTarget(givenId), preflight: editListEarlyRefusal },
          (documentId) =>
            withTypingPresence({ tool: "tandem_editList", documentId, caller }, async () => {
              const early = editListEarlyRefusal(documentId);
              if (early) return early;
              const r = requireDocument(documentId);
              if (!r) return noClaim(noDocumentError());
              const docState = getCurrentDoc(documentId);

              const fragment = r.doc.getXmlFragment("default");
              if (fragment.length === 0) {
                return mcpError(
                  "EMPTY_DOCUMENT",
                  "Document is empty — no list to edit. Seed content with tandem_appendContent.",
                );
              }

              // Bounds-check BEFORE resolving. `resolveToElement` clamps out-of-range
              // offsets to the first/last element, so an `at` past the end silently
              // targets the LAST item and one below zero targets the FIRST — and
              // `op: "remove"` would then delete an item the caller never named and
              // report success. A stale offset is exactly the case this tool's own
              // description warns about, so it must fail loudly rather than guess.
              const flatLength = flatDocLength(r.doc);
              if (!Number.isInteger(at) || at < 0 || at > flatLength) {
                const refused = mcpError(
                  "INVALID_RANGE",
                  `Offset ${at} is outside the document (0..${flatLength}). Re-read the list with ` +
                    "tandem_getOutline({ includeBlocks: true }) — an offset from before your last " +
                    "edit may no longer point where you expect.",
                );
                // A fractional or negative offset is wrong whatever the document
                // holds, so it leaves no claim; one past the end depends on it.
                return !Number.isInteger(at) || at < 0 ? noClaim(refused) : refused;
              }
              const pos = resolveToTextblock(fragment, toFlatOffset(at));
              if (!pos) {
                return mcpError("INVALID_RANGE", `Cannot resolve offset ${at} to a block.`);
              }
              const target = findListTarget(fragment, pos.path);
              if ("error" in target) return mcpError("INVALID_RANGE", target.error);

              // Everything that can refuse must refuse BEFORE the transaction — Y.js
              // does not roll back on throw, so a late bail is a partial commit.
              if (op === "setChecked") {
                if (checked === undefined) {
                  return noClaim(
                    mcpError(
                      "INVALID_ARGUMENT",
                      "setChecked requires `checked` (true, false or null).",
                    ),
                  );
                }
                if (docState?.format === "docx") {
                  return noClaim(
                    mcpError(
                      "FORMAT_ERROR",
                      "Word lists have no checkbox state, so setChecked does not apply to a .docx. " +
                        "The other ops work on this document.",
                    ),
                  );
                }
                withMcp(r.doc, () => {
                  if (checked === null) target.item.removeAttribute("checked");
                  // Stored as a real boolean, matching what y-prosemirror writes when a
                  // user toggles the checkbox, so it round-trips byte-identically.
                  else target.item.setAttribute("checked", checked as any);
                });
                return mcpSuccess({ edited: true, op, itemIndex: target.index + 1, checked });
              }

              if (op === "remove") {
                withMcp(r.doc, () => removeItemAndCollapse(fragment, target));
                return mcpSuccess({ edited: true, op, removedItemIndex: target.index + 1 });
              }

              // insertAfter / insertBefore
              const refused = insertRefusal(op, markdown, parsedInsert);
              if (refused) return refused;
              // Built outside the transaction: a `blockToYxml` throw would strand the delete.
              const { items, deferred } = buildListItemsFromTree(
                (parsedInsert as { tree: Root }).tree,
              );
              if (items.length === 0) {
                return noClaim(mcpError("INVALID_ARGUMENT", "markdown parsed to no list items."));
              }

              const insertAt = op === "insertAfter" ? target.index + 1 : target.index;
              withMcp(r.doc, () => attachItems(target.list, insertAt, items, deferred));

              // Stamp the inserted items as Claude's, using the per-range scheme
              // tandem_edit uses. `stampClaudeAuthorshipWholeDoc` is unusable here: it
              // walks top level only, keys entries by fragment index, and has no end
              // bound, so a mid-document insert would re-key every later block.
              //
              // The range is derived from the document AFTER insertion rather than
              // from the target block's own start. Deriving it from the target stamps
              // the user's existing item — `insertAfter` puts the new items after it,
              // so a span starting at the target covers text Claude did not write, and
              // claiming authorship over the user's prose is worse than claiming none.
              // Scoped to the target list, not the document: the span is a question
              // about `target.list`'s children, and enumerating every block in the
              // file to answer it costs a full traversal plus an allocation per block
              // (1041 of them on this repo's CHANGELOG) — on the long lists this tool
              // exists for, that dominates the mutation itself.
              const listStart =
                at - pos.textOffset - flatOffsetWithinList(target.list, target.index);
              const insertedSpan = flatSpanOfChildren(
                target.list,
                insertAt,
                items.length,
                listStart,
              );
              if (insertedSpan) {
                stampClaudeRange(
                  r.doc,
                  toFlatOffset(insertedSpan.from),
                  toFlatOffset(insertedSpan.to),
                );
              }

              return mcpSuccess({
                edited: true,
                op,
                insertedCount: items.length,
                atItemIndex: insertAt + 1,
              });
            }),
        );
      },
    ),
  );

  server.tool(
    "tandem_appendContent",
    "Append markdown to the END of the document, parsing headings/lists/paragraphs into real blocks (unlike tandem_edit, which inserts text literally into existing blocks). Non-destructive; also seeds an empty document. Markdown documents only.",
    {
      content: z
        .string()
        .describe("Markdown to append. Block structure is parsed into real blocks."),
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
    },
    withErrorBoundary("tandem_appendContent", async ({ content, documentId: givenId }, caller) => {
      // Refusals decided by the arguments or by facts fixed at open are answered before the
      // queue; only PARSE_BUSY (server state) is answered inside it, and claims (#2610).
      const earlyRefusal = (documentId: string | undefined): McpToolResult | null => {
        const r = requireDocument(documentId);
        if (!r) return noClaim(noDocumentError());

        const docState = getCurrentDoc(documentId);
        if (docState?.readOnly) {
          return noClaim(
            mcpError("READ_ONLY", readOnlyToolMessage(docState.format, "Cannot append content.")),
          );
        }
        if (docState && docState.format !== "md") {
          return noClaim(
            mcpError("FORMAT_ERROR", "tandem_appendContent supports markdown documents only."),
          );
        }
        if (Buffer.byteLength(content, "utf-8") > MAX_APPEND_CONTENT_BYTES) {
          return noClaim(
            mcpError(
              "FILE_TOO_LARGE",
              `Content exceeds the ${MAX_APPEND_CONTENT_BYTES}-byte append limit.`,
            ),
          );
        }
        return null;
      };
      const parsedEarly = await parseWithinCap(content); // before the queue (#2610 review)
      return ownedWrite(
        caller,
        "tandem_appendContent",
        { given: givenId, resolve: () => writeTarget(givenId), preflight: earlyRefusal },
        (documentId) =>
          withTypingPresence({ tool: "tandem_appendContent", documentId, caller }, async () => {
            // Sizes `content` before reading the parse done ahead of the queue (#2610).
            const first = earlyRefusal(documentId);
            if (first) return first;
            const parsed = parsedEarly as ParsedArgument;
            const early = refusalBefore(earlyRefusal(documentId), parsed);
            if (early) return early;
            const r = requireDocument(documentId);
            if (!r) return noClaim(noDocumentError());
            const fragment = r.doc.getXmlFragment("default");
            const fragBefore = fragment.length;
            withMcp(r.doc, () => appendMdast(r.doc, (parsed as { tree: Root }).tree));
            const fragAfter = fragment.length;

            // Stamp only the freshly-appended top-level blocks as Claude authorship,
            // mirroring tandem_edit's automatic stamp of inserted text. Skip the
            // whole-fragment walk when nothing was appended (e.g. whitespace-only).
            if (fragAfter > fragBefore) {
              stampClaudeAuthorshipWholeDoc(r.doc, fragBefore);
            }

            return mcpSuccess({
              appended: true,
              // Fragment-element delta, not an mdast-paragraph count: splitParagraphImages
              // can emit multiple elements from one paragraph, so this may exceed the
              // number of source markdown paragraphs.
              blockCount: fragAfter - fragBefore,
            });
          }),
      );
    }),
  );

  server.tool(
    "tandem_save",
    "Write the document's current content back to its file on disk. Tandem snapshots the file's " +
      "original bytes before its first write each server run, so a save is reversible via " +
      "tandem_restoreBackup. " +
      (docxEnabled()
        ? "On .docx this also writes shared comments back as native Word " +
          "comments and returns `fidelityWarnings` when the export downgraded anything — report those " +
          "rather than claiming a clean round-trip. "
        : "") +
      "Check `saved` in the result: it is true only when the file on disk was written. When the " +
      "disk write is skipped the call still succeeds, with saved: false, a machine-readable " +
      "`reason` and only the session saved — for example upload (an uploaded document has no " +
      "path), read-only, UNSUPPORTED_FORMAT (e.g. .html), FILE_MODIFIED (the file changed on disk " +
      "since Tandem last loaded or wrote it) or SAVE_IN_PROGRESS. A document with an unresolved external-change " +
      "conflict returns an EXTERNAL_CONFLICT error instead. The file on disk is never silently overwritten.",
    {
      documentId: z
        .string()
        .optional()
        .describe("Target document ID (defaults to active document)"),
      // `.docx`-only, so a build with `.docx` dark doesn't offer it (ADR-053).
      ...(docxEnabled()
        ? {
            allowImageLoss: z
              .boolean()
              .optional()
              .describe(
                "DESTRUCTIVE. A .docx whose body pictures Tandem couldn't import refuses to save, " +
                  "because the regenerated file would drop them. Pass true to save anyway, " +
                  "permanently removing those pictures from the file on disk. Ask the user first — " +
                  "tandem_convertToMarkdown keeps both the pictures and the edits. Ignored for " +
                  "documents with no dropped pictures, and never overrides a failed post-write " +
                  "verification.",
              ),
          }
        : {}),
    },
    withErrorBoundary("tandem_save", async ({ documentId: rawGiven, allowImageLoss }, caller) => {
      // The id the body acts on is the basename, so that is the id ownership
      // checks: a check on the raw string and a write on its basename could
      // name two different documents.
      const givenId = rawGiven !== undefined ? path.basename(rawGiven) : undefined;
      return ownedWrite(
        caller,
        "tandem_save",
        { given: rawGiven, resolve: () => writeTarget(givenId) },
        async (documentId) => {
          // path.basename eliminates directory components so CodeQL does not trace
          // user input through Map.get(id) to existing.filePath (js/path-injection).
          const safeDocId = documentId !== undefined ? path.basename(documentId) : undefined;
          const r = requireDocument(safeDocId);
          if (!r) return noClaim(noDocumentError());

          const docState = getCurrentDoc(safeDocId);
          const format = docState?.format ?? "txt";
          const readOnly = docState?.readOnly ?? false;

          // `saved` reports whether the DISK file changed, so every session-only
          // branch below answers false (#1798). It used to answer true with
          // `sessionOnly: true` beside it, and `sessionOnly` has no readers
          // anywhere — so the only signal an agent actually reads said the save
          // succeeded while the file on disk was untouched, and a tab close then
          // deleted the session. `reason` is the machine-readable why.

          // Uploaded files have no disk path — session-only save
          if (docState?.source === "upload") {
            await saveSession(r.filePath, format, r.doc);
            const reason: SaveSkipReason = "upload";
            return mcpSuccess({
              saved: false,
              sessionOnly: true,
              reason,
              filePath: r.filePath,
              message:
                "Session saved (annotations preserved). This file was uploaded — no disk path to save to.",
            });
          }

          // Read-only documents — session-only save. Two tiers, and telling them
          // apart is the point: a doc the user asked to keep read-only (View
          // Changelog, `POST /api/open {readOnly:true}`) gets the neutral fact,
          // while one that is read-only BECAUSE its format has no way back to disk
          // (#1798, `.html`) gets the cause. Saying "the document is read-only" to
          // the second names the mechanism instead of the reason, and the user
          // never asked for read-only. `.docx` is not read-only at all (#576); it
          // round-trips through the binary save branch below.
          if (readOnly) {
            await saveSession(r.filePath, format, r.doc);
            const unsaveable = !canSaveToDisk(format);
            const reason: SaveSkipReason = unsaveable ? "UNSUPPORTED_FORMAT" : "read-only";
            return mcpSuccess({
              saved: false,
              sessionOnly: true,
              reason,
              filePath: r.filePath,
              message: unsaveable
                ? `Session saved (annotations preserved). Source file unchanged — this format (${format}) cannot be written back to disk.`
                : "Session saved (annotations preserved). Source file unchanged — document is read-only.",
            });
          }

          // Delegate to shared save function (handles .docx body export back to disk)
          const result = await saveDocumentToDisk(r.docId, "mcp", { allowImageLoss });
          if (result.status === "saved") {
            // Surface .docx body-export fidelity warnings (#576) so the agent knows
            // what the round-trip downgraded (e.g. unsupported blocks → plain text).
            return mcpSuccess({
              saved: true,
              filePath: r.filePath,
              ...(result.fidelityWarnings && result.fidelityWarnings.length > 0
                ? { fidelityWarnings: result.fidelityWarnings }
                : {}),
              // Post-write verification advisories (#1123 0e). Content-free strings;
              // surfaced so the agent knows the save may have lost content
              // unexpectedly (the user's original is backed up). A `blocked` verdict
              // never reaches here — it aborts the save (result.status === "error").
              ...(result.integrityWarnings && result.integrityWarnings.length > 0
                ? { integrityWarnings: result.integrityWarnings }
                : {}),
              // How many KINDS of Word feature the import couldn't bring in (#1142
              // G3) — so the agent knows this save overwrote an original that had
              // things the model never held. A capped category count, NOT a feature
              // count, and the lines themselves stay user-only (see the note in
              // docx-lost-features.ts on why import losses don't cross to Claude).
              ...(result.unpreservedImports
                ? { unpreservedImports: result.unpreservedImports }
                : {}),
            });
          }
          if (result.status === "skipped") {
            // Fall back to session-only save for skipped formats. The disk save
            // did NOT happen, so persist the dirty flag (#1069) and any pending
            // conflict (#1238): without them a skipped save would write a
            // clean-looking session that a restart then discards — losing the only
            // copy of the unsaved edits, or silently laundering away a conflict the
            // user still has to decide.
            await persistSkippedSaveSession(r.docId);
            // An external-conflict skip is not a save at any level Claude can act
            // on, and `saved: true` would be a lie it has no way to check. Report
            // it as an error instead — the resolution is a human keep-vs-reload
            // choice in the editor, which no MCP tool exposes. Ordering matters:
            // the session write above must happen first, or the carry is dead code.
            //
            // Branches on `skipCode`, not `reason`: `reason` is free-form prose
            // (SaveResult's own contract says as much) and `skipCode` is the
            // machine-readable discriminator added specifically so callers don't
            // depend on exact wording (review finding — this branch had drifted
            // to the string it was meant to avoid).
            if (result.skipCode === "EXTERNAL_CONFLICT") {
              // Name the document — with several open, "a conflict" isn't
              // actionable — and name BOTH exits. The banner is the normal one, but
              // it needs a browser/desktop client; in stdio there is none, and
              // pointing only at it would describe a remedy the caller cannot
              // reach. tandem_open force:true works in either mode.
              return mcpError(
                "EXTERNAL_CONFLICT",
                `${r.filePath} changed on disk while it had unsaved edits. The session was saved, but the disk save was blocked. The user resolves this with Keep or Reload in the editor's banner; if no editor is attached, tandem_open with force: true reloads from disk and discards the unsaved edits (annotations are kept and re-anchored).`,
                { documentId: r.docId, filePath: r.filePath },
              );
            }
            // Verbatim, so the tool's `reason` cannot drift from the skip code the
            // save path actually produced.
            const reason: SaveSkipReason | undefined = result.skipCode;
            return mcpSuccess({
              saved: false,
              sessionOnly: true,
              reason,
              filePath: r.filePath,
              // #2273: the answer is the user's, and no tool takes it. Say so, name
              // the no-editor exit (stdio has no banner), and warn off closing —
              // until the user answers, the session is the only copy of the edits.
              message:
                result.skipCode === "READ_ONLY_FILE"
                  ? `Session saved. Disk save skipped: ${r.filePath} is read-only on disk. Tandem does not overwrite a read-only file unless the user chooses Overwrite in the editor's banner (Windows offers no Overwrite: the user clears Read-only in the file's Properties). If the user dismissed the banner with Not now, pressing Ctrl+S in the editor shows it again. If no editor is attached, the user can make the file writable and you can call tandem_save again. Do not close the document meanwhile: its unsaved edits exist only in the session.`
                  : `Session saved. Disk save skipped: ${result.reason}`,
            });
          }
          // result.status === "error"
          // One code per condition, matching `tandem_open` and `tandem_applyChanges`
          // (#1823): a permission refusal is not a lock, and on Windows the syscall
          // is what tells them apart (`lockOrPermissionCode`). VERIFY_BLOCKED still
          // falls through to FORMAT_ERROR, carried in `details.errorCode`; giving it
          // its own wire code is #2004.
          const code =
            lockOrPermissionCode({ code: result.errorCode, syscall: result.errorSyscall }) ??
            "FORMAT_ERROR";
          return mcpError(code, result.reason ?? "Save failed", { errorCode: result.errorCode });
        },
      );
    }),
  );

  server.registerTool(
    "tandem_status",
    {
      annotations: IDEMPOTENT_WRITE_TOOL,
      description:
        'Read or set editor status. Without `text`: returns the collaboration mode ("solo" means hold annotations, "tandem" means surface them), the active document, every open document with its readOnly flag, and the wake URL to arm a watch on (absent when no wake transport is running). With `text`: sets your status text for the target document, shown in the editor\'s status bar (if a different session owns that document, nothing is written); focusParagraph/focusOffset optionally place your presence marker. A status is not a chat message — use tandem_reply to talk to the user.',
      inputSchema: {
        text: z.string().optional().describe("Status text to display — omit for read-only"),
        focusParagraph: z
          .number()
          .optional()
          .describe("Index of paragraph the AI is focusing on (write mode only)"),
        focusOffset: z
          .number()
          .optional()
          .describe("Flat character offset for precise cursor positioning (write mode only)"),
        documentId: z
          .string()
          .optional()
          .describe("Target document ID for status write (defaults to active document)"),
      },
      outputSchema: ownershipOn()
        ? { ...statusOutputShape, ...statusOwnershipShape }
        : statusOutputShape,
    },
    withStructuredErrors(
      withErrorBoundary(
        "tandem_status",
        async ({ text, focusParagraph, focusOffset, documentId }, caller) => {
          // Write mode — update Claude's status shown in the editor
          if (text !== undefined) {
            const current = getCurrentDoc(documentId);
            if (!current) {
              return mcpStructured({
                status: text,
                // A named id that is not open is not "no document open" — other
                // documents may well be (#1823). Truthy, not `!== undefined`:
                // `getCurrentDoc("")` returns null without looking "" up, so
                // an empty id is no id and must not print `Document  is`.
                warning: documentId
                  ? `Document ${documentId} is not open — status not broadcast to editor.`
                  : "No document open — status not broadcast to editor.",
              });
            }
            // #2167 (amending design §5.2): the editor shows a document's
            // status only from its holder, and the entry is one value per
            // document, so a write while another session holds it would only
            // erase the holder's. Nothing is written; the caller is told so.
            const heldByAnother = focusHeldByAnother(caller, current.docName);
            if (heldByAnother === "no-owner") return noOwnerRefusal("tandem_status");
            if (heldByAnother)
              return mcpStructured({ status: text, warning: STATUS_NOT_SHOWN_WARNING });
            const { by } = presenceStamp(caller, current.docName);
            const doc = getOrCreateDocument(current.docName);
            const awarenessMap = doc.getMap(Y_MAP_AWARENESS);
            withMcp(doc, () => {
              // #651: preserve the in-flight `working` marker so a status
              // update during a wrapped tool call (tandem_comment / _edit /
              // _reply / _annotationReply) doesn't wipe the typing indicator.
              const prev = awarenessMap.get(Y_MAP_CLAUDE) as ClaudeAwareness | undefined;
              awarenessMap.set(Y_MAP_CLAUDE, {
                status: text,
                timestamp: Date.now(),
                active: true,
                focusParagraph: focusParagraph ?? null,
                focusOffset: focusOffset ?? null,
                ...(by ? { by } : {}),
                ...(prev?.working ? { working: prev.working } : {}),
              });
            });
            // This write claims `active: true` and nothing here can ever clear it
            // — arm the expiry sweep so the claim has a bounded lifetime.
            noteClaudeActivity(current.docName);
            return mcpStructured({ status: text });
          }

          // Read mode — return editor status summary
          const activeId = getActiveDocId();
          const active = activeId ? openDocs.get(activeId) : null;

          const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
          const ctrlAwareness = ctrlDoc.getMap(Y_MAP_USER_AWARENESS);
          const mode = TandemModeSchema.catch(TANDEM_MODE_DEFAULT).parse(
            ctrlAwareness.get(Y_MAP_MODE),
          );

          // Reported rather than hardcoded in SKILL.md, because a wake URL that
          // names the wrong port fails SILENTLY — the model opens a socket to
          // whatever unrelated service holds 3479 and believes it is armed.
          // Absent (not a guess) when no wake transport is running: stdio mode
          // has no HTTP server to attach one to.
          return mcpStructured({
            running: true,
            mode,
            // #1733: who last wrote the mode key (opaque connection tag, server
            // origin tag, restore, or unknown), and what it read at that moment.
            modeProvenance: readModeProvenance(),
            storeReadOnly: isStoreReadOnly(),
            ...wakeUrlField(),
            activeDocument: active
              ? { documentId: active.id, filePath: active.filePath, format: active.format }
              : null,
            openDocuments: Array.from(openDocs.values()).map((d) => ({
              documentId: d.id,
              filePath: d.filePath,
              format: d.format,
              readOnly: d.readOnly,
            })),
            documentCount: docCount(),
            // Ownership (design §5.7): which session this is, so the user can
            // ask. Absent on a dark server, whose schema has no such field.
            ...ownerField(callerOwnerInfo(caller)),
          });
        },
      ),
    ),
  );

  server.tool(
    "tandem_close",
    "Close a document's tab (the active document when documentId is omitted); if it was the active document, another open document, if any, becomes active. Closing does not save: edits not yet written by tandem_save or autosave are discarded (unless an external-change conflict is pending, whose session is kept), and a scratchpad's content is gone. For an on-disk .md/.txt file those edits are first kept as a backup, named in the result as backupKept (restore it with tandem_restoreBackup after reopening); if that backup cannot be kept, the document stays open and the call answers BACKUP_FAILED. Annotations on an on-disk file are kept and return when it is reopened." +
      ownedDescription(CLOSE_OWNERSHIP_NOTE),
    {
      documentId: z
        .string()
        .optional()
        .describe("Document ID to close (defaults to active document)"),
    },
    withErrorBoundary("tandem_close", async ({ documentId: rawGiven }, caller) => {
      // Checked on the basename, the id the body closes (see tandem_save).
      const givenId = rawGiven !== undefined ? path.basename(rawGiven) : undefined;
      return ownedWrite(
        caller,
        "tandem_close",
        { given: rawGiven, resolve: () => writeTarget(givenId) },
        async (documentId) => {
          // path.basename eliminates directory components — CodeQL taint-terminator
          // before documentId reaches closeDocumentById's Map.get/FS sinks.
          const rawId = documentId ?? getActiveDocId();
          if (!rawId) return noClaim(mcpError("NO_DOCUMENT", "No document to close."));
          const id = path.basename(rawId);

          const result = await closeDocumentById(id, { keepUnsavedEdits: true });
          if (!result.success) {
            // ADR-057: the unsaved edits could not be kept, so the document
            // stays open with them. The call did reach the document, so the
            // claim it made stands.
            if (result.code === "BACKUP_FAILED") return mcpError("BACKUP_FAILED", result.error);
            return noClaim(mcpError("NO_DOCUMENT", result.error));
          }

          return mcpSuccess({
            closed: true,
            was: result.closedPath,
            activeDocumentId: result.activeDocumentId,
            ...(result.unsavedEditsKept ? backupKeptFields(result.unsavedEditsKept, "close") : {}),
          });
        },
      );
    }),
  );

  server.tool(
    "tandem_rename",
    "Rename an open on-disk file (same directory, same extension); document stays open with annotations intact. Not for scratchpads/uploads or read-only files.",
    {
      newName: z
        .string()
        .describe("New file name (basename only, e.g. 'notes.md' — must keep the same extension)"),
      documentId: z
        .string()
        .optional()
        .describe("Document ID to rename (defaults to active document)"),
    },
    withErrorBoundary(
      "tandem_rename",
      async ({ newName: rawNewName, documentId: rawGiven }, caller) => {
        // Checked on the basename, the id the body renames (see tandem_save).
        const givenId = rawGiven !== undefined ? path.basename(rawGiven) : undefined;
        // The two argument refusals, in today's order, ahead of the queue.
        const nameRefusal = (): McpToolResult | null =>
          path.basename(rawNewName)
            ? null
            : noClaim(mcpError("INVALID_NAME", "newName must not be empty."));
        return ownedWrite(
          caller,
          "tandem_rename",
          { given: rawGiven, resolve: () => writeTarget(givenId), preflight: nameRefusal },
          async (rawDocId) => {
            const rawId = rawDocId ?? getActiveDocId();
            if (!rawId) return noClaim(mcpError("NO_DOCUMENT", "No document to rename."));
            // Sanitize via path.basename() — CodeQL's recognized taint-terminator for
            // js/path-injection. Both values are hashes or basenames (no separators on
            // valid input); the calls break the taint chain before reaching fs sinks.
            const id = path.basename(rawId);
            if (!id)
              return noClaim(mcpError("BAD_REQUEST", "documentId resolved to an empty string."));
            const newName = path.basename(rawNewName);
            if (!newName) return noClaim(mcpError("INVALID_NAME", "newName must not be empty."));

            const result = await renameDocument(id, newName);
            if (result.status === "error") {
              const reason = result.reason ?? "Rename failed.";
              // `errorCode` is an open string: `renameDocument`'s catches pass a raw
              // errno (`EXDEV`, `EACCES`, `UNKNOWN`) through it. Narrow against the
              // wire vocabulary rather than casting, and carry an unlisted one in
              // `details.errorCode`, the shape `tandem_save` uses (#1851).
              const parsed = ToolErrorCodeSchema.safeParse(result.errorCode);
              if (parsed.success) {
                const refused = mcpError(parsed.data, reason);
                // Decided by the name asked for or by what kind of document this
                // is, before `renameDocument` touches the disk: these never claim.
                return RENAME_NEVER_CLAIMS.has(parsed.data) ? noClaim(refused) : refused;
              }
              return mcpError("RENAME_FAILED", reason, { errorCode: result.errorCode });
            }

            return mcpSuccess({
              renamed: true,
              from: result.oldPath,
              to: result.newPath,
              fileName: result.fileName,
            });
          },
        );
      },
    ),
  );

  const listOwnerLabels = ownershipOn();
  server.registerTool(
    "tandem_listDocuments",
    {
      annotations: READ_ONLY_TOOL,
      description: "List all open documents with their IDs, file paths, and formats.",
      inputSchema: {},
      // Each document's owner label (#2358 PR 5c; ownership design §5.7) is
      // declared and sent only at a flag-on registration, so a dark
      // `tools/list` and every dark output stay exactly as before.
      outputSchema: listOwnerLabels ? listDocumentsOwnershipOutputShape : listDocumentsOutputShape,
    },
    withStructuredErrors(
      withErrorBoundary("tandem_listDocuments", async (_args, caller) => {
        return mcpStructured({
          documents: Array.from(openDocs.values()).map((d) => {
            const owner = listOwnerLabels ? ownerLabelFor(caller, d.id) : undefined;
            return {
              ...toDocListEntry(d),
              isActive: d.id === getActiveDocId(),
              ...(owner !== undefined ? { owner } : {}),
            };
          }),
          activeDocumentId: getActiveDocId(),
          count: docCount(),
        });
      }),
    ),
  );

  // The same owner label as `tandem_listDocuments`' entries (#2358 PR 5c,
  // Bryan 2026-11-24), decided at registration as that tool's is, so a dark
  // registration's output stays exactly as before. The tool declares no
  // output schema, so `tools/list` is unchanged either way.
  const switchOwnerLabel = ownershipOn();
  server.tool(
    "tandem_switchDocument",
    "Switch the active document. Tools will operate on this document by default." +
      ownedDescription(SWITCH_OWNERSHIP_NOTE),
    {
      documentId: z.string().describe("Document ID to switch to"),
    },
    withErrorBoundary("tandem_switchDocument", async ({ documentId }, caller) => {
      if (!hasDoc(documentId)) {
        return mcpError("NO_DOCUMENT", `Document ${documentId} is not open.`);
      }
      // Owner-only where an owner exists, and it never claims (ownership
      // design §5.6). Synchronous: nothing awaits between this and the switch.
      const refused = switchRefusal(caller, "tandem_switchDocument", documentId);
      if (refused) return refused;
      activateDocument(documentId);
      // Read after the switch, which never claims: the caller's own label, or
      // null, since another holder was refused above.
      const owner = switchOwnerLabel ? ownerLabelFor(caller, documentId) : undefined;
      return mcpSuccess({
        activeDocumentId: documentId,
        ...toDocListEntry(openDocs.get(documentId)!),
        ...(owner !== undefined ? { owner } : {}),
      });
    }),
  );

  // `.docx`-only, so it is not registered while `.docx` ships dark (ADR-053).
  // Its `/api/convert` twin stays mounted and is inert: it needs an open `.docx`.
  if (docxEnabled())
    server.tool(
      "tandem_convertToMarkdown",
      "Convert a .docx document to an editable Markdown file. Writes the .md file to disk and opens it as a new tab.",
      {
        documentId: z
          .string()
          .optional()
          .describe("Document ID of the .docx to convert (defaults to active document)"),
        outputPath: z
          .string()
          .optional()
          .describe(
            "Custom output DIRECTORY for the .md file (must already exist; defaults to the .docx's own directory). The filename is always derived from the source document and cannot be chosen.",
          ),
      },
      withErrorBoundary(
        "tandem_convertToMarkdown",
        async ({ documentId: rawGiven, outputPath }, caller) => {
          // Checked on the basename, the id the body converts (see tandem_save).
          const givenId = rawGiven !== undefined ? path.basename(rawGiven) : undefined;
          return ownedWrite(
            caller,
            "tandem_convertToMarkdown",
            { given: rawGiven, resolve: () => writeTarget(givenId) },
            async (documentId) => {
              // path.basename eliminates directory components so CodeQL does not trace
              // user input through Map.get(id) to existing.filePath (js/path-injection).
              const safeDocId = documentId !== undefined ? path.basename(documentId) : undefined;
              try {
                const result = await convertToMarkdown(safeDocId, outputPath);
                // The Markdown document this call created is the caller's.
                await takeFreshDocument(caller, result.documentId);
                return mcpSuccess({
                  converted: true,
                  outputPath: result.outputPath,
                  documentId: result.documentId,
                  fileName: result.fileName,
                  message: `Converted to Markdown: ${result.fileName}`,
                });
              } catch (err: unknown) {
                const e = err as NodeJS.ErrnoException;
                if (e.code === "NO_DOCUMENT") {
                  // `safeDocId` is what `convertToMarkdown` actually received. A
                  // named-but-closed id gets a message echoing the (possibly
                  // basename-rewritten) id itself, like `tandem_switchDocument` above —
                  // `convertToMarkdown`'s own thrown message is the generic "No
                  // document is open, or..." sentence, which never names the id that
                  // was actually looked up.
                  //
                  // TRUTHINESS, not `!== undefined`: `getCurrentDoc` (registry.ts)
                  // resolves `"" ?? activeDocId` to `""`, then returns null from its
                  // `if (!id)` guard WITHOUT consulting the open-document map — so an
                  // empty id genuinely took the no-document-at-all path and belongs on
                  // the shared text. Treating it as "named" printed
                  // `"Document  is not open."`: a sentence with a hole and a double
                  // space, naming an id the server never looked up.
                  return noClaim(
                    safeDocId
                      ? mcpError("NO_DOCUMENT", `Document ${safeDocId} is not open.`)
                      : noDocumentError(),
                  );
                }
                if (e.code === "FILE_NOT_FOUND") return mcpError("FILE_NOT_FOUND", e.message);
                // A path the caller must change, and a source that is not a .docx:
                // decided by the arguments and the format, so they never claim.
                if (e.code === "INVALID_PATH") return noClaim(mcpError("INVALID_PATH", e.message));
                if (e.code === "PERMISSION_DENIED") return mcpError("PERMISSION_DENIED", e.message);
                if (e.code === "EMPTY_CONVERSION") return mcpError("EMPTY_CONVERSION", e.message);
                if (e.code === "CONFLICT") return mcpError("CONFLICT", e.message);
                if (e.code === "OPEN_FAILED") return mcpError("OPEN_FAILED", e.message);
                if (e.code === "UNSUPPORTED_FORMAT")
                  return noClaim(mcpError("FORMAT_ERROR", e.message));
                throw err; // Let withErrorBoundary handle unexpected errors
              }
            },
          );
        },
      ),
    );
}

/** The tool's early refusal, else its Markdown argument's (#2610), which claims only when busy. */
/**
 * `tandem_editList`'s insert markdown: missing, over the cap, then the parse's own refusal,
 * answered where the old inline parse ran, after every check on the list itself (#2610).
 */
function insertRefusal(
  op: string,
  markdown: string | undefined,
  parsed: ParsedArgument | undefined,
): McpToolResult | null {
  if (!markdown || markdown.trim() === "") {
    return noClaim(
      mcpError("INVALID_ARGUMENT", `${op} requires \`markdown\` for the new item(s).`),
    );
  }
  if (Buffer.byteLength(markdown, "utf-8") > MAX_APPEND_CONTENT_BYTES) {
    return noClaim(
      mcpError("FILE_TOO_LARGE", `markdown exceeds the ${MAX_APPEND_CONTENT_BYTES}-byte limit.`),
    );
  }
  return refusalBefore(null, parsed);
}

function refusalBefore(early: McpToolResult | null, parsed?: ParsedArgument): McpToolResult | null {
  if (early || !parsed || !("refusal" in parsed)) return early;
  return parsed.decidedByArgument ? noClaim(parsed.refusal) : parsed.refusal;
}
