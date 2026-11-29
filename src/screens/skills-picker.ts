/**
 * Pure navigation and rendering data for the /skills picker (spec:
 * docs/superpowers/specs/2026-11-29-skills-picker-design.md). Keys and
 * ink rendering live in REPL.tsx; everything decidable is tested here.
 */
import type { SkillEntry } from '../skills/skills.js';

export interface PickerState {
  cursor: number;
  page: number;
}

export const SKILLS_PAGE_SIZE = 8;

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
    const lastPage = pageCount(total, pageSize) - 1;
    const lastCursor = total - 1;
    return { cursor: lastCursor, page: Math.floor(lastCursor / pageSize) === lastPage ? lastPage : lastPage };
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

/** Detail view lines for one skill (fields + body preview). */
export function detailLines(entry: SkillEntry, bodyPreview: string[]): string[] {
  const flags = [
    entry.source,
    entry.shadowedBy ? `被 ${entry.shadowedBy} 遮蔽` : '',
    entry.userInvocable ? '可直调' : '不可直调',
    entry.modelInvocable ? '' : '对模型隐藏',
  ].filter(Boolean).join(', ');
  return [
    `${entry.displayName}(${entry.name})`,
    `来源:${flags}`,
    `目录:${entry.baseDir}`,
    `描述:${entry.description}`,
    ...(entry.whenToUse ? [`触发:${entry.whenToUse}`] : []),
    ...(entry.argumentHint ? [`参数:<${entry.argumentHint}>`] : []),
    '',
    '—— 正文预览 ——',
    ...bodyPreview,
  ];
}

/** Deletion guard: winners on disk only — bundled assets are package-owned,
 *  shadowed entries are not the directory that serves the name. */
export function canDeleteSkill(entry: SkillEntry): boolean {
  if (entry.source === 'bundled') return false;
  if (entry.shadowedBy) return false;
  return true;
}
