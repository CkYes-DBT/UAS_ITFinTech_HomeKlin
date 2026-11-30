// How a weak signal changes over time (weak-signal.tsx): fixed cycles, so it looks uneven without being
// random (the same on every screen, and testable).

const widths = [88, 72, 56, 40, 56, 80] as const;

/** How many pixels wide the picture is drawn at this step: fewer is blockier. */
export function nextWidth(step: number): number {
  return widths[step % widths.length];
}

/** How long the picture stands still at this step, in ms; 0 while it moves. */
export function frozenMs(step: number): number {
  if (step % 17 === 16) return 2200;
  return step % 9 === 8 ? 1100 : 0;
}
