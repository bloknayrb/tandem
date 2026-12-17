// Outside-in comparison of two .docx files (original vs saved), for the
// SuperDoc evaluation (README.md, "Gate criteria": Gates 2 and 3). Engine-free: it reads only the
// two files' bytes. Byte-exact throughout; nothing is normalised.
import { posix } from "node:path";
import { readZip } from "./zip.mjs";

// ---------------------------------------------------------------- XML scan
/** Child nodes of the element whose content spans [from,to). Text between
 *  elements is kept as {tag:"#text"} so whitespace changes are visible. */
export function children(xml, from, to) {
  const out = [];
  let i = from,
    depth = 0,
    elStart = -1,
    tag = null,
    textStart = from;
  const flushText = (end) => {
    if (depth === 0 && end > textStart)
      out.push({ tag: "#text", start: textStart, end, raw: xml.slice(textStart, end) });
  };
  while (i < to) {
    if (xml[i] !== "<") {
      i++;
      continue;
    }
    let close;
    if (xml.startsWith("<!--", i)) close = xml.indexOf("-->", i) + 3;
    else if (xml.startsWith("<?", i)) close = xml.indexOf("?>", i) + 2;
    else if (xml.startsWith("<![CDATA[", i)) close = xml.indexOf("]]>", i) + 3;
    if (close !== undefined) {
      if (close < 3) throw new Error(`unterminated markup at ${i}`);
      if (depth === 0) {
        flushText(i);
        out.push({ tag: "#other", start: i, end: close, raw: xml.slice(i, close) });
        textStart = close;
      }
      i = close;
      continue;
    }
    const gt = tagEnd(xml, i);
    if (xml[i + 1] === "/") {
      depth--;
      if (depth === 0) {
        out.push(mk(xml, tag, elStart, gt + 1));
        textStart = gt + 1;
      }
      if (depth < 0) throw new Error(`unbalanced end tag at ${i}`);
    } else {
      const name = /^<([^\s/>]+)/.exec(xml.slice(i, Math.min(gt + 1, i + 200)))[1];
      const selfClose = xml[gt - 1] === "/";
      if (depth === 0) {
        flushText(i);
        elStart = i;
        tag = name;
      }
      if (selfClose) {
        if (depth === 0) {
          out.push(mk(xml, name, i, gt + 1));
          textStart = gt + 1;
        }
      } else depth++;
    }
    i = gt + 1;
  }
  if (depth !== 0) throw new Error("unbalanced element content");
  flushText(to);
  return out;
}
function tagEnd(xml, i) {
  let q = null;
  for (let j = i + 1; j < xml.length; j++) {
    const c = xml[j];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === ">") return j;
  }
  throw new Error(`unterminated tag at ${i}`);
}
function mk(xml, tag, start, end) {
  const node = { tag, start, end, raw: xml.slice(start, end) };
  const openEnd = tagEnd(xml, start);
  node.openTag = xml.slice(start, openEnd + 1);
  node.selfClosing = xml[openEnd - 1] === "/";
  if (!node.selfClosing) {
    node.innerStart = openEnd + 1;
    node.innerEnd = xml.lastIndexOf("</", end - 1);
  }
  return node;
}
export const elemChildren = (xml, node) =>
  node.selfClosing ? [] : children(xml, node.innerStart, node.innerEnd);
/** The document's root element. */
export function root(xml) {
  const top = children(xml, 0, xml.length).filter((n) => !n.tag.startsWith("#"));
  if (top.length !== 1) throw new Error("expected one root element");
  return top[0];
}

// ---------------------------------------------------------------- LCS align
/** Byte-exact LCS over raw strings. Returns ops in order:
 *  {op:"same",a,b} | {op:"del",a} | {op:"ins",b}. */
export function align(A, B) {
  // Trim the common prefix and suffix first: near-identical files then align
  // in linear time, and long documents with one edit stay within the DP limit.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre].raw === B[pre].raw) pre++;
  let suf = 0;
  while (
    suf < A.length - pre &&
    suf < B.length - pre &&
    A[A.length - 1 - suf].raw === B[B.length - 1 - suf].raw
  )
    suf++;
  const mid = alignDp(A.slice(pre, A.length - suf), B.slice(pre, B.length - suf)).map((o) => ({
    op: o.op,
    ...(o.a !== undefined ? { a: o.a + pre } : {}),
    ...(o.b !== undefined ? { b: o.b + pre } : {}),
  }));
  const head = Array.from({ length: pre }, (_, i) => ({ op: "same", a: i, b: i }));
  const tail = Array.from({ length: suf }, (_, i) => ({
    op: "same",
    a: A.length - suf + i,
    b: B.length - suf + i,
  }));
  return [...head, ...mid, ...tail];
}

const DP_LIMIT = 25_000_000;
/** Patience anchors: nodes whose raw text occurs exactly once on each side,
 *  kept in increasing order on both sides (longest increasing subsequence). */
