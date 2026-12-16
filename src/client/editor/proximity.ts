/**
 * Distance-driven fade shared by the editor's proximity-faded surfaces: the
 * scroll pill (`scroll-pill.ts`) and the selection popup (`Toolbar.svelte`).
 * Each surface passes its own radii; the curve, the distance metric, the
 * click-through threshold and the "which pointers hover" rule live here once,
 * so a fix to one reaches both.
 */

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Opacity below which a faded surface stops accepting pointer events. Something
 * painted at 1% alpha that still swallows clicks is a mystery hit zone over the
 * document.
 */
export const HIT_TEST_MIN_OPACITY = 0.02;

/**
 * Euclidean distance from a point to the nearest point of a rect. Zero when the
 * point is inside. This — not distance-to-center — is what makes the fade feel
 * right: a tall thumb should light up when you approach its flank, not only
 * when you approach its midpoint.
 */
export function rectDistance(px: number, py: number, rect: Rect): number {
  const dx = Math.max(rect.left - px, 0, px - rect.right);
  const dy = Math.max(rect.top - py, 0, py - rect.bottom);
  return Math.hypot(dx, dy);
}

/** Smoothstep, for a falloff without a hard edge at either end of the ramp. */
function smoothstep(t: number): number {
  const x = Math.min(Math.max(t, 0), 1);
  return x * x * (3 - 2 * x);
}

/**
 * Opacity for a pointer `distance` from a surface: 1 at or inside `near`, 0 at
 * or beyond `far`, smoothstep between. `Infinity` and `NaN` yield 0.
 */
export function proximityFade(distance: number, near: number, far: number): number {
  if (!Number.isFinite(distance)) return 0;
  if (distance <= near) return 1;
  if (distance >= far) return 0;
  return 1 - smoothstep((distance - near) / (far - near));
}

/**
 * Pointers that hover, and so can drive a proximity fade. Touch has no hover,
 * and a touch drag must not fade the surface it is working near.
 */
export function isHoverPointer(pointerType: string): boolean {
  return pointerType === "mouse" || pointerType === "pen";
}
