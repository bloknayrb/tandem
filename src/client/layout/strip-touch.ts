import { isHoverPointer } from "../editor/proximity";

/** A finger that means to tap, or hasn't yet shown where it is going, wanders this much. */
const SLOP_PX = 6;

/**
 * A finger on the strip beside a panel. For a finger the strip also lies over the
 * document's side padding, so not everything there is for the strip: across, it drags the
 * panel; up and down, it scrolls the text beneath, as it would without the strip (which
 * the browser can't do, as the strip isn't inside that text); and a tap is for the fold
 * arrow of a heading, which can hang there.
 */
export class StripTouch {
  #pointer = -1;
  #x = 0;
  #y = 0;
  #byFinger = false;
  #going: "nowhere" | "across" | "along" = "nowhere";
  #text: Element | null = null;
  #textTop = 0;

  /** The press says what pointer it is: in WebKit the click may not. */
  press(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0) return;
    this.#pointer = e.pointerId;
    this.#x = e.clientX;
    this.#y = e.clientY;
    this.#byFinger = !isHoverPointer(e.pointerType);
    this.#going = "nowhere";
    this.#text = null;
  }

  /** @param cancelDrag Puts the panel back: this press turned out not to be for it. */
  move(e: PointerEvent, cancelDrag: () => void) {
    // A mouse that passes over the strip later also sends moves here.
    if (e.pointerId !== this.#pointer || !this.#byFinger) return;
    const across = Math.abs(e.clientX - this.#x);
    const along = Math.abs(e.clientY - this.#y);
    if (this.#going === "nowhere" && Math.max(across, along) > SLOP_PX) {
      this.#going = along > across ? "along" : "across";
      if (this.#going === "along") {
        cancelDrag();
        this.#text = scrollerOf(this.#beneath());
        this.#textTop = this.#text?.scrollTop ?? 0;
      }
    }
    this.#text?.scrollTo({ top: this.#textTop + this.#y - e.clientY, behavior: "instant" });
  }

  /** Looked up where the finger came down: Chromium moves a tap's click some px, toward
      the middle of what it takes as its target, and that can be off the arrow. */
  click() {
    if (!this.#byFinger || this.#going !== "nowhere") return;
    this.#beneath()[0]?.closest("button")?.click();
  }

  #beneath(): Element[] {
    return document.elementsFromPoint(this.#x, this.#y).slice(1);
  }
}

/** The text's own scroll bar can be the first of these, and it stands outside the text. */
function scrollerOf(beneath: Element[]): Element | null {
  const scrolls = (el: Element) =>
    el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);
  return beneath.find(scrolls) ?? null;
}
