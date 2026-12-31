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

export function consoleBarHeight(node: HTMLElement) {
  const root = document.documentElement;
  const bar = node.parentElement;
  let last = -1;
  const publish = () => {
    if (!bar?.isConnected) return;
    const height = Math.ceil(bar.getBoundingClientRect().height);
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
      root.style.removeProperty(PROP);
    },
  };
}
