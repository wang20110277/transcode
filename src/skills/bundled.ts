/**
 * Bundled skills shipped inside the npm package: skills/<name>/ beside
 * the sources. Loaded through the same scanner as every other source —
 * only the fixed origin differs.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkillDir, type SkillEntry } from './skills.js';

/**
 * The package's skills/ root from a module directory — the src layout
 * (src/skills → root) and the bundled dist layout (dist → root) differ
 * by one level; first existing candidate wins.
 */
export function resolveBundledRoot(moduleDir: string): string {
  const candidates = [
    path.resolve(moduleDir, '../../skills'), // src/skills/bundled.ts
    path.resolve(moduleDir, '../skills'), // dist/main.js
  ];
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0]!;
}

export async function bundledSkills(): Promise<SkillEntry[]> {
  const root = resolveBundledRoot(path.dirname(fileURLToPath(import.meta.url)));
  return await loadSkillDir(root, 'bundled');
}
