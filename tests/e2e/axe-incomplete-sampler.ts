import type { Page } from "@playwright/test";
import type { IncompleteNodeSample, Rgba } from "./axe-incomplete.js";

/**
 * The page-side half of #1721's per-node gate: for each color-contrast node axe
 * left `incomplete`, read what `assessIncompleteNode` (axe-incomplete.ts) needs
 * to measure it without axe. Not a `.spec.ts`, so Playwright does not collect
 * it; it is typechecked with the rest of `tests/e2e`.
 */

/** One axe node as the sampler receives it: axe's own target path and markup. */
export type AxeIncompleteNode = { target: unknown[]; html: string; messageKey: string | null };

/**
 * Gather, for each node axe left `incomplete`, what `assessIncompleteNode`
 * needs to measure it without axe — and every reason that measurement would
 * describe something other than the screen. Anything this cannot vouch for is
 * reported as `unresolvable`, which fails unless a keyed waiver names it.
 */
export async function sampleIncompleteNodes(
  page: Page,
  nodes: AxeIncompleteNode[],
  /**
   * The CSS selector of the open modal's scrim, when the surface declares one.
   * Without it no node is ever reported `behindModal`.
   */
  modalScrim?: string,
): Promise<IncompleteNodeSample[]> {
  if (nodes.length === 0) return [];
  type Box = { x: number; y: number; width: number; height: number };
  const probe = { nodes, modalScrim };
  const sampled = await page.evaluate(({ nodes, modalScrim }) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (css: string): Rgba => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0,0,0,0)";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    /** Tag, id and classes minus Svelte's hashed scope class (it moves on any style edit). */
    const tagOf = (n: Element) =>
      `<${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ""}${Array.from(n.classList)
        .filter((c) => !c.startsWith("svelte-"))
        .map((c) => `.${c}`)
        .join("")}>`;
    /** `tagOf` plus its own `data-testid` — what the reasons name elements by. */
    const describe = (n: Element) => {
      const id = n.getAttribute("data-testid");
      return id ? tagOf(n).replace(/>$/, `[data-testid="${id}"]>`) : tagOf(n);
    };
    /** The properties that make a box paint something other than its flat fill. */
    const alters = (cs: CSSStyleDeclaration) =>
      [
        cs.backgroundImage !== "none" && "background-image",
        cs.filter !== "none" && "filter",
        (cs.backdropFilter ?? "none") !== "none" && "backdrop-filter",
        cs.mixBlendMode !== "normal" && "mix-blend-mode",
      ].filter((p): p is string => !!p);
    /** A fill, or anything that alters what is beneath it. */
    const paints = (cs: CSSStyleDeclaration) =>
      paint(cs.backgroundColor)[3] > 0 || alters(cs).length > 0;
    /** A `::before`/`::after` that paints a fill. `elementsFromPoint` never returns pseudos. */
    const pseudoFill = (n: Element) =>
      (["::before", "::after"] as const).find((p) => {
        const cs = getComputedStyle(n, p);
        return cs.content !== "none" && cs.content !== "normal" && paints(cs);
      });
    /**
     * Replaced and SVG content paints pixels no `background-color` describes,
     * so an icon or image over or under the glyphs must count as painting.
     */
    const REPLACED = new Set(["img", "canvas", "video", "iframe", "object", "embed"]);
    const replaced = (n: Element) =>
      n instanceof SVGElement || REPLACED.has(n.tagName.toLowerCase());
    /** `opacity: 0` on the element or an ancestor: its subtree paints nothing. */
    const invisible = (n: Element) => {
      for (let a: Element | null = n; a; a = a.parentElement) {
        if (Number(getComputedStyle(a).opacity) === 0) return true;
      }
      return false;
    };
    /** A stack entry that puts pixels at the probed point. */
    const paintsHere = (s: Element) =>
      !invisible(s) && (replaced(s) || paints(getComputedStyle(s)) || !!pseudoFill(s));
    // `opaque(o, other)`: `o` paints an opaque, unfiltered fill that no
    // opacity between it and its nearest common ancestor with `other` fades
    // (a shared ancestor's opacity fades both together).
    const opaque = (o: Element, other: Element) => {
      const cs = getComputedStyle(o);
      if (
        paint(cs.backgroundColor)[3] < 1 ||
        cs.filter !== "none" ||
        cs.mixBlendMode !== "normal"
      ) {
        return false;
      }
      for (let n: Element | null = o; n && !n.contains(other); n = n.parentElement) {
        if (Number(getComputedStyle(n).opacity) < 1) return false;
      }
      return true;
    };

    // `elementsFromPoint` skips `pointer-events: none`, which is exactly what
    // toasts, scrims and decorative overlays tend to carry — so for the
    // duration of this synchronous probe EVERYTHING is hit-testable. Removed
    // before returning; nothing yields in between, so no hover recomputation
    // can land inside the probe.
    const darkScheme = /dark/.test(getComputedStyle(document.documentElement).colorScheme);
    // The modal layer, only when the surface declares a scrim AND exactly one
    // `aria-modal` dialog is on screen. Two stacked modals, or none, leave
    // every node outside the rule (fail closed).
    const openModals = modalScrim
      ? Array.from(document.querySelectorAll('[aria-modal="true"]')).filter(
          (d) =>
            d.getClientRects().length > 0 &&
            getComputedStyle(d).visibility !== "hidden" &&
            !invisible(d),
        )
      : [];
    const dialog = openModals.length === 1 ? openModals[0] : null;
    const scrim = dialog && modalScrim ? document.querySelector(modalScrim) : null;
    const lift = document.createElement("style");
    lift.textContent = "* { pointer-events: auto !important; }";
    document.head.appendChild(lift);
    try {
      return nodes.map(({ target, html, messageKey }) => {
        const unresolvable: string[] = [];
        const result = {
          target: String(target.at(-1) ?? ""),
          messageKey,
          text: "",
          fg: [0, 0, 0, 1] as Rgba,
          layers: [] as Array<{ bg: Rgba; opacity: number }>,
          fontSizePx: 0,
          fontWeight: 400,
          unresolvable,
          coveredBy: null as string | null,
          behindModal: null as string | null,
          descriptor: String(target.at(-1) ?? ""),
          rects: [] as Box[],
          /** Ancestor-or-self hops (0 = the node) that carry a mask image. */
          maskHops: [] as number[],
        };
        // axe's target is a PATH: more than one entry means an iframe or
        // shadow root, and `querySelector` on the last hop would find
        // something else.
        if (target.length !== 1 || typeof target[0] !== "string") {
          unresolvable.push(
            `axe target ${JSON.stringify(target)} is not a single document selector`,
          );
          return result;
        }
        const el = document.querySelector(target[0]);
        if (!(el instanceof HTMLElement)) {
          unresolvable.push("axe's target no longer resolves to an element");
          return result;
        }
        // The sample runs after the scan, so check it found the node axe meant.
        if (!html.toLowerCase().startsWith(`<${el.tagName.toLowerCase()}`)) {
          unresolvable.push(
            `axe's target now resolves to ${describe(el)}, not ${html.slice(0, 40)}`,
          );
          return result;
        }
        const cs = getComputedStyle(el);
        result.text = Array.from(el.childNodes)
          .filter((c) => c.nodeType === Node.TEXT_NODE)
          .map((c) => c.textContent ?? "")
          .join("")
          .trim();
        const owner = el.closest("[data-testid]")?.getAttribute("data-testid");
        result.descriptor = `${owner ? `[data-testid="${owner}"] ` : ""}${tagOf(el)} ${JSON.stringify(result.text)}`;
        if (!result.text) {
          // The colour and size read below are this element's, not the
          // descendant's that actually paints the glyphs.
          unresolvable.push("no text of its own (its text is in a descendant)");
          return result;
        }
        // Inherited, so the node's own computed value already carries any
        // ancestor's: a shadow or stroke repaints the glyph edge in another colour.
        if (cs.textShadow !== "none") unresolvable.push("text-shadow on the node");
        if (Number.parseFloat(cs.getPropertyValue("-webkit-text-stroke-width")) > 0) {
          unresolvable.push("-webkit-text-stroke on the node");
        }
        const fill = paint(cs.getPropertyValue("-webkit-text-fill-color") || "transparent");
        result.fg = fill[3] > 0 ? fill : paint(cs.color);
        result.fontSizePx = Number.parseFloat(cs.fontSize);
        result.fontWeight = Number(cs.fontWeight);

        const chain: HTMLElement[] = [];
        for (let n: HTMLElement | null = el; n; n = n.parentElement) chain.unshift(n);
        // The node's OWN text boxes — the same text `result.text`, `fg` and the
        // font size describe. `selectNodeContents(el)` would also return every
        // descendant element's border box, hit-testing ground no glyph sits on.
        const range = document.createRange();
        result.rects = Array.from(el.childNodes)
          .filter((c) => c.nodeType === Node.TEXT_NODE)
          .flatMap((c) => {
            range.selectNodeContents(c);
            return Array.from(range.getClientRects());
          })
          .filter((r) => r.width > 0 && r.height > 0)
          .map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));

        // Is an ancestor's background image under a flat, opaque fill that holds all
        // the text? Then it can't reach the glyphs: a solid key on a drawn frame.
        // Its filter, blend or mask still can, so those stay reasons.
        // Round corners count: every corner of the text has to be inside them.
        const holdsText = (n: Element) => {
          const box = n.getBoundingClientRect();
          const ncs = getComputedStyle(n);
          if (ncs.clipPath !== "none") return false;
          const radius = (value: string) => {
            const [x] = value.split(" ");
            return x.endsWith("%")
              ? (Number.parseFloat(x) / 100) * box.width
              : Number.parseFloat(x);
          };
          const corners = [
            [-1, -1, radius(ncs.borderTopLeftRadius)],
            [1, -1, radius(ncs.borderTopRightRadius)],
            [1, 1, radius(ncs.borderBottomRightRadius)],
            [-1, 1, radius(ncs.borderBottomLeftRadius)],
          ];
          const r = corners.map((c) => c[2]);
          // As CSS does, shrink them all until no two on a side overlap.
          const fit = Math.min(
            1,
            box.width / (r[0] + r[1] || 1),
            box.width / (r[2] + r[3] || 1),
            box.height / (r[1] + r[2] || 1),
            box.height / (r[3] + r[0] || 1),
          );
          const inside = (x: number, y: number) =>
            x >= box.left - 0.5 &&
            x <= box.right + 0.5 &&
            y >= box.top - 0.5 &&
            y <= box.bottom + 0.5 &&
            corners.every(([sideX, sideY, full]) => {
              const size = full * fit;
              const dx = sideX * (x - (sideX < 0 ? box.left : box.right)) + size;
              const dy = sideY * (y - (sideY < 0 ? box.top : box.bottom)) + size;
              return dx <= 0 || dy <= 0 || Math.hypot(dx, dy) <= size + 0.5;
            });
          return result.rects.every((t) =>
            [t.x, t.x + t.width].every((x) => [t.y, t.y + t.height].every((y) => inside(x, y))),
          );
        };
        const hiddenUnderFill = (n: Element) =>
          chain.some(
            (o) =>
              o !== n &&
              n.contains(o) &&
              getComputedStyle(o).backgroundImage === "none" &&
              opaque(o, n) &&
              holdsText(o),
          );
        result.layers = chain.map((n) => {
          const ncs = getComputedStyle(n);
          const label = n === el ? "the node" : describe(n);
          for (const p of alters(ncs)) {
            if (p === "background-image" && hiddenUnderFill(n)) continue;
            unresolvable.push(`${p} on ${label}`);
          }
          // A mask fades the whole subtree toward transparent wherever its
          // image does (scroll-fade edges), which no flat ratio describes.
          const mask = ncs.maskImage || ncs.getPropertyValue("-webkit-mask-image");
          if (mask && mask !== "none") {
            unresolvable.push(`mask-image on ${label}`);
            result.maskHops.push(chain.length - 1 - chain.indexOf(n));
          }
          const pseudo = pseudoFill(n);
          if (pseudo) unresolvable.push(`${pseudo} fill on ${label}`);
          return { bg: paint(ncs.backgroundColor), opacity: Number(ncs.opacity) };
        });
        // The arithmetic puts white under the root. Under a dark colour-scheme
        // with no opaque layer anywhere, the real canvas is not white.
        if (darkScheme && !result.layers.some((l) => l.bg[3] === 1)) {
          unresolvable.push(
            "no opaque layer, and the canvas is not white under a dark color-scheme",
          );
        }

        if (result.rects.length === 0) {
          unresolvable.push("the text has no box on screen");
          return result;
        }

        // Every line box, at its centre and just inside its corners.
        const notes = new Set<string>();
        // The notes the rule does not set aside. On a node behind the modal
        // only the scrim's "painted over by" and a partial cover by an opaque
        // dialog part are set aside, so only these are kept and its own
        // colours are measured. Decided per element
        // when the note is made, never by matching the note's text afterwards:
        // `describe` is not unique, so a bare <div> in the dialog and one
        // outside it read the same.
        const kept = new Set<string>();
        const note = (text: string, aboutModal = false) => {
          notes.add(text);
          if (!aboutModal) kept.add(text);
        };
        const inModalLayer = (s: Element) => s === scrim || !!dialog?.contains(s);
        // Every opaque cover found is in the modal layer (vacuously true when
        // there is none).
        let coversAllInModal = true;
        let hits = 0;
        let covered = 0;
        let underModal = 0;
        // Needs a scrim that matched: without one, no node is behind the modal.
        // Text inside the scrim (the palette's scrim is the dialog's parent) is
        // modal UI, not the page behind it.
        const outsideModal = !!scrim && !!dialog && !dialog.contains(el) && !scrim.contains(el);
        for (const r of result.rects) {
          const inset = Math.min(1, r.width / 4, r.height / 4);
          for (const [x, y] of [
            [r.x + r.width / 2, r.y + r.height / 2],
            [r.x + inset, r.y + inset],
            [r.x + r.width - inset, r.y + inset],
            [r.x + inset, r.y + r.height - inset],
            [r.x + r.width - inset, r.y + r.height - inset],
          ] as Array<[number, number]>) {
            const stack = document.elementsFromPoint(x, y);
            const at = stack.findIndex((s) => s === el || el.contains(s));
            // Absent here means clipped here (an ancestor's overflow), which
            // hides that part of the glyphs without recolouring the rest, so the
            // point carries no evidence either way.
            if (at === -1) continue;
            hits++;
            const above = stack.slice(0, at).filter(paintsHere);
            // Painting entries only: a transparent dialog wrapper over the
            // node puts no pixel on it, so it must not count as the layer.
            if (outsideModal && above.some(inModalLayer)) {
              underModal++;
            }
            const cover = above.find((s) => opaque(s, el));
            if (cover) {
              covered++;
              result.coveredBy ??= describe(cover);
              if (!inModalLayer(cover)) coversAllInModal = false;
              continue;
            }
            // Only the scrim is set aside here. A see-through part of the
            // dialog over visible page text is kept and fails closed: nothing
            // live relies on setting it aside (2026-11-30, the settings modal
            // and palette tallies were identical either way), and the text
            // read through it is not the page's own contrast.
            for (const s of above) note(`painted over by ${describe(s)}`, s === scrim);
            // Each ancestor fill the arithmetic counts must really be under
            // the glyphs HERE. A child positioned outside its dark parent, or a
            // rounded corner, leaves the parent's fill out of the stack.
            chain.forEach((n, i) => {
              if (result.layers[i].bg[3] > 0 && !stack.includes(n)) {
                note(`${describe(n)}'s fill is not under the text`);
              }
            });
            stack.slice(at + 1).forEach((s, i) => {
              if (s.contains(el)) return;
              if (!paintsHere(s)) return;
              const between = stack.slice(at, at + 1 + i);
              if (between.some((o) => (o === el || o.contains(el)) && opaque(o, s))) return;
              note(`${describe(s)} paints beneath it and shows through`);
            });
          }
        }
        if (hits === 0) note("the text is not hit-testable at any sampled point");
        // Covered must hold at every point that hit; anything less is a partial
        // cover the arithmetic cannot describe.
        if (result.coveredBy && covered !== hits) {
          // Set aside only when every cover was the modal layer; the points it
          // missed ran the ground checks above.
          note(`partly covered by ${result.coveredBy}`, coversAllInModal);
          result.coveredBy = null;
        }
        // Set last, so no early return above can leave a node the probe never
        // looked at marked as behind the modal.
        if (outsideModal && dialog && hits > 0 && underModal === hits) {
          result.behindModal = describe(dialog);
        }
        if (!result.coveredBy) {
          unresolvable.push(...(result.behindModal ? kept : notes));
        }
        return result;
      });
    } finally {
      lift.remove();
    }
  }, probe);

  // Two questions the hit test cannot answer are answered by the pixels
  // instead: does the node paint anything at all (an opaque element above it at
  // every sampled point is only a candidate for "covered"), and does a mask on
  // an ancestor change anything over the node's own boxes (a scroll-fade only
  // bites near its edges). Each is a screenshot of every line box before and
  // after one change, with transitions and animations off; identical bytes
  // answer yes, anything else leaves the node unresolvable.
  const out: IncompleteNodeSample[] = [];
  for (const { rects, maskHops, ...sample } of sampled) {
    if (sample.coveredBy) {
      const result = await pixelsUnchanged(page, rects, sample.target, "hide", []);
      if (result === "unchanged") {
        out.push(sample);
        continue;
      }
      // Never set aside, even behind a modal: every point was covered, so no
      // point ran the ground checks the arithmetic relies on, and the pixels
      // that changed lie outside every sampled point. Measured 2026-11-30 on
      // a fixture: with an opaque dialog panel's edge inside a ~2px band at
      // the text box's end (all five points covered, the clip's edge not),
      // a page node fails here, between a behind-modal pass and a covered
      // pass. No live surface has hit it; setting it aside safely needs a
      // sample inside the visible strip, not a waiver of this arm.
      sample.unresolvable.push(
        result === "changed"
          ? `partly visible under ${sample.coveredBy}`
          : "could not hide it to prove it covered (it holds focus, or did not hide)",
      );
      sample.coveredBy = null;
    } else if (maskHops.length > 0) {
      const result = await pixelsUnchanged(page, rects, sample.target, "unmask", maskHops);
      if (result === "unchanged") {
        sample.unresolvable = sample.unresolvable.filter((r) => !r.startsWith("mask-image on "));
      }
    }
    out.push(sample);
  }
  return out;
}

