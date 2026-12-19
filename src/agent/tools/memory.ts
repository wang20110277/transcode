import { z } from 'zod';
import type { AgentTool, ToolContext } from './types.js';
import { deleteMemory, saveMemory, type MemoryScope, type MemoryType } from '../memory.js';

const SCOPE_DOC =
  'user=global (all projects); project=this workspace only. ' +
  'Default: type project → project, others → user.';

/** The workspace a project-scope call resolves to: the session's root, not the process cwd. */
function workspaceRoot(ctx: ToolContext | undefined): string {
  return ctx?.session?.rootCwd ?? ctx?.cwd ?? process.cwd();
}

export const memorySaveTool: AgentTool = {
  name: 'memory_save',
  description:
    'Save or update a user memory — a durable fact that should outlive this conversation: ' +
    'who the user is and their preferences (user), a correction to your own behavior (feedback), ' +
    'a lasting project constraint (project), or a pointer to an external resource (reference). ' +
    'One fact per call. Saving with an existing name REPLACES that memory (delete + rewrite, no ' +
    'history kept): read the loaded entry first and carry its context into the rewrite. Record ' +
    'without being asked when the user confirms a habit, corrects you, or a problem you hit in an ' +
    'earlier session shows up again — and update the existing entry instead of saving a near-duplicate. ' +
    'Do NOT save: code structure (read the code instead), git history (git log answers it), ' +
    'temporary task state (use todo_write), or anything the global instructions already covers.',
  kind: 'edit',
  isMutating: true,
  schema: z.object({
    name: z.string().min(1).describe('Short kebab-case slug identifying the memory'),
    type: z
      .enum(['user', 'feedback', 'project', 'reference'])
      .describe(
        'user=who the user is/preferences; feedback=correction to agent behavior; ' +
          'project=lasting project constraint; reference=external resource pointer',
      ),
    content: z.string().min(1).describe('The fact itself'),
    description: z
      .string()
      .nullable()
      .optional()
      .describe('One-line hook for the index; defaults to the first line of content'),
    scope: z.enum(['user', 'project']).nullable().optional().describe(SCOPE_DOC),
  }),
  title: (input) => `memory_save ${input.name}`,
  async execute(input, ctx) {
    try {
      const { entry, scope, created, previousFirstLine, crossScopeName } = await saveMemory({
        name: String(input.name),
        type: input.type as MemoryType,
        content: String(input.content),
        description: input.description ? String(input.description) : undefined,
        scope: (input.scope ?? undefined) as MemoryScope | undefined,
        cwd: workspaceRoot(ctx),
      });
      const base = created
        ? `Saved memory ${entry.name} (${scope} scope).`
        : `Updated memory ${entry.name} (was: ${previousFirstLine}).`;
      // A fresh save that forks a same-name memory in the other scope (e.g.
      // a legacy global project-type entry) says so — the stale copy keeps
      // injecting otherwise.
      const forkNote =
        crossScopeName === undefined
          ? ''
          : ` note: a ${crossScopeName}-scope memory with this name also exists — pass scope:'${crossScopeName}' to update it, or memory_delete it first.`;
      return `${base}${forkNote}`;
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  },
};

export const memoryDeleteTool: AgentTool = {
  name: 'memory_delete',
  description:
    'Delete a saved user memory by name — use when the user asks to forget something ' +
    'or a memory turned out to be wrong. Without a scope both levels are searched ' +
    '(user first, then project); the reply names the side it deleted from.',
  kind: 'delete',
  isMutating: true,
  schema: z.object({
    name: z.string().min(1).describe('Name of the memory to delete'),
    scope: z.enum(['user', 'project']).nullable().optional().describe(SCOPE_DOC),
  }),
  title: (input) => `memory_delete ${input.name}`,
  async execute(input, ctx) {
    const name = String(input.name);
    const removed = await deleteMemory(
      name,
      (input.scope ?? undefined) as MemoryScope | undefined,
      workspaceRoot(ctx),
    );
    return removed ? `Deleted memory ${name} (${removed} scope).` : `not found: no memory named '${name}'`;
  },
};
