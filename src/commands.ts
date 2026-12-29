import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ModelId } from './provider/provider.js';
import { getAvailableModels } from './provider/provider.js';
import { getPermissionMode, parsePermissionMode, PERMISSION_MODES, setPermissionMode } from './agent/permission.js';
import {
  clearSessionRules,
  getSessionRules,
  loadPermissionRules,
  renderPermissionRules,
} from './agent/permission-rules.js';
import { AGENT_TOOL_NAMES } from './agent/tools/index.js';
import { getRouting, resolveRole, setRouting } from './provider/provider.js';
import {
  deleteMemory,
  globalInstructionsPath,
  loadProjectMemory,
  loadUserMemory,
  memoryDir,
  projectMemoryDir,
  renderMemoryIndex,
  saveMemory,
  userMemoryRoot,
} from './agent/memory.js';

export interface CommandContext {
  /** Registry id (deepseek) or provider:model spec (deepseek:deepseek-reasoner). */
  modelId: string;
  setModelId: (id: string) => void;
}

export interface CommandResult {
  output: string;
  exit?: boolean;
}

export interface Command {
  name: string;
  description: string;
  usage?: string;
  execute: (args: string[], ctx: CommandContext) => CommandResult | Promise<CommandResult>;
}

/** /remember slug: ascii words (≤4) kebab-cased; pure non-ascii text falls back to its first 8 chars. */
function slugFromText(text: string): string {
  const ascii = text
    .split(/\s+/)
    .slice(0, 4)
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || text.replace(/\s+/g, '').slice(0, 8);
}

/** Appends -2, -3, … until the memory file name is free. */
function uniqueMemoryName(base: string): string {
  let candidate = base;
  let suffix = 2;
  while (existsSync(path.join(memoryDir(), `${candidate}.md`))) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}

