/**
 * The live bash tail block under the active tool row (spec ruling ③):
 * total height capped at 6 screen rows INCLUDING the folded-count header —
 * 6 content rows when nothing folds, 5 + header when it does — so the text
 * tail can give up exactly 6 rows and the interactive frame height never
 * changes (the Ink short-frame red line).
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

/** 总高 ≤6 含头行:先按 6 窗口,hidden>0 时内容重算 5。 */
export function renderToolTail(tail: string, columns: number): ToolTailView {
  if (!tail) return { header: undefined, visible: '', hidden: 0, frameRows: 0 };
  const cols = Math.max(20, columns - 4); // │ prefix + margins
  let view = sliceLiveTail(tail, 6, cols);
  if (view.hidden > 0) {
    view = sliceLiveTail(tail, 5, cols);
    return {
      header: `(… 前 ${view.hidden} 行已折叠)`,
      visible: view.visible,
      hidden: view.hidden,
      frameRows: contentRows(view.visible, cols) + 1,
    };
  }
  return {
    header: undefined,
    visible: view.visible,
    hidden: 0,
    frameRows: contentRows(view.visible, cols),
  };
}

/** 尾随块占用时文本 tail 的行预算;极小终端钳底 1。 */
export function textTailBudget(rows: number, toolTailActive: boolean): number {
  return Math.max(1, rows - 15 - (toolTailActive ? 6 : 0));
}
