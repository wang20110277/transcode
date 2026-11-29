/**
 * Bundled skills shipped inside the npm package: skills/<name>/ next to
 * the sources. Loaded through the same scanner as every other source —
 * only the fixed origin differs.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkillDir, type SkillEntry } from './skills.js';

export async function bundledSkills(): Promise<SkillEntry[]> {
  // src/skills/ → package root; dist layout keeps the same relative depth.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skills');
  return await loadSkillDir(root, 'bundled');
}
