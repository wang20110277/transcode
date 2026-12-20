import { tool as langChainTool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { AgentTool, InvokeResult, ToolContext } from './types.js';
import { bashTool } from './bash.js';
import { skillTool } from './skill.js';
import { skillInstallTool } from './skill-install.js';
import { editFileTool, readFileTool, writeFileTool } from './files.js';
import { globTool, grepTool } from './search.js';
import { todoWriteTool } from './todo.js';
import { memoryDeleteTool, memorySaveTool } from './memory.js';
import { webFetchTool } from './web-fetch.js';
import { webSearchTool } from './web-search.js';
import { createAskModelTool } from './ask-model.js';
import { createDispatchAgentTool } from './dispatch.js';
import { readImageBlocks } from './files.js';
import { askRole as providerAskRole } from '../../provider/provider.js';
import { bashOutputTool } from './bash.js';
import { monitorTool } from './monitor.js';

const askModelTool = createAskModelTool(async (role, prompt, images, ctx) => {
  const blocks = images?.length && ctx ? await readImageBlocks(images, ctx) : undefined;
  return providerAskRole(role, prompt, blocks);
});

// The dispatch pool deliberately excludes dispatch_agent itself (no recursion).
const dispatchPool = [
  readFileTool,
  writeFileTool,
  editFileTool,
  globTool,
  grepTool,
  bashTool,
  bashOutputTool,
  todoWriteTool,
  askModelTool,
  memorySaveTool,
  memoryDeleteTool,
  webFetchTool,
  webSearchTool,
];
const dispatchAgentTool = createDispatchAgentTool({
  runLoop: (options) =>
    import('../loop.js').then(({ runAgentLoop }) => runAgentLoop(options)),
  tools: dispatchPool,
});

export const AGENT_TOOLS: AgentTool[] = [
  skillTool,
  skillInstallTool,
  monitorTool,
  ...dispatchPool,
  dispatchAgentTool,
];

/** Names of every registered tool: what a permission rule may name. */
export const AGENT_TOOL_NAMES: readonly string[] = AGENT_TOOLS.map((item) => item.name);

export function findAgentTool(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((item) => item.name === name);
}

/** Tool definitions bound to the model. Execution happens locally via invokeTool. */
export function bindableTools(tools: AgentTool[] = AGENT_TOOLS): StructuredToolInterface[] {
  return tools.map((item) =>
    langChainTool(async () => '', {
      name: item.name,
      description: item.description,
      schema: item.schema,
    }),
  );
}

export async function invokeTool(
  item: AgentTool,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<InvokeResult> {
  const parsed = item.schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      output: `Invalid input for ${item.name}: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    };
  }

  try {
    const result = await item.execute(parsed.data as Record<string, unknown>, ctx);
    if (typeof result === 'string') {
      return { ok: true, output: result || '(no output)' };
    }
    return {
      ok: true,
      output: result.output || '(no output)',
      diff: result.diff,
      images: result.images,
    };
  } catch (error) {
    return { ok: false, output: `Error: ${(error as Error).message}` };
  }
}

export * from './types.js';
export * from './skill.js';
export * from './skill-install.js';
export * from './session.js';
