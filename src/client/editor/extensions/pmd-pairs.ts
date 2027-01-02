import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { formatAttrValue } from "../../../shared/pmd/attrs";
import { type PairedChild, pairMarkers } from "../../../shared/pmd/view";
import { freeName, type Named, namesIn } from "../utils/pmd-names";
import { isRaw, ORDINARY } from "./markdown-html";
import { markerOf } from "./pmd-breaks";
import { pastedSource, touchedRanges } from "./pmd-marks";
import { answeredNames } from "./pmd-view";

/** Where the partners to take out next stand. */
const pairsKey = new PluginKey<readonly number[]>("pmdPairs");
const NONE: readonly number[] = [];

/**
 * Keeps a local edit of a `.pmd` from leaving half a construct behind, which
 * would take every page of the file away (`bad-directive`, `bad-field`,
 * `duplicate-id`):
 *
 *  - **A box goes out as a pair.** Deleting its opening or closing line deletes
 *    the other one too, and one undo brings both back.
 *  - **Source whose text is all deleted** is an ordinary paragraph again: what is
 *    typed there next is text.
 *  - **A pasted copy gets names of its own** where the document has them already.
 *
 * The other line goes in a dispatch of its own, straight after the user's. The
 * binding tells which paragraph is which by what stands still beside it, so
 * with both lines gone at once a lone paragraph between them would be written
 * anew, and every comment on it would lose its place.
 *
 * Remote changes and undo are left alone. What this misses (a marker deleted
 * letter by letter, Claude's edits) the save puts right (`pmd/stray-closers.ts`).
 */
export const PmdPairsExtension = Extension.create<{ getFormat: () => string | undefined }>({
  name: "pmdPairs",

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: pairsKey,
        state: {
          init: () => NONE,
          apply(tr, leftover) {
            const found: readonly number[] | undefined = tr.getMeta(pairsKey);
            if (found) return found;
            if (leftover.length === 0 || !tr.docChanged) return leftover;
            // An undo may have brought the other half back.
            if (tr.getMeta(ySyncPluginKey)) return NONE;
            return leftover.flatMap((pos) => {
              const now = tr.mapping.mapResult(pos, 1);
              return now.deletedAfter ? [] : [now.pos];
            });
          },
        },
        appendTransaction: (trs, old, state) => {
          if (this.options.getFormat() !== "pmd" || !trs.some((t) => t.docChanged)) return null;
          if (trs.some((t) => t.getMeta(ySyncPluginKey) || t.getMeta(pairsKey))) return null;
          const tr = state.tr;
          if (trs.some(isPaste)) renamePasted(tr, touchedRanges(trs), answeredNames(state));
          const gone = goneSource(trs, old.doc);
          for (const { block } of gone) emptied(tr, state.doc, block);
          // A cut or a drag may be half of a move.
          const moved = trs.some((t) => ["cut", "drop"].includes(t.getMeta("uiEvent")));
          const partners = moved ? [] : partnersLeft(trs, old, state, gone);
          if (partners.length > 0) {
            tr.setMeta(
              pairsKey,
              partners.map((pos) => tr.mapping.map(pos, 1)),
            );
          }
          return tr.docChanged || partners.length > 0 ? tr : null;
        },
        view: () => ({
          update(view) {
            if (pairsKey.getState(view.state)?.length) queueMicrotask(() => dropPartners(view));
          },
        }),
      }),
    ];
  },
});

const isPaste = (tr: Transaction): boolean =>
  ["paste", "drop"].includes(tr.getMeta("uiEvent")) ||
  tr.getMeta("paste") === true ||
  tr.getMeta(pastedSource) === true;

/** A container's markers paired up, and whether every box in it has both its lines. */
interface Pairs {
  of: PairedChild[];
  balanced: boolean;
}

export function pairsOf(children: readonly PmNode[]): Pairs {
  const markers = children.map(markerOf);
  const of = pairMarkers(markers);
  const balanced = of.every(
    (p, i) => p.partner !== undefined || !markers[i] || markers[i].kind === "leaf",
  );
  return { of, balanced };
}

const paired = new WeakMap<PmNode, Pairs>();
function pairsIn(parent: PmNode): Pairs {
  let found = paired.get(parent);
  if (!found) {
    found = pairsOf(parent.children);
    paired.set(parent, found);
  }
  return found;
}

interface Followed {
  /** Where the block's own start is now, or null when the block is gone. */
  block: number | null;
  /** Whether nothing of its text is left. */
  gone: boolean;
  /** Where its text is now. */
  text: number;
}

/** Follows a textblock by its text, not its place: Enter at its start moves it down. */
function follow(trs: readonly Transaction[], pos: number, node: PmNode): Followed {
  let block: number | null = pos;
  let from = pos + 1;
  let to = pos + node.nodeSize - 1;
  let gone = from === to;
  for (const { mapping } of trs) {
    if (block !== null) {
      const r = mapping.mapResult(block, 1);
      block = r.deletedAfter ? null : r.pos;
    }
    from = mapping.map(from, 1);
    to = mapping.map(to, -1);
    gone ||= from >= to;
  }
  return { block, gone, text: from };
}

interface Gone {
  node: PmNode;
  /** Its place before. */
  pos: number;
  /** Where the block is now, without its text, if it is anywhere. */
  block: number | null;
}