/**
 * Screenshot the union of `rects`, apply one change, screenshot again, revert.
 * `hide` hides the node and its subtree; `unmask` removes the mask images on
 * the ancestors `hops` above the node. `refused` when the change could not be
 * applied (the node holds focus, or the style did not take).
 */
async function pixelsUnchanged(
  page: Page,
  rects: Array<{ x: number; y: number; width: number; height: number }>,
  target: string,
  change: "hide" | "unmask",
  hops: number[],
): Promise<"unchanged" | "changed" | "refused"> {
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.width));
  const y1 = Math.max(...rects.map((r) => r.y + r.height));
  const clip = {
    x: Math.max(0, Math.floor(x0) - 1),
    y: Math.max(0, Math.floor(y0) - 1),
    width: Math.ceil(x1 - x0) + 2,
    height: Math.ceil(y1 - y0) + 2,
  };
  const shot = () => page.screenshot({ clip, animations: "disabled" });
  const before = await shot();
  try {
    const applied = await page.evaluate(
      ({ target, change, hops }) => {
        const el = document.querySelector(target);
        if (!el) return false;
        const style = document.createElement("style");
        style.id = "axe-probe";
        if (change === "hide") {
          // Chromium blurs a focused element that turns `visibility: hidden`
          // in a task AFTER this returns, so comparing `activeElement` here
          // would always pass. Refuse up front instead: hiding a node that
          // holds focus would move focus, and nothing restores it.
          if (el.contains(document.activeElement)) return false;
          el.setAttribute("data-axe-probe", "");
          style.textContent =
            "[data-axe-probe], [data-axe-probe] * { visibility: hidden !important; transition: none !important; }";
          document.head.appendChild(style);
          return getComputedStyle(el).visibility === "hidden";
        }
        const holders = hops.map((h) => {
          let n: Element | null = el;
          for (let i = 0; i < h && n; i++) n = n.parentElement;
          return n;
        });
        for (const n of holders) n?.setAttribute("data-axe-probe", "");
        style.textContent =
          "[data-axe-probe] { mask-image: none !important; -webkit-mask-image: none !important; transition: none !important; }";
        document.head.appendChild(style);
        return holders.every((n) => n && getComputedStyle(n).maskImage === "none");
      },
      { target, change, hops },
    );
    if (!applied) return "refused";
    return before.equals(await shot()) ? "unchanged" : "changed";
  } finally {
    await page.evaluate(() => {
      for (const n of document.querySelectorAll("[data-axe-probe]")) {
        n.removeAttribute("data-axe-probe");
      }
      document.getElementById("axe-probe")?.remove();
    });
  }
}