function anchors(A, B) {
  const count = (L) => {
    const c = new Map();
    L.forEach((x, i) => {
      const e = c.get(x.raw);
      c.set(x.raw, e ? { n: e.n + 1, i } : { n: 1, i });
    });
    return c;
  };
  const ca = count(A),
    cb = count(B);
  const pairs = [];
  for (const [raw, ea] of ca) {
    const eb = cb.get(raw);
    if (ea.n === 1 && eb?.n === 1) pairs.push([ea.i, eb.i]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  // LIS on the B index.
  const tails = [],
    prev = new Array(pairs.length);
  pairs.forEach((pr, k) => {
    let lo = 0,
      hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < pr[1]) lo = mid + 1;
      else hi = mid;
    }
    prev[k] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = k;
  });
  const out = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
}

function alignDp(A, B) {
  const n = A.length,
    m = B.length;
  if (n * m > DP_LIMIT) {
    // Too large for a full table: split at unique common nodes and align the
    // gaps between them, so far-apart edits in a long document still align.
    const anc = anchors(A, B);
    // No common node at all: report the whole region as replaced. diffList
    // then pairs the nodes by paraId or position and reports each change.
    if (anc.length === 0)
      return [...A.map((_, a) => ({ op: "del", a })), ...B.map((_, b) => ({ op: "ins", b }))];
    const ops = [];
    let pa = 0,
      pb = 0;
    for (const [i, j] of [...anc, [n, m]]) {
      for (const o of align(A.slice(pa, i), B.slice(pb, j)))
        ops.push({
          op: o.op,
          ...(o.a !== undefined ? { a: o.a + pa } : {}),
          ...(o.b !== undefined ? { b: o.b + pb } : {}),
        });
      if (i < n) ops.push({ op: "same", a: i, b: j });
      pa = i + 1;
      pb = j + 1;
    }
    return ops;
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] =
        A[i].raw === B[j].raw ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (A[i].raw === B[j].raw) ops.push({ op: "same", a: i++, b: j++ });
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ op: "del", a: i++ });
    else ops.push({ op: "ins", b: j++ });
  }
  while (i < n) ops.push({ op: "del", a: i++ });
  while (j < m) ops.push({ op: "ins", b: j++ });
  return ops;
}

// ---------------------------------------------------------------- body diff
/** A start tag's attributes in order, read quote-aware from the tag name on,
 *  so text inside one attribute's value is never taken for another. */
function attrList(tag) {
  const out = [];
  const re = /\s+([^\s=/>"']+)\s*=\s*("([^"]*)"|'([^']*)')/y;
  re.lastIndex = /^<[^\s/>]*/.exec(tag ?? "")?.[0].length ?? 0;
  for (let m = re.exec(tag); m; m = re.exec(tag))
    out.push({ name: m[1], value: m[3] ?? m[4], text: m[0], start: m.index, end: re.lastIndex });
  return out;
}
const attr = (openTag, name) => attrList(openTag).find((a) => a.name === name)?.value ?? null;
/** Rewrite each attribute through fn(attribute) → replacement text. */
const mapAttrs = (tag, fn) => {
  let out = "",
    at = 0;
  for (const a of attrList(tag)) {
    out += tag.slice(at, a.start) + fn(a);
    at = a.end;
  }
  return out + tag.slice(at);
};
const CONTAINERS = new Set([
  "w:tbl",
  "w:tr",
  "w:tc",
  "w:sdt",
  "w:sdtContent",
  "w:customXml",
  "w:smartTag",
]);

/** Shared prefix plus suffix length, as a fraction of the longer string. */
function similarity(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  return (p + q) / Math.max(a.length, b.length, 1);
}

/** Diff two lists of sibling nodes. Unmatched del/ins runs between anchors are
 *  paired positionally when tags agree ("mod"); containers are descended so a
 *  change inside one table cell does not hide damage in another. */
function diffList(xa, A, xb, B, path, out) {
  const ops = align(A, B);
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === "same") {
      k++;
      continue;
    }
    const dels = [],
      inss = [];
    while (k < ops.length && ops[k].op !== "same")
      (ops[k].op === "del" ? dels : inss).push(ops[k++]);
    // Pair by w14:paraId first (an inserted paragraph next to an edited one
    // must not be compared with the wrong neighbour), then by position.
    const pairsOut = [];
    const usedIns = new Set();
    const restDels = [];
    const insById = new Map();
    for (const x of inss) {
      const id = attr(B[x.b].openTag, "w14:paraId");
      if (id && !insById.has(`${B[x.b].tag} ${id}`)) insById.set(`${B[x.b].tag} ${id}`, x);
    }
    for (const d of dels) {
      const a = A[d.a];
      const id = attr(a.openTag, "w14:paraId");
      const hit = id ? insById.get(`${a.tag} ${id}`) : undefined;
      if (hit && !usedIns.has(hit)) {
        usedIns.add(hit);
        pairsOut.push([d, hit]);
      } else restDels.push(d);
    }
    const restIns = inss.filter((x) => !usedIns.has(x));
    // Above this many comparisons the similarity scan is too slow; pair by
    // position instead (the report says so through its mods).
    const SIMILARITY_BUDGET = 1e6;
    if (restDels.length === restIns.length || restDels.length * restIns.length > SIMILARITY_BUDGET)
      for (let p = 0; p < Math.max(restDels.length, restIns.length); p++)
        pairsOut.push([restDels[p] ?? null, restIns[p] ?? null]);
    else {
      // Unequal counts with no ids to go by (non-Word producers): take the most
      // similar same-tag pairs first, keeping document order (no crossing
      // pairs), so an early del can't take the ins a later del matches better.
      const cands = [];
      for (let p = 0; p < restDels.length; p++)
        for (let q = 0; q < restIns.length; q++)
          if (B[restIns[q].b].tag === A[restDels[p].a].tag) {
            const sc = similarity(A[restDels[p].a].raw, B[restIns[q].b].raw);
            if (sc > 0) cands.push([sc, p, q]);
          }
      cands.sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]);
      const insOf = new Map(); // del index -> ins index
      const usedQ = new Set();
      const chosen = []; // accepted [p, q], sorted by p (and so by q)
      for (const [, p, q] of cands) {
        if (insOf.has(p) || usedQ.has(q)) continue;
        let lo = 0,
          hi = chosen.length; // first accepted pair after p
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (chosen[mid][0] < p) lo = mid + 1;
          else hi = mid;
        }
        const k = lo;
        if ((k > 0 && chosen[k - 1][1] > q) || (k < chosen.length && chosen[k][1] < q)) continue;
        chosen.splice(k, 0, [p, q]);
        insOf.set(p, q);
        usedQ.add(q);
      }
      let from = 0;
      for (let p = 0; p < restDels.length; p++) {
        const q = insOf.get(p);
        if (q === undefined) {
          pairsOut.push([restDels[p], null]);
          continue;
        }
        for (; from < q; from++) pairsOut.push([null, restIns[from]]);
        pairsOut.push([restDels[p], restIns[q]]);
        from = q + 1;
      }
      for (; from < restIns.length; from++) pairsOut.push([null, restIns[from]]);
    }
    for (const [d, i] of pairsOut) {
      const a = d ? A[d.a] : null;
      const b = i ? B[i.b] : null;
      const label = (n, idx) => `${path}/${n.tag}[${idx}]`;
      if (a && b && a.raw === b.raw) continue; // identical nodes the fallback re-paired
      if (a && b && a.tag === b.tag) {
        const at = `${path}/${a.tag}[a${d.a},b${i.b}]`;
        const before = out.length;
        // A container is always descended, so a changed row or table tag can't
        // hide damage in a sibling cell; its own tags are reported separately.
        if (CONTAINERS.has(a.tag) && !a.selfClosing && !b.selfClosing) {
          diffList(xa, elemChildren(xa, a), xb, elemChildren(xb, b), at, out);
          if (
            out.length === before ||
            a.openTag !== b.openTag ||
            xa.slice(a.innerEnd, a.end) !== xb.slice(b.innerEnd, b.end)
          )
            out.push({ kind: "mod", path: at, tag: a.tag, a: a.raw, b: b.raw });
        } else out.push({ kind: "mod", path: at, tag: a.tag, a: a.raw, b: b.raw });
      } else {
        if (a) out.push({ kind: "del", path: label(a, d.a), tag: a.tag, a: a.raw });
        if (b) out.push({ kind: "ins", path: label(b, i.b), tag: b.tag, b: b.raw });
      }
    }
  }
}

