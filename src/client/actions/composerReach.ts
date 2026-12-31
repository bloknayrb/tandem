/**
 * Publishes how far the chat composer reaches up from the bottom of the window,
 * as `--tandem-composer-reach` on <html>, so a notice sits above the box being
 * typed in (ToastContainer.svelte). It is 0px while the chat panel is hidden,
 * and while it is on the left, where no notice lands.
 *
 * Usage: `<div class="chat-input-area" use:composerReach>…</div>`
 */
const PROP = "--tandem-composer-reach";

export function composerReach(node: HTMLElement) {
  const root = document.documentElement;
  let last = -1;
  function publish(): void {
    // ResizeObserver can fire once more after disconnect.
    if (!node.isConnected) return;
    const box = node.getBoundingClientRect();
    const inTheWay = box.height > 0 && box.right > window.innerWidth / 2;
    const reach = inTheWay ? Math.ceil(window.innerHeight - box.top) : 0;
    if (reach === last) return;
    last = reach;
    root.style.setProperty(PROP, `${reach}px`);
  }
  publish();
  // The box grows with its text; the window resizes under it.
  window.addEventListener("resize", publish);
  // A missing ResizeObserver keeps the first measurement, as bannerStackHeight does.
  let observer: ResizeObserver | null = null;
  try {
    observer = new ResizeObserver(publish);
    observer.observe(node);
    // Its panel, whose foot moves with the theme and density while the box
    // itself keeps its size.
    if (node.parentElement) observer.observe(node.parentElement);
  } catch (err) {
    console.warn("[tandem:composerReach] ResizeObserver init failed", err);
  }
  return {
    destroy(): void {
      observer?.disconnect();
      window.removeEventListener("resize", publish);
      root.style.removeProperty(PROP);
    },
  };
}
