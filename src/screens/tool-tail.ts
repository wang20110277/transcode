/**
 * The live bash tail block under the active tool row (spec ruling ③):
 * total height capped at 6 screen rows INCLUDING the folded-count header —
 * 6 content rows when nothing folds, 5 + header when it does — so the text
 * tail can give up exactly 6 rows and the interactive frame height never
 * changes (the Ink short-frame red line).
 *
 * sliceLiveTail keeps an over-wide LAST line "never drop content entirely"
 * (live-view.ts); that exception would let one 2000-char curl line blow the
 * block past the cap and the frame past the terminal. renderToolTail
 * therefore enforces the cap on the STRING: drop earliest lines while over
 * budget, and clip a lone over-wide line to its last cap×cols display
 * columns (terminal semantics — an over-wide line shows its tail).
 */
import { displayWidth, sliceLiveTail } from './live-view.js';

export interface ToolTailView {
  /** `(… 前 N 行已折叠)` — present only when content was windowed away. */
  header?: string;
  visible: string;
  hidden: number;
  /** Content rows + header row: what the block contributes to the frame. */
  frameRows: number;
}

/** Count wrapped screen rows the visible content will occupy. */
function contentRows(visible: string, columns: number): number {
  if (!visible) return 0;
  let rows = 0;
  for (const line of visible.split('\n')) {
    rows += Math.max(1, Math.ceil(displayWidth(line) / Math.max(20, columns)));
  }
  return rows;
}

/** Keep only the LAST `budget` display columns of a single line. */
function clipToLastColumns(line: string, budget: number): string {
  const chars = [...line];
  let width = 0;
  let start = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const w = displayWidth(chars[i]!) || 1;
    if (width + w > budget) {
      start = i + 1;
      break;
    }
    width += w;
  }
  return start > 0 ? chars.slice(start).join('') : line;
}

/** 总高 ≤6 含头行:先按 6 窗口,hidden>0 时内容重算 5;再对字符串强制帽。 */
export function renderToolTail(tail: string, columns: number): ToolTailView {
  if (!tail) return { header: undefined, visible: '', hidden: 0, frameRows: 0 };
  const cols = Math.max(20, columns - 4); // │ prefix + margins
  let view = sliceLiveTail(tail, 6, cols);
  if (view.hidden > 0) view = sliceLiveTail(tail, 5, cols);
  let hidden = view.hidden;

  const cap = hidden > 0 ? 5 : 6;
  let lines = view.visible.split('\n');
  while (lines.length > 1 && contentRows(lines.join('\n'), cols) > cap) {
    lines = lines.slice(1);
    hidden++;
  }
  const visible = lines.length === 1 ? clipToLastColumns(lines[0]!, cap * cols) : lines.join('\n');

  const rows = contentRows(visible, cols);
  return {
    ...(hidden > 0 ? { header: `(… 前 ${hidden} 行已折叠)` } : {}),
    visible,
    hidden,
    frameRows: rows + (hidden > 0 ? 1 : 0),
  };
}

/** 尾随块占用时文本 tail 的行预算;极小终端钳底 1。 */
export function textTailBudget(rows: number, toolTailActive: boolean): number {
  return Math.max(1, rows - 15 - (toolTailActive ? 6 : 0));
}