export function diffDocumentXml(xa, xb) {
  const ra = root(xa),
    rb = root(xb);
  const ba = elemChildren(xa, ra).find((n) => n.tag === "w:body");
  const bb = elemChildren(xb, rb).find((n) => n.tag === "w:body");
  if (!ba || !bb) throw new Error("w:body not found");
  const outsideSame =
    xa.slice(0, ba.innerStart) === xb.slice(0, bb.innerStart) &&
    xa.slice(ba.innerEnd) === xb.slice(bb.innerEnd);
  const changes = [];
  diffList(xa, elemChildren(xa, ba), xb, elemChildren(xb, bb), "body", changes);
  const lastA = elemChildren(xa, ba)
    .filter((n) => n.tag === "w:sectPr")
    .at(-1);
  const lastB = elemChildren(xb, bb)
    .filter((n) => n.tag === "w:sectPr")
    .at(-1);
  return {
    outsideBodySame: outsideSame,
    finalSectPrSame: (lastA?.raw ?? null) === (lastB?.raw ?? null),
    changes,
  };
}

// ---------------------------------------------------------------- paragraph detail
const MARKERS = new Set([
  "w:bookmarkStart",
  "w:bookmarkEnd",
  "w:commentRangeStart",
  "w:commentRangeEnd",
  "w:permStart",
  "w:permEnd",
  "w:moveFromRangeStart",
  "w:moveFromRangeEnd",
  "w:moveToRangeStart",
  "w:moveToRangeEnd",
]);

// Inline content that is not text still occupies a position, so a marker
// moved across a drawing, a note reference or a page break is seen.
const INLINE_OBJECTS =
  "w:drawing|w:pict|w:object|w:sym|w:footnoteReference|w:endnoteReference|w:br|w:tab|w:cr|w:ptab|w:noBreakHyphen|w:softHyphen|w:separator|w:continuationSeparator|w:annotationRef|w:footnoteRef|w:endnoteRef";
