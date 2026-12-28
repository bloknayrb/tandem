export interface RadioGroupHandlers<T extends string> {
  handleKeyDown: (e: KeyboardEvent) => void;
  tabIndexFor: (v: T) => 0 | -1;
  /**
   * Click/activation path for one radio, refused when `isDisabled` says so.
   * Call sites use this instead of hand-writing the same guard around
   * `setValue`, so the keyboard path and the pointer path share one predicate.
   */
  activate: (v: T) => void;
}

/**
 * Svelte 5 port of `useRadioGroup`.
 *
 * Roving tabindex + arrow-key navigation for a `role="radiogroup"` per
 * WAI-ARIA Authoring Practices. Accepts getter functions for reactive inputs.
 *
 * `currentTarget` must be the radiogroup container element, passed as `e.currentTarget`
 * from the Svelte `on:keydown` handler (or equivalent).
 *
 * `values` may be a getter when the rendered set of radios can change while
 * mounted (the Theme group gains Console once unlocked); it is read on every
 * key press so the keyboard order always matches the DOM order.
 */
export function createRadioGroup<T extends string>(
  getValue: () => T | null,
  values: readonly T[] | (() => readonly T[]),
  setValue: (next: T) => void,
  isDisabled?: (v: T) => boolean,
): RadioGroupHandlers<T> {
  const getValues = typeof values === "function" ? values : () => values;
  // With no current value, or a disabled one, the first enabled radio is the way in.
  const tabStop = (enabled: readonly T[]): T => {
    const value = getValue();
    return value === null || isDisabled?.(value) ? enabled[0] : value;
  };
  const handleKeyDown = (e: KeyboardEvent) => {
    const { key } = e;
    if (
      key !== "ArrowLeft" &&
      key !== "ArrowRight" &&
      key !== "ArrowUp" &&
      key !== "ArrowDown" &&
      key !== "Home" &&
      key !== "End"
    ) {
      return;
    }
    const all = getValues();
    const enabled = isDisabled ? all.filter((v) => !isDisabled(v)) : all;
    if (enabled.length === 0) return;
    e.preventDefault();

    const idx = enabled.indexOf(tabStop(enabled));
    const last = enabled.length - 1;
    let next: number;
    if (key === "Home") next = 0;
    else if (key === "End") next = last;
    else if (key === "ArrowLeft" || key === "ArrowUp") next = idx <= 0 ? last : idx - 1;
    else next = idx >= last ? 0 : idx + 1;

    const nextValue = enabled[next];
    setValue(nextValue);

    // Index-based focus — no data attributes needed, no selector injection.
    const container = (e as KeyboardEvent & { currentTarget: HTMLElement }).currentTarget;
    const radios = container?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    const domIdx = all.indexOf(nextValue);
    radios?.[domIdx]?.focus();
  };

  const tabIndexFor = (v: T): 0 | -1 => {
    if (isDisabled?.(v)) return -1;
    const all = getValues();
    const enabled = isDisabled ? all.filter((x) => !isDisabled(x)) : all;
    return v === tabStop(enabled) ? 0 : -1;
  };

  const activate = (v: T): void => {
    if (isDisabled?.(v)) return;
    setValue(v);
  };

  return { handleKeyDown, tabIndexFor, activate };
}
