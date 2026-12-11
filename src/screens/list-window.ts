/**
 * Viewport for a navigable list longer than the terminal (a gateway can
 * serve 300+ models). Only the window is rendered, so the highlighted row is
 * always on screen and the interactive frame keeps fitting the terminal.
 */

export interface ListWindow {
  /** Index of the first row to draw. */
  start: number;
  /** Index just past the last row to draw. */
  end: number;
  /** Rows hidden above / below the window. */
  before: number;
  after: number;
}

/**
 * The rows to draw for a list of `length` items with the cursor at `cursor`
 * and room for `height` rows. The window stays put while the cursor is in
 * its first half, then follows one row per step (the cursor rides the
 * middle), and stops at the end of the list.
 */
export function listWindow(length: number, cursor: number, height: number): ListWindow {
  const size = Math.min(Math.max(height, 1), length);
  const current = Math.min(Math.max(cursor, 0), Math.max(length - 1, 0));
  const start = Math.min(Math.max(current - Math.floor((size - 1) / 2), 0), length - size);
  const end = start + size;
  return { start, end, before: start, after: length - end };
}

/** Cursor + page for paged navigation (the /skills picker and the /cd, @ completion popups). */
export interface PickerState {
  cursor: number;
  page: number;
}

/** Page width of the completion popups (/cd, @): 8 rows — same footprint as the pre-paging hard cap. */
export const PICKER_PAGE_SIZE = 8;

function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}

/** ↑/↓ with cross-page edges: past a page's end flips forward (cursor to the next page's head); before its start flips back (cursor to the previous page's tail); both wrap around the whole list. */
export function moveCursor(
  state: PickerState,
  delta: -1 | 1,
  total: number,
  pageSize: number,
): PickerState {
  if (total <= 0) return { cursor: 0, page: 0 };
  const next = state.cursor + delta;
  if (next < 0) {
    const lastCursor = total - 1;
    return { cursor: lastCursor, page: pageCount(total, pageSize) - 1 };
  }
  if (next >= total) return { cursor: 0, page: 0 };
  return { cursor: next, page: Math.floor(next / pageSize) };
}

/** ←/→ page flips keep the in-page offset, clamped to the target page's tail; wraps around. */
export function flipPage(
  state: PickerState,
  delta: -1 | 1,
  total: number,
  pageSize: number,
): PickerState {
  if (total <= 0) return { cursor: 0, page: 0 };
  const pages = pageCount(total, pageSize);
  const page = ((state.page + delta) % pages + pages) % pages;
  const offset = state.cursor % pageSize;
  const pageStart = page * pageSize;
  const cursor = Math.min(offset, total - pageStart - 1) + pageStart;
  return { cursor, page };
}

/** The entries one page shows, keyed by absolute index. */
export function pageSlice<T>(entries: T[], state: PickerState, pageSize: number): Array<{ item: T; index: number }> {
  const start = state.page * pageSize;
  const out: Array<{ item: T; index: number }> = [];
  for (let i = start; i < Math.min(start + pageSize, entries.length); i++) {
    out.push({ item: entries[i]!, index: i });
  }
  return out;
}