const PARA_SCAN = new RegExp(
  `<(?:w:t|w:delText|m:t)(?:\\s[^>]*)?>([^<]*)</(?:w:t|w:delText|m:t)>|<(${INLINE_OBJECTS})\\b[^>]*>|<(${[...MARKERS, "w:fldChar", "w:commentReference"].join("|")})\\b[^>]*>|<(?:w:instrText|w:delInstrText)(?:\\s[^>]*)?>[^<]*</(?:w:instrText|w:delInstrText)>`,
  "g",
);
/** One pass over a paragraph: its text (a tab as \t, a break as \n, other
 *  inline objects as U+FFFC) and its markers, each at its text offset. */
// Property elements hold no paragraph content (w:pPr's tab stops are not
// tabs), and a drawing's or picture's inner text box is not this paragraph's
// text: it counts as one object.
const SKIP_IN_SCAN = new Set(["w:pPr", "w:rPr", "w:pPrChange", "w:rPrChange"]);
const ATOMIC_IN_SCAN = new Set(["w:drawing", "w:pict", "w:object"]);
function flattenPara(xml, nodes) {
  let out = "";
  for (const n of nodes) {
    if (SKIP_IN_SCAN.has(n.tag)) continue;
    if (ATOMIC_IN_SCAN.has(n.tag)) out += `<${n.tag}/>`;
    else if (
      n.selfClosing ||
      n.tag.startsWith("#") ||
      n.tag === "w:t" ||
      n.tag === "w:delText" ||
      n.tag === "m:t" ||
      n.tag === "w:instrText" ||
      n.tag === "w:delInstrText" ||
      n.tag === "w:fldChar"
    )
      out += n.raw;
    else out += flattenPara(xml, elemChildren(xml, n));
  }
  return out;
}
function scanPara(raw) {
  const flat = flattenPara(raw, elemChildren(raw, root(raw)));
  let text = "";
  const markers = [];
  for (const m of flat.matchAll(PARA_SCAN)) {
    if (m[1] !== undefined) text += m[1];
    else if (m[2])
      text += m[2] === "w:tab" ? "\t" : m[2] === "w:br" || m[2] === "w:cr" ? "\n" : "\uFFFC";
    else markers.push({ raw: m[0], off: text.length });
  }
  return { text, markers };
}
const textOf = (raw) => scanPara(raw).text;
const markersOf = (raw) => scanPara(raw).markers;
/** Same markers in the same order, and each at the same place in the text:
 *  unmoved if before the edited span, shifted by the edit's length change if
 *  after it. A marker inside the edited span cannot be judged and fails. */
function markersKept(ma, mb, tA, tB) {
  if (ma.length !== mb.length) return false;
  let pre = 0;
  while (pre < tA.length && pre < tB.length && tA[pre] === tB[pre]) pre++;
  let suf = 0;
  while (
    suf < tA.length - pre &&
    suf < tB.length - pre &&
    tA[tA.length - 1 - suf] === tB[tB.length - 1 - suf]
  )
    suf++;
  const endA = tA.length - suf,
    delta = tB.length - tA.length;
  // A marker is kept if it sits before the edit (same text before it, same
  // offset) or after it (same text after it). The greedy prefix and suffix
  // can overlap the edit when inserted text repeats its neighbours, so a
  // marker between them is judged by the text on either side instead.
  return ma.every(
    (x, k) =>
      x.raw === mb[k].raw &&
      ((x.off <= pre && mb[k].off === x.off) ||
        (x.off >= endA && mb[k].off === x.off + delta) ||
        (mb[k].off === x.off && tB.slice(0, x.off) === tA.slice(0, x.off)) ||
        (mb[k].off === x.off + delta && tB.slice(mb[k].off) === tA.slice(x.off))),
  );
}

/** Runs at any depth (inside w:ins, w:hyperlink, w:smartTag, w:sdt …),
 *  never inside property elements such as w:pPr or w:rPrChange. */
const NOT_CONTENT = new Set(["w:pPr", "w:rPr", "w:rPrChange", "w:pPrChange", "#text", "#other"]);
function runsIn(xml, nodes) {
  const out = [];
  for (const n of nodes) {
    if (n.tag === "w:r") out.push(n);
    else if (!NOT_CONTENT.has(n.tag) && !n.selfClosing)
      out.push(...runsIn(xml, elemChildren(xml, n)));
  }
  return out;
}

const INLINE_CONTAINERS = new Set([
  "w:hyperlink",
  "w:sdt",
  "w:sdtContent",
  "w:smartTag",
  "w:customXml",
  "w:ins",
  "w:del",
  "w:moveFrom",
  "w:moveTo",
  "w:fldSimple",
  "w:dir",
  "w:bdo",
]);
/** A paragraph's children with inline containers opened up: the container's
 *  open and close tags become leaves of their own, around its children. */
function leaves(xml, nodes) {
  const out = [];
  for (const n of nodes) {
    if (INLINE_CONTAINERS.has(n.tag) && !n.selfClosing) {
      out.push({ tag: "#open", raw: n.openTag });
      out.push(...leaves(xml, elemChildren(xml, n)));
      out.push({ tag: "#close", raw: xml.slice(n.innerEnd, n.end) });
    } else out.push(n);
  }
  return out;
}

/** Within one modified paragraph: is everything outside one contiguous edited
 *  block byte-identical, and do new runs reuse existing run properties? */
