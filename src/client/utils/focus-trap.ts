/**
 * Tab focus trap for modal dialogs.
 *
 * Extracted because the client had hand-copied this trap into several dialogs
 * (`SettingsModal`, `IntegrationWizardModal`, `CoworkAdminDeclinedModal`,
 * `HelpModal`), and the copies had already drifted: SettingsModal filters
 * `:not([inert])`, others filter `offsetParent !== null`, one filters nothing
 * and omits `summary` from its selector. An accessibility fix has to be made in
 * every copy to actually land.
 *
 * `SettingsModal` migrated in #1258 — its copy filtered `[inert]` but not
 * `offsetParent`, and the dialog has both a `display:none` control and an
 * `inert` region, so only the union of the two filters is correct. Three
 * copies remain: `IntegrationWizardModal`, `CoworkAdminDeclinedModal`, and
 * `HelpModal` (inline in its `onkeydown`, filtering `[hidden]`).
 * New dialogs should use this.
 */

/**
 * Elements that can hold focus. `summary` is included because `<details>`
 * disclosures are focusable and several dialogs use them.
 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Currently-focusable descendants, in DOM order, excluding hidden ones. */
export function focusablesWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    // `offsetParent === null` catches `display:none` and detached subtrees;
    // `[inert]` is checked separately because inert content stays laid out.
    (el) => el.offsetParent !== null && !el.closest("[inert]"),
  );
}

/**
 * Keep Tab inside `container`. Call from the dialog's `keydown` handler.
 *
 * Re-queries on every Tab rather than caching: disclosures and conditional
 * blocks change the focusable set while a dialog is open. This runs at most
 * once per Tab keypress, so the forced layout from `offsetParent` is
 * user-paced and not a hot path.
 *
 * Also recovers focus that has escaped the container entirely (e.g. the
 * previously-focused element was removed), which the copies that only handled
 * first/last did not.
 */
export function trapTab(e: KeyboardEvent, container: HTMLElement | null): void {
  if (e.key !== "Tab" || !container) return;
  const focusables = focusablesWithin(container);
  if (focusables.length === 0) return;

  // Where the browser's own Tab stops, which leaves out the unselected options of
  // a roving radio group: they match the selector but Tab skips them.
  const stops = focusables.filter((el) => el.getAttribute("tabindex") !== "-1");
  const first = stops[0] ?? focusables[0];
  const last = stops[stops.length - 1] ?? focusables[focusables.length - 1];
  const active = document.activeElement;

  // Focus escaped the dialog — pull it back rather than letting Tab walk the
  // page behind the scrim.
  if (!(active instanceof Node) || !container.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }

  // By position, not identity: focus can sit on something that is not a Tab stop
  // (the container, a heading after a jump), and from there Tab leaves the
  // dialog as soon as no stop lies in its direction.
  const isPast = (edge: HTMLElement, side: number) =>
    active === edge || (edge.compareDocumentPosition(active) & side) !== 0;
  if (e.shiftKey && isPast(first, Node.DOCUMENT_POSITION_PRECEDING)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && isPast(last, Node.DOCUMENT_POSITION_FOLLOWING)) {
    e.preventDefault();
    first.focus();
  }
}
