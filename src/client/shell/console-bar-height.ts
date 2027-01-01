/**
 * Publishes the Console bar's height as `--console-bar-height` on <html>. In a
 * narrow window its items take more rows than the two with room kept for them,
 * and the third one covered the message box and the document's last lines. The
 * document and both panels end above `--tandem-status-clearance-total`, which
 * takes the larger of the two.
 *
 * Mounted on the frame's bottom corner, the bar's own first child, so it comes
 * and goes with the bar.
 */
const PROP = "--console-bar-height";

let current: HTMLElement | null = null;

/** The bar's height as it stands, before the next frame publishes it. */
export function measureConsoleBar(): number {
  return current?.isConnected ? Math.ceil(current.getBoundingClientRect().height) : 0;
}

export function consoleBarHeight(node: HTMLElement) {
  const root = document.documentElement;
  const bar = node.parentElement;
  current = bar;
  let last = -1;
  const publish = () => {
    if (!bar?.isConnected) return;
    const height = measureConsoleBar();
    if (height === last) return;
    last = height;
    root.style.setProperty(PROP, `${height}px`);
  };
  publish();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
  if (bar) observer?.observe(bar);
  return {
    destroy() {
      observer?.disconnect();
      // A newer bar may have taken over, and the published height is then its own.
      if (current !== bar) return;
      current = null;
      root.style.removeProperty(PROP);
    },
  };
}