export function paragraphDetail(aRaw, bRaw) {
  const pa = root(aRaw),
    pb = root(bRaw);
  const A = elemChildren(aRaw, pa),
    B = elemChildren(bRaw, pb);
  const ops = align(A, B);
  // Contiguity is judged over runs, inside inline containers too: a hyperlink
  // or content control holding the edit must not hide damage to a sibling run.
  const leafOps = align(leaves(aRaw, A), leaves(bRaw, B));
  const changedIdx = leafOps.map((o, i) => (o.op === "same" ? -1 : i)).filter((i) => i >= 0);
  const contiguous =
    changedIdx.length === 0 || changedIdx.at(-1) - changedIdx[0] + 1 === changedIdx.length;
  const pPr = (nodes) => nodes.find((n) => n.tag === "w:pPr")?.raw ?? null;
  // The first w:rPr child of a run (a nested w:rPrChange holds its own w:rPr).
  const runRPr = (xml, run) => elemChildren(xml, run).find((c) => c.tag === "w:rPr")?.raw ?? "";
  const origRPr = new Set(runsIn(aRaw, A).map((n) => runRPr(aRaw, n)));
  const newRunsForeignRPr = runsIn(
    bRaw,
    ops.filter((o) => o.op === "ins").map((o) => B[o.b]),
  )
    .map((r) => runRPr(bRaw, r))
    .filter((r) => !origRPr.has(r));
  const tA = textOf(aRaw),
    tB = textOf(bRaw);
  return {
    openTagSame: pa.openTag === pb.openTag,
    paraIdSame: attr(pa.openTag, "w14:paraId") === attr(pb.openTag, "w14:paraId"),
    pPrSame: pPr(A) === pPr(B),
    changedBlockContiguous: contiguous,
    markersSame: markersKept(markersOf(aRaw), markersOf(bRaw), tA, tB),
    newRunsForeignRPr,
    textBefore: tA,
    textAfter: tB,
  };
}

// ---------------------------------------------------------------- parts
// Each part's allowed additions, as element -> the only parent it may be
// added under.
const ADDITIONS_ALLOWED = {
  "word/settings.xml": new Map([["w:rsid", "w:rsids"]]),
  "word/numbering.xml": new Map([
    ["w:num", "w:numbering"],
    ["w:abstractNum", "w:numbering"],
  ]),
  "[Content_Types].xml": new Map([["Override", "Types"]]), // for new comment parts only
  // Relationships for new comment parts go in the document's rels only
  // (README.md, Gate 3), never in the package's or another part's.
  "word/_rels/document.xml.rels": new Map([["Relationship", "Relationships"]]),
  "word/styles.xml": new Map([["w:style", "w:styles"]]),
};
// The key that must stay unique for each element an edit may add.
const ADDITION_KEYS = [
  ["Relationship", "Id"],
  ["Override", "PartName"],
  ["Default", "Extension"],
  ["w:style", "w:styleId"],
  ["w:num", "w:numId"],
  ["w:abstractNum", "w:abstractNumId"],
  ["w:rsid", "w:val"],
];
/** Keys that occur more than once, as "tag key=value". */
function duplicateKeys(x) {
  const out = new Set();
  for (const [tag, key] of ADDITION_KEYS) {
    const seen = new Set();
    for (const m of x.matchAll(new RegExp(`<${tag}\\b[^>]*\\s${key}=(["'])(.*?)\\1`, "g"))) {
      // OPC compares part names and extensions case-insensitively.
      const v = tag === "Override" || tag === "Default" ? m[2].toLowerCase() : m[2];
      const k = `${tag} ${key}=${v}`;
      if (seen.has(k)) out.add(k);
      seen.add(k);
    }
  }
  // A style's display name must stay unique too: a copy of "Normal" would
  // shadow the original in Word's style list.
  const names = new Set();
  for (const m of x.matchAll(/<w:style\b[\s\S]*?<\/w:style>/g)) {
    const v = /<w:name\b[^>]*\sw:val=(["'])(.*?)\1/.exec(m[0])?.[2];
    if (v === undefined) continue;
    const k = `w:style w:name=${v.toLowerCase()}`;
    if (names.has(k)) out.add(k);
    names.add(k);
  }
  return out;
}

/** a→b differs only by added child elements whose tags are allowed under
 *  this parent. */
// Schema order of the children an allowed addition may sit among (CT_Numbering,
// CT_Styles, CT_DocRsids): an addition must not land before an earlier kind.
const CHILD_ORDER = {
  "w:numbering": ["w:numPicBullet", "w:abstractNum", "w:num", "w:numIdMacAtCleanup"],
  "w:styles": ["w:docDefaults", "w:latentStyles", "w:style"],
  "w:rsids": ["w:rsidRoot", "w:rsid"],
};
export function additionsOnly(xa, na, xb, nb, allowed) {
  if (na.raw === nb.raw) return true;
  // A parent that was empty (<w:rsids/>) may gain its first children: the open
  // tag less its "/", and a plain closing tag.
  const opened = na.selfClosing && !nb.selfClosing;
  if (opened) {
    if (na.openTag.replace(/\s*\/>$/, ">") !== nb.openTag) return false;
    if (xb.slice(nb.innerEnd, nb.end) !== `</${nb.tag}>`) return false;
  } else {
    if (na.openTag !== nb.openTag) return false;
    // The element's own closing tag must be byte-identical too.
    if (xa.slice(na.innerEnd ?? na.end, na.end) !== xb.slice(nb.innerEnd ?? nb.end, nb.end))
      return false;
  }
  const A = opened ? [] : elemChildren(xa, na),
    B = elemChildren(xb, nb);
  // Checked only where the original was in order (a non-Word producer's
  // out-of-order part is not the edit's fault).
  const order = CHILD_ORDER[nb.tag];
  const inOrder = (list) => {
    let rank = 0;
    for (const ch of list) {
      const r = order.indexOf(ch.tag);
      if (r < 0) continue;
      if (r < rank) return false;
      rank = r;
    }
    return true;
  };
  if (order && inOrder(A) && !inOrder(B)) return false;
  const ops = align(A, B);
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === "same") {
      k++;
      continue;
    }
    // One run of dels and inss between matches: every del must pair with an
    // ins of the same tag that differs from it only by allowed additions;
    // every unpaired ins must itself be allowed.
    const dels = [],
      inss = [];
    while (k < ops.length && ops[k].op !== "same")
      (ops[k].op === "del" ? dels : inss).push(ops[k++]);
    // Pairs keep document order: a del pairs with a later ins than the one
    // before it, so two siblings can't swap places.
    const used = new Set();
    let from = 0;
    for (const d of dels) {
      const a = A[d.a];
      if (a.tag.startsWith("#")) return false;
      const j = inss.findIndex(
        (i, n) => n >= from && B[i.b].tag === a.tag && additionsOnly(xa, a, xb, B[i.b], allowed),
      );
      if (j < 0) return false;
      used.add(inss[j]);
      from = j + 1;
    }
    // Whitespace is allowed only beside an allowed element added in the same
    // run, never as a change of its own (re-indentation).
    const added = inss.filter((i) => !used.has(i));
    const addsElement = added.some((i) => allowed.get(B[i.b].tag) === nb.tag);
    for (const i of added)
      if (
        !(B[i.b].tag === "#text"
          ? addsElement && /^\s*$/.test(B[i.b].raw)
          : allowed.get(B[i.b].tag) === nb.tag &&
            // An added style may not become a default (it would restyle
            // untouched text).
            !(B[i.b].tag === "w:style" && /\sw:default=/.test(B[i.b].openTag)))
      )
        return false;
  }
  return true;
}

