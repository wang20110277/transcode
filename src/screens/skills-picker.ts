/**
 * Pure navigation and rendering data for the /skills picker. Keys and
 * ink rendering live in REPL.tsx; everything decidable is tested here.
 * The paged-navigation helpers (moveCursor/flipPage/pageSlice, PickerState)
 * moved to their true home in list-window.ts — shared with the /cd and @
 * completion popups — and are re-exported here so existing imports keep
 * resolving unchanged.
 */
import { PICKER_PAGE_SIZE } from './list-window.js';
import type { SkillEntry } from '../skills/skills.js';

export type { PickerState } from './list-window.js';
export { flipPage, moveCursor, pageSlice } from './list-window.js';

export const SKILLS_PAGE_SIZE = PICKER_PAGE_SIZE;

/** Detail view lines for one skill (fields + body preview). */
export function detailLines(entry: SkillEntry, bodyPreview: string[]): string[] {
  const flags = [
    entry.source,
    entry.shadowedBy ? `被 ${entry.shadowedBy} 来源遮蔽` : '',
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
