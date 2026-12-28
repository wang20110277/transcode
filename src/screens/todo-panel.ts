/**
 * Pure view-model for the pinned live todo panel (todo_write state), in the
 * tool-tail.ts tradition: a pure function plus tests, REPL does the Ink.
 *
 * Rules (the tests are the spec):
 * - empty list → null (panel hidden)
 * - all completed → one line `✓ 任务 n/n 全部完成` (allDone, stays until the
 *   next turn starts)
 * - ≤ 4 items → header `▸ 任务 done/total 完成` + one line per item, in the
 *   `[x]|[~]|[ ] i. content` mark format
 * - > 4 items → header + only the focus line + a fold count line, so the
 *   panel never exceeds 3 rows; the focus is the in_progress item when one
 *   exists (the active step always stays visible), else the first
 *   non-completed item
 * - every line is clipped to `columns` display columns (never wraps: the
 *   interactive frame height must not change)
 */
import type { TodoItem } from '../agent/tools/session.js';
import { displayWidth } from './live-view.js';

const STATUS_MARK: Record<TodoItem['status'], string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
};

export interface TodoPanelView {
  /** Ready-to-print lines, in render order. */
  lines: string[];
  /** Index into lines of the in_progress row; absent when none. REPL highlights it. */
  activeLine?: number;
  allDone: boolean;
}

/** Empty list returns null (hide the panel). */
export function todoPanelView(todos: TodoItem[], columns: number): TodoPanelView | null {
  if (todos.length === 0) return null;

  const done = todos.filter((item) => item.status === 'completed').length;
  if (done === todos.length) {
    return { lines: [`✓ 任务 ${done}/${todos.length} 全部完成`], allDone: true };
  }

  const header = `▸ 任务 ${done}/${todos.length} 完成`;
  const itemLine = (item: TodoItem, index: number): string => {
    const prefix = `${STATUS_MARK[item.status]} ${index + 1}. `;
    // One visual row per item: newline/tab in content would split the row
    // and break the height invariant (review I-2).
    const content = item.content.replace(/[\r\n\t]+/g, ' ');
    return prefix + clipToWidth(content, Math.max(4, columns - displayWidth(prefix)));
  };

  if (todos.length <= 4) {
    const lines = [header, ...todos.map(itemLine)];
    const active = todos.findIndex((item) => item.status === 'in_progress');
    return {
      lines,
      activeLine: active === -1 ? undefined : active + 1,
      allDone: false,
    };
  }

  const activeIdx = todos.findIndex((item) => item.status === 'in_progress');
  const focusIndex =
    activeIdx !== -1
      ? activeIdx
      : todos.findIndex((item) => item.status !== 'completed');
  const focus = todos[focusIndex];
  const rest = todos.length - 1;
  const pending = rest - done;
  // 其余项全完成、只剩当前步(进行中/待办)时,`○0` 会读成「0 项剩余」
  // 与上方的 `[~]`/`[ ]` 自相矛盾——此时改述为「其余 N 项已完成」,不再报 ○0。
  const countLine =
    pending > 0
      ? `… 其余 ${rest} 项(✓${done} ○${pending})`
      : `… 其余 ${rest} 项已完成`;
  const lines = [header, itemLine(focus, focusIndex), countLine];
  return {
    lines,
    activeLine: focus.status === 'in_progress' ? 1 : undefined,
    allDone: false,
  };
}

/** Longest prefix of text whose display width fits the budget. */
function clipToWidth(text: string, budget: number): string {
  let width = 0;
  let out = '';
  for (const ch of text) {
    const w = displayWidth(ch);
    if (width + w > budget) break;
    width += w;
    out += ch;
  }
  return out;
}
