/**
 * Resize full-repaint decision.
 *
 * Stock Ink repaints a resized frame incrementally: it erases by the
 * PREVIOUS frame's row count while the terminal has already reflowed the
 * rows underneath it. The erase then misaligns and stale rows survive
 * above the live block (2026-12-09: half a busy-echo block and a
 * 37-column rule stranded on screen after a mid-turn pane resize).
 *
 * The reference CLI's renderer takes the same way out: on viewport WIDTH
 * change, or a height SHRINK (rows scrolled off can no longer be reached
 * by cursor-up erases), give up on the incremental diff and repaint
 * everything. A height GROW alone keeps every row where it was — the row
 * count Ink tracks is still the truth — so it needs no reset.
 */

export interface Viewport {
  columns: number;
  rows: number;
}

/** True when this viewport change invalidates Ink's incremental erase. */
export function resizeNeedsRepaint(prev: Viewport, next: Viewport): boolean {
  return prev.columns !== next.columns || next.rows < prev.rows;
}
