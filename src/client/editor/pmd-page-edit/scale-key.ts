/**
 * What page-editing lengths are read at (PR 4.7): a re-layout keeps the
 * lengths only while this key is unchanged, so anything that moves text in
 * the mode belongs in it.
 */
const ROOT_ATTRS = [
  "data-theme",
  "data-density",
  "data-console-colors",
  "data-high-contrast",
  "data-annotation-patterns",
  "class",
];
const ROOT_PROPS = [
  "--tandem-editor-font-family",
  "--tandem-editor-font-size",
  "--tandem-text-scale",
];

/** What lengths are read at (`measuredAt`): zoom and ratio apart, and the root's styling. */
export function scaleKey(snapZoom: number): string {
  const root = document.documentElement;
  const styled = ROOT_ATTRS.map((a) => root.getAttribute(a) ?? "");
  // The editor font and text size are inline custom properties on the root
  // (`useEditorFont`, the text-size control); only they, since other inline
  // styles there may change on any frame.
  const props = ROOT_PROPS.map((p) => root.style.getPropertyValue(p));
  return [snapZoom, window.devicePixelRatio, ...styled, ...props].join("|");
}