/** The blocks of source that lost all their text. Found by the steps' own ranges: every closer reads the same. */
function goneSource(trs: readonly Transaction[], old: PmNode): Gone[] {
  const maps = trs.flatMap((t) => t.mapping.maps);
  const found = new Map<number, Gone>();
  maps.forEach((map, k) => {
    map.forEach((start, end) => {
      if (start === end) return;
      let from = start;
      let to = end;
      for (let j = k - 1; j >= 0; j--) {
        const back = maps[j].invert();
        from = back.map(from, -1);
        to = back.map(to, 1);
      }
      old.nodesBetween(from, to, (node, pos) => {
        if (isRaw(node) && !found.has(pos)) {
          const now = follow(trs, pos, node);
          if (now.gone) found.set(pos, { node, pos, block: now.block });
        }
        return !node.isTextblock;
      });
    });
  });
  return [...found.values()];
}

/** Where the other halves of the boxes that lost a line stand, from the last one up. */
function partnersLeft(
  trs: readonly Transaction[],
  old: EditorState,
  state: EditorState,
  gone: readonly Gone[],
): number[] {
  const left = new Set<number>();
  for (const { node, pos } of gone) {
    const kind = markerOf(node)?.kind;
    if (kind !== "open" && kind !== "close") continue;
    const at = survivor(trs, old.doc, state.doc, pos);
    if (at !== null) left.add(at);
  }
  return [...left].sort((a, b) => b - a);
}

function dropPartners(view: EditorView): void {
  if (view.isDestroyed) return;
  const left = pairsKey.getState(view.state) ?? NONE;
  if (left.length === 0) return;
  const tr = view.state.tr.setMeta(pairsKey, NONE);
  for (const pos of left) {
    const node = tr.doc.nodeAt(pos);
    if (!node || !markerOf(node)) continue;
    if (tr.doc.resolve(pos).parent.childCount > 1) tr.delete(pos, pos + node.nodeSize);
    else {
      tr.delete(pos + 1, pos + node.nodeSize - 1);
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...ORDINARY });
    }
  }
  view.dispatch(tr);
}

function emptied(tr: Transaction, doc: PmNode, block: number | null): void {
  const node = block === null ? null : doc.nodeAt(block);
  if (block === null || !node || !isRaw(node) || node.content.size > 0) return;
  tr.setNodeMarkup(tr.mapping.map(block, 1), undefined, { ...node.attrs, ...ORDINARY });
}

/**
 * The marker that was paired with the one at `pos` and now stands without it.
 * Null where the container's markers did not all pair up before, as the one
 * found may be another box's, and where they all do now.
 */
function survivor(
  trs: readonly Transaction[],
  old: PmNode,
  doc: PmNode,
  pos: number,
): number | null {
  const $pos = old.resolve(pos);
  const { of, balanced } = pairsIn($pos.parent);
  const at = of[$pos.index()].partner;
  if (!balanced || at === undefined) return null;
  const now = follow(trs, $pos.posAtIndex(at), $pos.parent.child(at));
  if (now.gone) return null;
  const $now = doc.resolve(now.text);
  if (!markerOf($now.parent) || pairsIn($now.node(-1)).balanced) return null;
  return $now.before();
}

/**
 * Gives what was pasted free names, where a name is used outside it or twice in
 * it. A name that is free stays, even with an answer: a field that is cut and
 * pasted takes its answer along. Only a new name keeps away from the `answered`.
 */
function renamePasted(
  tr: Transaction,
  ranges: readonly [number, number][],
  answered: readonly string[],
): void {
  const all = namesIn(tr.doc);
  const pasted = (n: Named) => ranges.some(([from, to]) => n.at.from >= from && n.at.to <= to);
  const inside = all.filter(pasted);
  if (inside.length === 0) return;
  const outside = all.filter((n) => !pasted(n));
  const isId = (n: Named) => n.kind === "id";
  const names = (list: readonly Named[]) => new Set(list.map((n) => n.name));
  // Each name a new one must not be: also the ones that stay in what was pasted.
  const ids = names(all.filter(isId));
  const fields = names(all.filter((n) => !isId(n)));
  for (const name of answered) fields.add(name);
  const group = renamedGroups(inside, outside, fields);
  const nameOf = (n: Named) => (n.kind === "choice" ? (group.get(n.name) ?? n.name) : n.name);
  const usedIds = names(outside.filter(isId));
  const usedFields = names(outside.filter((n) => !isId(n)));
  for (const n of inside) if (n.kind === "choice") usedFields.add(nameOf(n));
  const edits: { at: Named["at"]; text: string }[] = [];
  for (const n of inside) {
    let name = nameOf(n);
    if (n.kind !== "choice") {
      const used = isId(n) ? usedIds : usedFields;
      if (used.has(name)) name = freeName(name, isId(n) ? ids : fields);
      used.add(name);
      (isId(n) ? ids : fields).add(name);
    }
    if (name === n.name) continue;
    edits.push({ at: n.at, text: isId(n) ? `#${name}` : `name=${formatAttrValue(name)}` });
  }
  // Back to front, so each place is still good when its turn comes.
  for (const { at, text } of edits.sort((a, b) => b.at.from - a.at.from)) {
    tr.insertText(text, at.from, at.to);
  }
}

/** The new name of each pasted choice group that would clash: with a field, or option for option. */
function renamedGroups(
  inside: readonly Named[],
  outside: readonly Named[],
  used: Set<string>,
): Map<string, string> {
  const option = (n: Named) => JSON.stringify([n.name, n.value]);
  const taken = new Set(outside.filter((n) => n.kind === "choice").map(option));
  const fields = new Set(outside.filter((n) => n.kind === "field").map((n) => n.name));
  const out = new Map<string, string>();
  for (const n of inside) {
    if (n.kind !== "choice" || out.has(n.name)) continue;
    if (!taken.has(option(n)) && !fields.has(n.name)) continue;
    const name = freeName(n.name, used);
    used.add(name);
    out.set(n.name, name);
  }
  return out;
}