const commands: Command[] = [
  {
    name: 'help',
    description: 'Show available commands',
    execute: () => ({
      output: commands.map(c => `  /${c.name.padEnd(10)} ${c.description}`).join('\n'),
    }),
  },
  {
    name: 'models',
    description: 'List and switch model',
    execute: (_args, ctx) => {
      const models = getAvailableModels();
      return {
        output: models.map(m => `  ${m.id.padEnd(10)} ${m.name}${m.id === ctx.modelId ? ' (current)' : ''}`).join('\n'),
      };
    },
  },
  {
    name: 'init',
    description: 'Analyze the project and write TRANS.md',
    // Intercepted by the REPL before command dispatch (like /models) so the
    // analysis runs through the full agent loop with tools and permissions.
    execute: () => ({
      output: 'Analyzing the project and writing TRANS.md…',
    }),
  },
  {
    name: 'memory',
    description: 'Show user and project memories (global instructions + both indexes)',
    execute: async () => {
      const [memory, projectMemory] = await Promise.all([
        loadUserMemory(),
        loadProjectMemory(process.cwd()),
      ]);
      const lines: string[] = [
        `Memory root: ${userMemoryRoot()}`,
        `Project memory root: ${projectMemoryDir(process.cwd())}`,
      ];
      lines.push(
        memory.globalInstructions
          ? `Global instructions: ${globalInstructionsPath()} (${memory.globalInstructions.split('\n').length} lines)`
          : `Global instructions: none yet — create ${globalInstructionsPath()}`,
      );
      if (memory.entries.length > 0) {
        lines.push('Global memories:', ...renderMemoryIndex(memory.entries).trim().split('\n'));
      } else {
        lines.push('No memories yet. Use /remember <text> to save one.');
      }
      if (projectMemory.entries.length > 0) {
        lines.push(
          'Project memories (this workspace):',
          ...renderMemoryIndex(projectMemory.entries).trim().split('\n'),
        );
      } else {
        lines.push('No project memories in this workspace yet.');
      }
      if (memory.omitted.length > 0) {
        lines.push(`(over budget, omitted: ${memory.omitted.join(', ')})`);
      }
      if (projectMemory.omitted.length > 0) {
        lines.push(`(project over budget, omitted: ${projectMemory.omitted.join(', ')})`);
      }
      lines.push(
        'Usage: /remember <text> — save a global memory; /forget <name> — delete one (user scope first, then project).',
      );
      return { output: lines.join('\n') };
    },
  },
  {
    name: 'remember',
    description: 'Save a user memory (/remember <text>)',
    execute: async (args) => {
      const text = args.join(' ').trim();
      if (!text) return { output: 'Usage: /remember <text>' };
      const name = uniqueMemoryName(slugFromText(text));
      const { entry } = await saveMemory({ name, type: 'user', content: text });
      return { output: `Saved memory "${entry.name}".` };
    },
  },
  {
    name: 'search',
    description: 'Configure web search provider + key (tavily|brave)',
    // Intercepted by the REPL before command dispatch (like /models): the
    // setup runs an interactive provider → key → live-test flow.
    execute: () => ({
      output: 'Configuring web search…',
    }),
  },
  {
    name: 'commands',
    description: 'List custom commands (~/.transcode/commands, .transcode/commands, .claude/commands)',
    execute: async () => {
      const { discoverCustomCommands } = await import('./custom/commands.js');
      const sourceLabels = {
        user: '用户',
        project: '项目',
        'compat-user': '兼容·用户',
        'compat-project': '兼容·项目',
      } as const;
      const entries = await discoverCustomCommands(process.cwd());
      if (entries.length === 0) {
        return {
          output:
            '暂无自定义命令。放置 ~/.transcode/commands/<名>.md 或项目 .transcode/commands/<名>.md\n' +
            '(同时发现 ~/.claude/commands 与项目 .claude/commands;正文支持 $ARGUMENTS/$1..$N)',
        };
      }
      const lines = entries.map((entry) => {
        const flags = [
          sourceLabels[entry.source],
          entry.shadowedBy
            ? `被 ${sourceLabels[entry.shadowedBy as keyof typeof sourceLabels] ?? entry.shadowedBy} 来源遮蔽`
            : '',
          // A builtin always outranks a same-named command at dispatch —
          // the listing says so (acceptance: 内置赢,列表标注遮蔽).
          getCommands().some((builtin) => builtin.name === entry.name)
            ? '被内置命令遮蔽'
            : '',
        ]
          .filter(Boolean)
          .join(', ');
        const hint = entry.argumentHint ? ` <${entry.argumentHint}>` : '';
        return `/${entry.name}${hint} — ${flags}\n    ${entry.description.slice(0, 80)}`;
      });
      return { output: `Custom commands (${entries.length}):\n${lines.join('\n')}` };
    },
  },
  {
    name: 'mcp',
    description: 'List MCP servers, tools and status',
    execute: async () => {
      const { getMcpManager } = await import('./mcp/manager.js');
      const manager = getMcpManager();
      if (!manager) {
        return {
          output:
            '未配置 MCP 服务器。在 ~/.transcode.json 或 .transcode/mcp.json 里加 mcpServers。',
        };
      }
      const statuses = manager.statuses();
      if (statuses.length === 0) {
        return { output: 'MCP:三来源均未配置任何服务器。' };
      }
      const sourceLabel: Record<string, string> = { user: '用户', project: '项目', acp: 'ACP' };
      const lines = statuses.map((status) => {
        const head =
          `${status.name}(${sourceLabel[status.source] ?? status.source}·${status.transport}): ` +
          `${status.state}(${status.tools.length})${status.error ? ` — ${status.error}` : ''}`;
        return [head, ...status.tools.map((name) => `    ${name}`)].join('\n');
      });
      const problems = manager.problems();
      return { output: [...lines, ...(problems.length > 0 ? ['', ...problems] : [])].join('\n') };
    },
  },
  {
    name: 'skills',
    description: 'List skills, or install: /skills install <src> [--project]',
    execute: async (args) => {
      const { discoverSkills } = await import('./skills/skills.js');
      const { installSkill: install } = await import('./skills/install.js');

      if (args[0] === 'install') {
        const source = args.slice(1).find((arg) => !arg.startsWith('--'));
        if (!source) {
          return {
            output: '用法:/skills install <目录 | SKILL.md 路径 | git URL> [--project]\n默认装到 ~/.agents/skills(跨工具共享);--project 装到当前项目 .agents/skills。',
          };
        }
        const project = args.includes('--project');
        const outcomes = await install(source, { project });
        const lines = outcomes.map(
          (o) => `${o.ok ? '✓' : '✗'} ${o.name}${o.ok ? ` → ${o.to}` : `:${o.message}`}`,
        );
        return { output: lines.join('\n') };
      }

      const entries = await discoverSkills(process.cwd());
      if (entries.length === 0) {
        return {
          output:
            '暂无技能。/skills install <目录 | SKILL.md 路径 | git URL> [--project] 安装外部技能(默认装到 ~/.agents/skills,跨工具共享)。',
        };
      }
      const lines = entries.map((entry) => {
        const flags = [
          entry.source,
          // /skills 列表两侧都打印原始 source(自有来源亦然),保持一致;
          // sourceLabels 仅 /commands 列表(那里自有来源走标签)。
          entry.shadowedBy ? `被 ${entry.shadowedBy} 来源遮蔽` : '',
          entry.userInvocable ? '' : '(不可直调)',
          entry.modelInvocable ? '' : '(对模型隐藏)',
        ].filter(Boolean).join(', ');
        const hint = entry.argumentHint ? ` <${entry.argumentHint}>` : '';
        return `/${entry.name}${hint} — ${flags}\n    ${entry.description.slice(0, 80)}`;
      });
      return {
        output:
          `Skills (${entries.length}):\n${lines.join('\n')}` +
          '\n(/skills install <src> [--project] 安装外部技能,目标 ~/.agents/skills 共享)',
      };
    },
  },
  {
    name: 'forget',
    description: 'Delete a user memory (/forget <name>)',
    execute: async (args) => {
      const name = args[0]?.trim();
      if (!name) return { output: 'Usage: /forget <name>' };
      const removed = await deleteMemory(name);
      return removed
        ? { output: `Forgot ${name} (${removed} scope).` }
        : { output: `No memory named '${name}'.` };
    },
  },
  {
    name: 'mode',
    description: `Show or switch permission mode (${PERMISSION_MODES.join(' | ')})`,
    execute: (args) => {
      const target = args[0]?.toLowerCase();
      if (!target) {
        return {
          output:
            `Current permission mode: ${getPermissionMode()}\n` +
            `Usage: /mode <${PERMISSION_MODES.join('|')}> — ` +
            'ask prompts for mutating tools (read-only commands pass), ' +
            'plan stays read-only and ends each task with an implementation plan (PLAN READY), ' +
            'auto runs without confirmation, including risky operations; deny rules still apply.',
        };
      }
      const mode = parsePermissionMode(target);
      if (!mode) {
        return { output: `Unknown mode: ${target}. Valid modes: ${PERMISSION_MODES.join(', ')}` };
      }
      setPermissionMode(mode);
      // Silent switch: the REPL's mode indicator is the feedback. An empty
      // output lands no transcript entry (same contract as /clear).
      return { output: '' };
    },
  },
  {
    name: 'permissions',
    description: 'Show permission rules; "clear" forgets those of this session',
    execute: (args) => {
      if (args[0]?.toLowerCase() === 'clear') {
        const count = clearSessionRules();
        return {
          output: count > 0 ? `已清空本会话记下的 ${count} 条规则。` : '本会话没有记下任何规则。',
        };
      }
      return {
        output: renderPermissionRules(getPermissionMode(), loadPermissionRules(AGENT_TOOL_NAMES), getSessionRules()),
      };
    },
  },
  {
    name: 'new',
    description: 'Start a new conversation',
    // Intercepted by the REPL (needs messagesRef/toolSession state).
    execute: () => ({ output: 'Starting a new conversation…' }),
  },
  {
    name: 'sessions',
    description: 'List/search saved conversations (optionally by keyword)',
    // Intercepted by the REPL.
    execute: () => ({ output: 'Listing conversations…' }),
  },
  {
    name: 'resume',
    description: 'Resume a saved conversation (/resume <序号|id|标题片段> [N])',
    // Intercepted by the REPL.
    execute: () => ({ output: 'Resuming…' }),
  },
  {
    name: 'compact',
    description: '无参查看上下文预算;/compact <N> 手动压缩(保留最近 N 轮,默认 1)',
    // Intercepted by the REPL.
    execute: () => ({ output: 'Compacting…' }),
  },
  {
    name: 'undo',
    description: '回滚最近一轮的文件改动,连续使用逐轮回退;/undo confirm 覆盖手工修改',
    // Intercepted by the REPL (needs conversation + snapshot state).
    execute: () => ({ output: 'Undoing…' }),
  },
  {
    name: 'cd',
    description: '切换工作目录(/cd <path>);对话与分析结论保留,新目录接管工具与系统提示',
    // Intercepted by the REPL (needs toolSession + messages + banner state).
    execute: () => ({ output: 'Changing directory…' }),
  },
  {
    name: 'route',
    description: 'Show or set role→model routing (analysis/design/vision/…)',
    execute: (args) => {
      if (args.length === 0) {
        const routing = getRouting();
        const lines = Object.entries(routing).map(([role, profile]) => {
          const resolved = resolveRole(role);
          return `  ${role.padEnd(10)} → ${profile}${resolved ? ` (${resolved.model})` : ' ⚠ 未解析'}`;
        });
        return {
          output:
            `Role routing:\n${lines.length ? lines.join('\n') : '  (none)'}\n` +
            'Usage: /route <role> <profile|-> — e.g. /route analysis glmc ; "-" removes the role',
        };
      }
      const [role, profile] = args;
      if (!role || !profile) {
        return { output: 'Usage: /route <role> <profile|->' };
      }
      try {
        setRouting(role, profile);
        return {
          output:
            profile === '-'
              ? `Role "${role}" removed.`
              : `Role "${role}" → ${profile}`,
        };
      } catch (error) {
        return { output: (error as Error).message };
      }
    },
  },
  {
    name: 'clear',
    description: 'Clear the screen (the conversation goes on)',
    // Intercepted by the REPL, which resets the conversation, clears the
    // screen and prints the banner again. Registering it is all this does.
    execute: () => ({ output: '' }),
  },
  {
    name: 'exit',
    description: 'Exit Trans Code',
    execute: () => ({ output: 'Goodbye!', exit: true }),
  },
];

