/**
 * The skill tool: on-demand body loading (progressive disclosure's second
 * stage). The system prompt lists name+description only; when the model
 * judges a task matches, it MUST call this BEFORE responding. The result
 * carries the base-dir header plus the substituted body — skills read
 * their sibling files from there.
 */
import { z } from 'zod';
import { discoverSkills, expandSkill } from '../../skills/skills.js';
import type { AgentTool } from './types.js';

export const skillTool: AgentTool = {
  name: 'skill',
  description:
    'Load a skill\'s detailed instructions. Skills are listed in the system prompt ' +
    '(name + description). When the user\'s task matches a listed skill, invoking it ' +
    'is a BLOCKING REQUIREMENT: call this tool BEFORE generating any other response. ' +
    'The result contains the skill body and its base directory — read reference files ' +
    'and run its commands from there. If a skill was already loaded this session, do ' +
    'NOT invoke it again; read its files directly instead.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    skill: z.string().describe('Skill name exactly as listed'),
    args: z.string().nullable().optional().describe('Invocation arguments for $ARGUMENTS/$1..$N'),
  }),
  title: (input) => `skill: ${String(input.skill ?? '')}`,
  async execute(input, ctx) {
    const name = String(input.skill ?? '').trim();
    const entries = await discoverSkills(ctx.session.rootCwd ?? ctx.cwd);
    const entry = entries.find((item) => item.name === name && !item.shadowedBy);
    if (!entry) {
      const available = entries
        .filter((item) => !item.shadowedBy && item.modelInvocable)
        .map((item) => item.name);
      return `unknown skill: ${name}(可用:${available.join(', ') || '无'})`;
    }
    if (!entry.modelInvocable) {
      return `skill ${name} is not available to the model`;
    }
    if (ctx.session.loadedSkills.has(name)) {
      return `skill ${name} already loaded this session — re-read its files under ${entry.baseDir} if needed`;
    }
    ctx.session.loadedSkills.add(name);
    const args = typeof input.args === 'string' ? input.args : undefined;
    return expandSkill(entry, args);
  },
};
