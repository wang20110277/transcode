/**
 * Conversational skill installation: when the user says "把 X 装成技能",
 * the model calls this instead of hand-rolling cp/bash — the same
 * recognition and placement rules as /skills install (shared
 * ~/.agents/skills or the project's with project:true). Mutating: the
 * permission gate applies in ask mode.
 */
import { z } from 'zod';
import { installSkill } from '../../skills/install.js';
import type { AgentTool } from './types.js';

export const skillInstallTool: AgentTool = {
  name: 'skill_install',
  description:
    'Install external skills from a directory, a SKILL.md file path, or a git URL. ' +
    'Recognizes skills in any common layout (repo root, skills/*, .claude/skills/*, ' +
    '.agents/skills/*) and copies them into the shared ~/.agents/skills (other agents ' +
    'reuse them) or the project .agents/skills with project:true. Existing skills are ' +
    'never overwritten — the result names the rm command when a conflict refuses.',
  kind: 'edit',
  isMutating: true,
  schema: z.object({
    source: z.string().describe('Directory, SKILL.md path, or git URL to install from'),
    project: z.boolean().nullable().optional().describe('Install into <cwd>/.agents/skills instead of ~/.agents/skills'),
  }),
  title: (input) => {
    const source = String(input.source ?? '');
    return `install skill: ${source.length > 40 ? `${source.slice(0, 39)}…` : source}`;
  },
  async execute(input, ctx) {
    const source = String(input.source ?? '').trim();
    if (!source) return 'source 不能为空(目录 / SKILL.md 路径 / git URL)';
    const outcomes = await installSkill(source, {
      project: input.project === true,
      cwd: ctx.session.rootCwd ?? ctx.cwd,
    });
    return outcomes
      .map((o) => `${o.ok ? '✓' : '✗'} ${o.name}${o.ok ? ` → ${o.to}` : `:${o.message}`}`)
      .join('\n');
  },
};