/** Dispatch wrapper: a throwing command becomes an error message, never an unhandled rejection. */
export async function executeCommand(
  command: Command,
  args: string[],
  ctx: CommandContext,
): Promise<CommandResult> {
  try {
    return await command.execute(args, ctx);
  } catch (error) {
    return { output: `Command failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function getCommands(): Command[] {
  return commands;
}

export function findCommand(name: string): Command | undefined {
  return commands.find(c => c.name === name);
}

/** Resolve a user-invocable skill by invocation name (slash direct-call path). */
export async function resolveSkillCommand(
  cwd: string,
  name: string,
): Promise<import('./skills/skills.js').SkillEntry | undefined> {
  const { discoverSkills } = await import('./skills/skills.js');
  const entries = await discoverSkills(cwd);
  const entry = entries.find((item) => item.name === name && !item.shadowedBy);
  if (!entry || !entry.userInvocable) return undefined;
  return entry;
}

/** Resolve a custom command by invocation name (slash direct-call path, after builtins). */
export async function resolveCustomCommand(
  cwd: string,
  name: string,
): Promise<import('./custom/commands.js').CustomCommandEntry | undefined> {
  const { discoverCustomCommands } = await import('./custom/commands.js');
  const entries = await discoverCustomCommands(cwd);
  return entries.find((item) => item.name === name && !item.shadowedBy);
}
