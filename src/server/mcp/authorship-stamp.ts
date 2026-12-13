import * as Y from "yjs";
import { Y_MAP_AUTHORSHIP } from "../../shared/constants.js";
import { withMcp } from "../../shared/origins.js";
import type { RelativeRange } from "../../shared/positions/types.js";
import { childrenOf, elementOffsetToRelPos } from "../../shared/positions/ydoc.js";
import type { AuthorshipRange } from "../../shared/types.js";
import { describeRangeFailure, validateFlatRange } from "../positions.js";
import { extractText, getElementTextLength, getHeadingPrefixLength } from "./document-model.js";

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