const IDS = /\bw14:(paraId|textId)=(["'])([0-9A-Fa-f]{8})\2/g;
/** Count of each paraId/textId value across the package. */
function idCounts(entries) {
  const seen = new Map();
  for (const { name, data } of entries)
    if (/\.xml$/i.test(name))
      for (const m of data.toString("utf8").matchAll(IDS)) {
        if (m[1] === "textId" && m[3] === "77777777") continue; // Word's placeholder value
        const k = `${m[1]}:${m[3].toUpperCase()}`;
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
  return seen;
}

const TIMESTAMP_PARTS = new Set(["docProps/core.xml", "docProps/app.xml"]);

function dupNames(entries, side) {
  const seen = new Set();
  const dups = new Set();
  for (const { name } of entries) (seen.has(name) ? dups : seen).add(name);
  return [...dups].map((n) => `${side}:${n}`);
}

// Bryan 2026-12-17: Gate 2 may allow added paragraph ids (w14:paraId/textId and
// the xmlns:w14 declaration), as Word itself adds them, on condition that the
// saved file passes the Word-open and schema-validator checks. A part whose w14
// declaration is not listed in mc:Ignorable is reported for those checks.
const W14_URI = "http://schemas.microsoft.com/office/word/2010/wordml";
const MC_URI = "http://schemas.openxmlformats.org/markup-compatibility/2006";
// The attributes "ids" mode may add: paragraph ids, and on the root the w14
// declaration, the mc declaration and a w14 entry in mc:Ignorable.
const ID_MODE_NAMES = new Set([
  "w14:paraId",
  "w14:textId",
  "xmlns:w14",
  "xmlns:mc",
  "mc:Ignorable",
]);
// Quote-aware: an attribute value may hold a raw ">".
const OPEN_TAGS = /<[^/!?](?:[^>"']|"[^"]*"|'[^']*')*>/g;
/** a→b differs only by ids added to elements that had none, plus the root's
 *  w14 declaration (correct URI) and its listing in mc:Ignorable. Every
 *  original paraId and textId stays on its own element, unchanged. */
function onlyIdsAdded(xa, xb) {
  // Ids are stripped from start tags only: text that looks like an id
  // attribute is content and must still compare.
  const strip = (x) =>
    x.replace(OPEN_TAGS, (t) => mapAttrs(t, (a) => (ID_MODE_NAMES.has(a.name) ? "" : a.text)));
  if (strip(xa) !== strip(xb)) return false;
  const ta = xa.match(OPEN_TAGS) ?? [],
    tb = xb.match(OPEN_TAGS) ?? [];
  if (ta.length !== tb.length) return false;
  let added = 0;
  for (let k = 0; k < ta.length; k++) {
    for (const name of ["w14:paraId", "w14:textId"]) {
      const va = attr(ta[k], name),
        vb = attr(tb[k], name);
      if (va !== null && vb !== va) return false; // moved, changed or dropped
      // A new id: only on a paragraph or table row, 8 hex digits below 0x80000000 (MS-DOCX).
      if (va === null && vb !== null) {
        if (!/^<w:(p|tr)[\s>]/.test(tb[k]) || !/^[0-7][0-9A-Fa-f]{7}$/.test(vb)) return false;
        added++;
      }
    }
    // Byte for byte, the saved tag is the original plus new attributes only:
    // strip the id-mode attributes the original lacked, put back the original
    // mc:Ignorable (its new value is checked below), and compare. An existing
    // id that moved, was re-quoted or re-spaced fails here.
    const had = (name) => attr(ta[k], name) !== null;
    const ignA = attrList(ta[k]).find((a) => a.name === "mc:Ignorable")?.text;
    const back = mapAttrs(tb[k], ({ name, text }) => {
      if (!ID_MODE_NAMES.has(name)) return text;
      // Below the root only ids may be added; declarations only on the root.
      if (!had(name)) return k === 0 || name.startsWith("w14:") ? "" : text;
      return name === "mc:Ignorable" && k === 0 && ignA !== undefined ? ignA : text;
    });
    if (back !== ta[k]) return false;
  }
  const ra = ta[0] ?? "",
    rb = tb[0] ?? "";
  // An existing declaration must survive unchanged; an added one must carry
  // the standard URI (compared as a plain string).
  const declOk = (va, vb, uri) => (va !== null ? vb === va : vb === null || vb === uri);
  if (!declOk(attr(ra, "xmlns:w14"), attr(rb, "xmlns:w14"), W14_URI)) return false;
  if (!declOk(attr(ra, "xmlns:mc"), attr(rb, "xmlns:mc"), MC_URI)) return false;
  const ia = attr(ra, "mc:Ignorable"),
    ib = attr(rb, "mc:Ignorable");
  if (ia !== ib) {
    const before = (ia ?? "").split(/\s+/).filter(Boolean);
    const after = (ib ?? "").split(/\s+/).filter(Boolean);
    const added = after.filter((t) => !before.includes(t));
    if (added.join() !== "w14" || !before.every((t) => after.includes(t))) return false;
  }
  if (ib !== null && attr(rb, "xmlns:mc") === null) return false; // unbound mc prefix
  // A w14 attribute needs its prefix declared.
  // A declaration or mc:Ignorable change alone is not an id addition.
  if (added === 0) return false;
  return !/\sw14:/.test(xb) || attr(rb, "xmlns:w14") !== null;
}
function w14NotIgnorable(x) {
  const r = root(x).openTag;
  if (!/\sw14:/.test(x)) return false;
  return !(attr(r, "mc:Ignorable") ?? "").split(/\s+/).includes("w14");
}

/** Compare two .docx buffers. `exceptions` is "none" (Gate 2), "ids" (Gate 2
 *  with added paragraph ids allowed) or "edit" (Gate 3). */
// Relationship types an edit may add: the comment parts (eval-plan Gate 3).
// The exact relationship types Word writes for comment parts.
const COMMENT_REL_TYPES = new Set([
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
  "http://purl.oclc.org/ooxml/officeDocument/relationships/comments",
  "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
  "http://schemas.microsoft.com/office/2016/09/relationships/commentsIds",
  "http://schemas.microsoft.com/office/2018/08/relationships/commentsExtensible",
  "http://schemas.microsoft.com/office/2011/relationships/people",
]);
const COMMENT_CONTENT_TYPE =
  /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.(?:comments|commentsExtended|commentsIds|commentsExtensible|people)\+xml$/;
// An added comment entry must name a comment-family part (word/comments.xml).
const COMMENT_PART =
  /(^|\/)(?:comments|commentsExtended|commentsIds|commentsExtensible|people)\d*\.xml$/i;
/** Each added Relationship is an internal comment-part link, and each added
 *  Override a comment content type, naming a part this save added. */
function addedEntriesValid(partName, xa, xb, names) {
  const ENTRY = /<(?:Relationship|Override)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;
  const before = new Set(xa.match(ENTRY) ?? []);
  const attr = (tag, k) => new RegExp(`\\s${k}=(["'])([\\s\\S]*?)\\1`).exec(tag)?.[2];
  const dir = partName.replace(/(^|\/)_rels\/[^/]*$/, "$1");
  for (const tag of xb.match(ENTRY) ?? []) {
    if (before.has(tag)) continue;
    let full;
    if (tag.startsWith("<Override")) {
      if (!COMMENT_CONTENT_TYPE.test(attr(tag, "ContentType") ?? "")) return false;
      full = (attr(tag, "PartName") ?? "").replace(/^\//, "");
    } else {
      if (/TargetMode=["']External["']/.test(tag)) return false;
      if (!COMMENT_REL_TYPES.has(attr(tag, "Type") ?? "")) return false;
      const t = attr(tag, "Target");
      if (!t) return false;
      full = t.startsWith("/") ? t.slice(1) : posix.normalize(posix.join(dir, t));
    }
    if (!names.has(full.toLowerCase()) || !COMMENT_PART.test(full)) return false;
  }
  return true;
}

export function compareDocx(bufA, bufB, { exceptions = "none" } = {}) {
  if (!["none", "ids", "edit"].includes(exceptions))
    throw new Error(
      `exceptions must be "none", "ids" or "edit", not ${JSON.stringify(exceptions)}`,
    );
  const ea = readZip(bufA),
    eb = readZip(bufB);
  const ma = new Map(ea.map((e) => [e.name, e.data])),
    mb = new Map(eb.map((e) => [e.name, e.data]));
  const r = {
    exceptions, // gate2Pass refuses an "edit" result
    partsMissing: [],
    partsAdded: [],
    partsChanged: [],
    partsChangedAllowed: [],
    partsUnparsable: [], // malformed XML; also in partsChanged
    document: null,
    orderChanged:
      ea
        .map((e) => e.name)
        .filter((n) => mb.has(n))
        .join() !==
      eb
        .map((e) => e.name)
        .filter((n) => ma.has(n))
        .join(),
    duplicateEntryNames: [...dupNames(ea, "original"), ...dupNames(eb, "saved")],
    newDuplicateIds: [],
    idsAddedParts: [],
    w14NotIgnorableParts: [],
  };
  for (const n of ma.keys()) if (!mb.has(n)) r.partsMissing.push(n);
  for (const n of mb.keys()) if (!ma.has(n)) r.partsAdded.push(n);
  for (const [n, a] of ma) {
    const b = mb.get(n);
    if (!b || a.equals(b)) continue;
    // Malformed XML in either copy is reported, never thrown: the rest of
    // the package must still be judged.
    try {
      if (
        exceptions === "ids" &&
        /\.xml$/i.test(n) &&
        onlyIdsAdded(a.toString("utf8"), b.toString("utf8"))
      ) {
        r.idsAddedParts.push(n);
        if (w14NotIgnorable(b.toString("utf8"))) r.w14NotIgnorableParts.push(n);
        continue;
      }
      if (n === "word/document.xml") {
        r.document = diffDocumentXml(a.toString("utf8"), b.toString("utf8"));
        continue;
      }
      if (TIMESTAMP_PARTS.has(n)) {
        // Blank the value only: the element itself must be present on both sides.
        const strip = (buf) =>
          buf
            .toString("utf8")
            .replace(
              /(<dcterms:modified\b[^>]*>)[^<]*(<\/dcterms:modified>)|(<TotalTime>)[^<]*(<\/TotalTime>)/g,
              (_m, a1, a2, b1, b2) => (a1 ? a1 + a2 : b1 + b2),
            );
        if (strip(a) === strip(b)) {
          r.partsChangedAllowed.push(n);
          continue;
        }
      }
      const allowed =
        exceptions === "edit"
          ? Object.hasOwn(ADDITIONS_ALLOWED, n)
            ? ADDITIONS_ALLOWED[n]
            : null
          : null;
      if (allowed) {
        const xa = a.toString("utf8"),
          xb = b.toString("utf8");
        const ra = root(xa),
          rb = root(xb);
        // The prolog and anything after the root must be unchanged too.
        if (
          xa.slice(0, ra.start) === xb.slice(0, rb.start) &&
          xa.slice(ra.end) === xb.slice(rb.end) &&
          additionsOnly(xa, ra, xb, rb, allowed) &&
          // An addition must not reuse a key the part already has.
          [...duplicateKeys(xb)].every((k) => duplicateKeys(xa).has(k)) &&
          // An added relationship must point at a part the saved file has.
          addedEntriesValid(n, xa, xb, new Set(r.partsAdded.map((p) => p.toLowerCase())))
        ) {
          r.partsChangedAllowed.push(n);
          continue;
        }
      }
      r.partsChanged.push(n);
    } catch {
      r.partsUnparsable.push(n);
      if (!r.partsChanged.includes(n)) r.partsChanged.push(n);
    }
  }
  // A duplicate is new if the saved file has more copies of an id than the
  // original did (so a third copy of an already-duplicated id counts).
  const before = idCounts(ea);
  r.newDuplicateIds = [...idCounts(eb)]
    .filter(([k, c]) => c > 1 && c > (before.get(k) ?? 0))
    .map(([k]) => k)
    .sort();
  return r;
}

/** Gate 2 verdict on the bytes: nothing but timestamps (and, under "ids",
 *  paragraph ids) changed. Under "ids", a file with any id added (non-empty
 *  idsAddedParts) passes only if it also opens in Word without repair and
 *  passes the schema validator (README, Gate 2); gate2NeedsManualChecks says
 *  when. w14NotIgnorableParts lists the parts most likely to fail those. */
export const gate2NeedsManualChecks = (r) => (r.idsAddedParts ?? []).length > 0;
export function gate2Pass(r, { manualChecksPassed = false } = {}) {
  return (
    r.exceptions !== "edit" &&
    (!gate2NeedsManualChecks(r) || manualChecksPassed) &&
    r.duplicateEntryNames.length === 0 &&
    r.partsMissing.length === 0 &&
    r.partsAdded.length === 0 &&
    r.partsChanged.length === 0 &&
    r.document === null &&
    r.newDuplicateIds.length === 0
  );
}
