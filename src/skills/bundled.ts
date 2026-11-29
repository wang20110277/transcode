/**
 * Bundled skills shipped inside the npm package (skills/<name>/ next to
 * the compiled sources). Task 6 of the skills plan registers ppt-master;
 * until then this returns an empty registry so discovery stays green.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function bundledSkills(): import('./skills.js').SkillEntry[] {
  // src/skills/ → package root (dist layout differs, resolved at Task 6).
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skills');
  try {
    // Registered per-directory once bundled content lands.
    const names: string[] = [];
    return names.map((name) => ({
      name,
      displayName: name,
      description: '',
      userInvocable: true,
      modelInvocable: true,
      baseDir: path.join(root, name),
      source: 'bundled' as const,
    }));
  } catch {
    return [];
  }
}
