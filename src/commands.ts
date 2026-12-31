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
import {
  listRemotes,
  REMOTE_AUTH,
  normalizeRemote,
  parseTargetSpec,
  removeRemote,
  resolveLocalKeyPath,
  upsertRemote,
  type RemotePermission,
  type RemoteServerConfig,
} from './remote/config.js';
import { getRemoteManager } from './remote/manager.js';

export interface CommandContext {
  /** Registry id (deepseek) or provider:model spec (deepseek:deepseek-reasoner). */
  modelId: string;
  setModelId: (id: string) => void;
  promptSshPassword?: (label: string) => Promise<string | null>;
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
    description: '查看或切换工作目录(/cd [路径])，支持 Tab 补全；已连接时操作远程主目标，否则操作本地',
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
    name: 'remote',
    description: '远程服务器管理：输入 /remote 加空格逐步补全',
    execute: async (args, ctx) => {
      const manager = getRemoteManager();
      const sub = args[0]?.toLowerCase();

      const usage = () => ({
        output: [
          '远程服务器管理(V1.5: SSH 直连,多服务器并发,远程零安装):',
          '  /remote 或 /remote help          — 显示本帮助；输入 /remote 加空格，↑↓ 选择，Tab/Enter 补全',
          '  /remote list                     — 列出已配置的服务器',
          '  /remote add <id> user@host[:port] — 添加服务器（可选 --cwd、--env、--permission）',
          '  /remote connect <id>             — 连接(成为主目标;可多台同时连接)',
          '  /remote connect <id> --cwd /opt  — 连接并指定远程工作目录',
          '  /cd [路径]                       — 查看或切换主目标的当前目录，Tab 补全，不修改默认目录',
          '  /remote switch <id>              — 切换主目标(不带 target 的工具调用落点)',
          '  /remote disconnect [id]          — 断开指定/主目标连接',
          '  /remote status                   — 查看所有连接与主目标',
          '  /remote remove <id>              — 删除服务器配置',
          '  /remote edit <id> <字段> <值>     — 修改配置(字段: cwd|permission|environment|keyPath|auth)',
          '',
          '多服务器:连接多台后,工具调用传 target:"<id>" 指定服务器;省略则作用于主目标。',
          '认证:新增默认使用密码，已有配置不变。add / connect 可选 --password、--key <本地私钥路径> 或 --agent（connect 仅本次）。',
          '--key 后可用 Tab 逐级补全本地目录和文件，例如 ~/.ssh/id_ed25519。',
          '也可用 --auth password|key|agent（key 需配合 --key）。连接时隐藏输入，不保存密码；非交互模式使用 TRANSCODE_SSH_PASSWORD。',
          '权限策略(read-only/confirm-write/auto)在工具层强制执行,不依赖模型自觉。',
        ].join('\n'),
      });

      if (!sub || sub === 'help') return usage();

      if (sub === 'list') {
        const remotes = listRemotes();
        if (remotes.length === 0) {
          return {
            output:
              '暂无远程服务器配置。添加:/remote add <id> user@host[:port]\n' +
              '示例:/remote add aliyun root@182.92.151.228',
          };
        }
        const current = manager.currentConfig?.id;
        const lines = remotes.map((r) => {
          const flags = [
            r.id === current ? '● 当前' : '',
            r.environment ?? '',
            `auth=${r.auth.type}`,
            `permission=${r.permission ?? 'confirm-write'}`,
          ].filter(Boolean);
          return `  ${r.id.padEnd(12)} ${r.username}@${r.host}:${r.port}  ${flags.join(' · ')}`;
        });
        return { output: `远程服务器 (${remotes.length}):\n${lines.join('\n')}` };
      }

      // A missing method means password on add, but must NOT override a saved
      // key/agent on connect. Never treat a missing flag value as a new method.
      let auth: RemoteServerConfig['auth'] | undefined;
      const options = new Map<string, string>();
      if (sub === 'add' || sub === 'connect') {
        const allowed = ['--password', '--key', '--agent', '--auth', '--cwd'];
        if (sub === 'add') allowed.push('--env', '--permission');
        for (let i = sub === 'add' ? 3 : 2; i < args.length; i++) {
          const flag = args[i]!;
          if (!allowed.includes(flag)) return { output: `可用选项: ${allowed.join(' ')}。密码请在连接时输入。` };
          if (options.has(flag)) return { output: `重复选项: ${flag}` };
          const value = flag === '--password' || flag === '--agent' ? 'true' : args[++i];
          if (!value || value.startsWith('--')) return { output: `请在 ${flag} 后指定${flag === '--key' ? '本地私钥路径' : '参数值'}。` };
          options.set(flag, value);
        }
        const method = options.get('--auth');
        if (method && !REMOTE_AUTH.some(name => name === method)) {
          return { output: `--auth 取值: ${REMOTE_AUTH.join(' | ')}` };
        }
        const methods = REMOTE_AUTH.filter(name => method === name || options.has(`--${name}`));
        if (methods.length > 1) return { output: '密码、私钥和 SSH Agent 只能选择一种认证方式。' };
        const type = methods[0];
        if (type === 'key') {
          const keyPath = options.get('--key');
          if (!keyPath) return { output: '私钥认证需要 --key <本地私钥路径>。' };
          auth = { type, keyPath: resolveLocalKeyPath(keyPath) };
        } else if (type) {
          auth = { type };
        }
      }

      if (sub === 'add') {
        const id = args[1];
        const target = args[2];
        if (!id || !target) {
          return {
            output:
              '用法:/remote add <id> <user@host[:port]> [--password | --key <私钥路径> | --agent] [--cwd <目录>] [--env production|staging|development] [--permission read-only|confirm-write|auto]\n' +
              '示例:/remote add aliyun root@182.92.151.228',
          };
        }
        if (listRemotes().some((r) => r.id === id)) {
          return { output: `已存在同名配置 "${id}",换一个 id 或先 /remote remove ${id}。` };
        }
        const parsed = parseTargetSpec(target);
        const cwd = options.get('--cwd');
        const env = options.get('--env');
        const permission = options.get('--permission');
        if (env && !['development', 'staging', 'production'].includes(env)) {
          return { output: '--env 取值: development | staging | production' };
        }
        if (permission && !['read-only', 'confirm-write', 'auto'].includes(permission)) {
          return { output: '--permission 取值: read-only | confirm-write | auto' };
        }
        const config = normalizeRemote({
          id,
          host: parsed.host,
          port: parsed.port,
          username: parsed.username ?? process.env.USER ?? 'root',
          auth,
          ...(cwd ? { cwd } : {}),
          ...(env ? { environment: env as RemoteServerConfig['environment'] } : {}),
          ...(permission ? { permission: permission as RemotePermission } : {}),
        });
        upsertRemote(config);
        return {
          output:
            `已保存 ${config.id} → ${config.username}@${config.host}:${config.port} (auth=${config.auth.type}, permission=${config.permission})\n` +
            `连接:/remote connect ${config.id}`,
        };
      }

      if (sub === 'connect') {
        const id = args[1];
        if (!id) {
          const remotes = listRemotes();
          if (remotes.length === 0) return { output: '暂无配置。先 /remote add <id> user@host[:port]' };
          return {
            output:
              `用法:/remote connect <id> [--password | --key <私钥路径> | --agent] [--cwd <目录>]\n可选: ${remotes.map((r) => r.id).join(', ')}`,
          };
        }
        const cwdOverride = options.get('--cwd');
        try {
          const conn = await manager.connectById(id, {
            ...(cwdOverride ? { cwd: cwdOverride } : {}),
            ...(auth ? { auth } : {}),
          }, ctx.promptSshPassword);
          const others = manager.sessionIds.filter((sid) => sid !== id);
          return {
            output:
              `✓ 已连接 ${conn.label} (主目标)\n` +
              `  环境: ${conn.environment ?? 'unspecified'}\n` +
              `  权限: ${conn.permission}\n` +
              `  工作目录: ${conn.workingDirectory}\n` +
              (others.length > 0
                ? `  其他已连接: ${others.join(', ')} — 工具传 target:"<id>" 可跨服务器操作\n`
                : '') +
              'bash/read_file/write_file/edit_file/glob/grep 现在都作用于远程服务器;' +
              '/remote disconnect 回到本地,/remote switch <id> 切换主目标。',
          };
        } catch (error) {
          const message = (error as Error).message;
          if (message === '已取消 SSH 连接') return { output: message };
          if (message.includes('All configured authentication methods failed')) {
            const method = auth?.type ?? listRemotes().find(r => r.id === id)?.auth.type;
            return { output: `✗ SSH 认证失败 (${method})。` + (method === 'password'
              ? '请检查用户名、密码及服务器是否允许密码登录。'
              : `如需密码登录，请用 /remote connect ${id} --password`) };
          }
          return { output: `✗ 连接失败: ${message}` };
        }
      }

      if (sub === 'disconnect') {
        const id = args[1];
        if (!manager.active) return { output: '当前没有活跃的远程连接。' };
        if (id && !manager.session(id)) return { output: `未连接 "${id}"。已连接: ${manager.sessionIds.join(', ')}` };
        const targetId = id ?? manager.sessionIds[0]!;
        const label = manager.session(targetId)!.label;
        manager.disconnect(targetId);
        const remaining = manager.sessionIds;
        return {
          output:
            `✓ 已断开 ${label}\n` +
            (remaining.length > 0
              ? `剩余连接: ${remaining.join(', ')}(主目标: ${remaining[0]})`
              : '已回到本地执行环境。'),
        };
      }

      if (sub === 'switch') {
        const id = args[1];
        if (!manager.active) return { output: '当前没有活跃的远程连接。' };
        if (!id) {
          return {
            output:
              `用法:/remote switch <id>\n已连接: ${manager.sessionIds.join(', ')}\n` +
              `当前主目标: ${manager.sessionIds[0]}`,
          };
        }
        try {
          manager.switchTo(id);
          const conn = manager.session(id)!;
          return {
            output:
              `✓ 主目标切换为 ${id} (${conn.label})\n` +
              `  工作目录: ${conn.workingDirectory}\n` +
              '不带 target 的工具调用现在作用于该服务器。',
          };
        } catch (error) {
          return { output: (error as Error).message };
        }
      }

      if (sub === 'status') {
        const status = manager.status();
        if (!status.active) {
          return { output: '当前环境: LOCAL(本地)。用 /remote list 查看可连接的服务器。' };
        }
        const lines: string[] = [`当前环境: REMOTE(已连接 ${status.ids!.length} 台)`];
        for (const sid of status.ids!) {
          const conn = manager.session(sid)!;
          const config = manager.configOf(sid);
          const isPrimary = sid === status.id;
          lines.push(
            `  ${isPrimary ? '●' : '○'} ${sid} — ${conn.label}` +
              `${isPrimary ? ' (主目标)' : ''}\n` +
              `    环境: ${config?.environment ?? 'unspecified'} · 权限: ${conn.permission} · 目录: ${conn.workingDirectory}`,
          );
        }
        lines.push('不带 target 的工具调用作用于主目标;跨服务器操作传 target:"<id>"。');
        return { output: lines.join('\n') };
      }

      if (sub === 'remove') {
        const id = args[1];
        if (!id) return { output: '用法:/remote remove <id>' };
        if (manager.session(id)) manager.disconnect(id);
        const removed = removeRemote(id);
        return removed
          ? { output: `已删除 ${id}。` }
          : { output: `未找到配置 "${id}"。` };
      }

      if (sub === 'edit') {
        const id = args[1];
        const field = args[2]?.toLowerCase();
        const value = args.slice(3).join(' ').trim();
        if (!id || !field) {
          return { output: '用法:/remote edit <id> <cwd|permission|environment|keyPath|auth> <值>' };
        }
        const existing = listRemotes().find((r) => r.id === id);
        if (!existing) return { output: `未找到配置 "${id}"。` };
        const updated: RemoteServerConfig = { ...existing };
        switch (field) {
          case 'cwd':
            updated.cwd = value || undefined;
            break;
          case 'permission':
            if (!['read-only', 'confirm-write', 'auto'].includes(value)) {
              return { output: 'permission 取值: read-only | confirm-write | auto' };
            }
            updated.permission = value as RemotePermission;
            break;
          case 'environment':
            if (!['production', 'staging', 'development'].includes(value)) {
              return { output: 'environment 取值: production | staging | development' };
            }
            updated.environment = value as RemoteServerConfig['environment'];
            break;
          case 'keypath':
            if (!value) return { output: 'keyPath 不能为空。' };
            updated.auth = { type: 'key', keyPath: resolveLocalKeyPath(value) };
            break;
          case 'auth':
            if (!REMOTE_AUTH.some(name => name === value)) {
              return { output: `auth 取值: ${REMOTE_AUTH.join(' | ')}` };
            }
            if (value === 'key' && !existing.auth.keyPath) {
              return { output: `请先指定私钥：/remote edit ${id} keyPath <本地私钥路径>（同时切换到 key）` };
            }
            updated.auth = { ...existing.auth, type: value as typeof REMOTE_AUTH[number] };
            break;
          default:
            return { output: `未知字段 "${field}"。支持: cwd | permission | environment | keyPath | auth` };
        }
        upsertRemote(updated);
        // Live session picks up the new policy immediately.
        if (manager.session(id)) manager.disconnect(id);
        return { output: `已更新 ${id}.${field} = ${value || '(清除)'}。若已连接,请重新 /remote connect ${id}。` };
      }

      return usage();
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
