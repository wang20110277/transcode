import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  executeCommand,
  findCommand,
  getCommands,
  resolveCustomCommand,
  resolveSkillCommand,
  type Command,
} from './commands.js';
import { getPermissionMode, resetPermissionMode, setPermissionMode } from './agent/permission.js';

afterEach(() => {
  setPermissionMode('ask');
  resetPermissionMode();
});

describe('init command registration', () => {
  test('is registered so /help lists it', () => {
    const init = findCommand('init');
    expect(init).toBeDefined();
    expect(init?.description.length).toBeGreaterThan(0);
  });

  test('undo is registered — the 0.22.0 handler shipped without a list entry', () => {
    // /undo executes via a REPL intercept, so a missing registry entry only
    // hides it from the popup, /help and /commands — which is exactly how
    // the gap went unnoticed. It must stay listed.
    const undo = findCommand('undo');
    expect(undo).toBeDefined();
    expect(undo?.description.length).toBeGreaterThan(0);
  });

  test('getCommands exposes it alongside the others', () => {
    const names = getCommands().map((command) => command.name);
    expect(names).toContain('init');
    expect(names).toContain('help');
    expect(names).toContain('exit');
  });
});

describe('mode command', () => {
  test('is registered', () => {
    const mode = findCommand('mode');
    expect(mode).toBeDefined();
  });

  test('bare /mode names every mode and says what plan does', async () => {
    const mode = findCommand('mode')!;
    const result = await mode.execute([], { modelId: 'deepseek', setModelId: () => {} });
    expect(result.output).toContain('/mode <auto|ask|plan>');
    expect(result.output).not.toContain('readonly');
    expect(mode.description).not.toContain('readonly');
    expect(result.output).toMatch(/plan[^,]*implementation plan/);
    // /help prints the description: plan belongs in the list there too.
    expect(mode.description).toContain('plan');
  });

  test('/mode <x> switches the runtime mode silently (empty output lands nothing in the transcript)', async () => {
    const mode = findCommand('mode')!;
    const ctx = { modelId: 'deepseek', setModelId: () => {} };
    const first = await mode.execute(['auto'], ctx);
    expect(getPermissionMode()).toBe('auto');
    expect(first.output).toBe('');

    const result = await mode.execute(['readonly'], ctx);
    expect(getPermissionMode()).toBe('plan'); // Legacy spelling is not a fourth mode.
    // The REPL only lands a history entry for non-empty output; the mode
    // indicator under the input box is the sole feedback for a switch.
    expect(result.output).toBe('');
  });

  test('/mode bogus reports the valid modes without switching', async () => {
    const mode = findCommand('mode')!;
    setPermissionMode('ask');
    const result = await mode.execute(['bogus'], { modelId: 'deepseek', setModelId: () => {} });
    expect(result.output).toContain('Unknown mode');
    expect(getPermissionMode()).toBe('ask');
  });
});

describe('memory commands', () => {
  const ctx = { modelId: 'deepseek', setModelId: () => {} };

  async function withMemoryRoot(run: () => Promise<void>): Promise<void> {
    const { mkdtempSync, promises: fs, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = mkdtempSync(path.join(tmpdir(), 'transcode-memory-cmd-'));
    process.env.TRANSCODE_USER_DIR = root;
    try {
      await run();
    } finally {
      delete process.env.TRANSCODE_USER_DIR;
      rmSync(root, { recursive: true, force: true });
      void fs;
    }
  }

  test('/memory:有记忆 → 列索引行 + 根路径 + 提示;空态 → "No memories yet" 引导 /remember', async () => {
    await withMemoryRoot(async () => {
      const { saveMemory } = await import('./agent/memory.js');
      await saveMemory({ name: 'pref-editor', type: 'user', content: 'Vim everywhere.', description: '编辑器偏好' });

      const memory = findCommand('memory')!;
      const result = await memory.execute([], ctx);
      expect(result.output).toContain('pref-editor');
      expect(result.output).toContain('编辑器偏好');
      expect(result.output).toContain('/remember');
      expect(result.output).toContain('/forget');
    });

    await withMemoryRoot(async () => {
      const memory = findCommand('memory')!;
      const empty = await memory.execute([], ctx);
      expect(empty.output).toContain('No memories yet');
      expect(empty.output).toContain('/remember');
    });
  });

  test('/remember 一段话 → 存为 type=user,content=原文,输出确认与 name;同名冲突加 -2 后缀;纯中文取名前 8 字符', async () => {
    await withMemoryRoot(async () => {
      const { loadUserMemory, saveMemory } = await import('./agent/memory.js');
      const remember = findCommand('remember')!;

      const result = await remember.execute(['prefer', 'bun', 'over', 'node'], ctx);
      expect(result.output).toContain('prefer-bun-over-node');
      const saved = await loadUserMemory();
      expect(saved.entries[0]).toMatchObject({
        name: 'prefer-bun-over-node',
        type: 'user',
        content: 'prefer bun over node',
      });

      await saveMemory({ name: 'prefer-bun-over-node', type: 'user', content: '占位' });
      const clash = await remember.execute(['prefer', 'bun', 'over', 'node', 'now'], ctx);
      expect(clash.output).toContain('prefer-bun-over-node-2');

      const cjk = await remember.execute(['中文偏好测试'], ctx);
      expect(cjk.output).toContain('中文偏好测试');
      const after = await loadUserMemory();
      expect(after.entries.some((e) => e.name === '中文偏好测试' && e.content === '中文偏好测试')).toBe(true);
    });
  });

  test('/memory 列两作用域与各自 root', async () => {
    await withMemoryRoot(async () => {
      const { saveMemory, projectMemoryDir } = await import('./agent/memory.js');
      await saveMemory({ name: 'global-fact', type: 'user', content: 'u', description: '全局事实' });
      await saveMemory({ name: 'repo-fact', type: 'project', content: 'p', description: '项目事实' });

      const memory = findCommand('memory')!;
      const result = await memory.execute([], ctx);
      expect(result.output).toContain('global-fact');
      expect(result.output).toContain('repo-fact');
      expect(result.output).toContain(projectMemoryDir(process.cwd()));
      expect(result.output).toContain('Project memories');
    });
  });

  test('/forget 默认先删 user 侧并报作用域;两侧同名先删 user', async () => {
    await withMemoryRoot(async () => {
      const { saveMemory } = await import('./agent/memory.js');
      await saveMemory({ name: 'both-sides', type: 'user', content: 'u', description: 'd' });
      await saveMemory({ name: 'both-sides', type: 'project', content: 'p', description: 'd' });

      const forget = findCommand('forget')!;
      const a = await forget.execute(['both-sides'], ctx);
      expect(a.output).toContain('Forgot both-sides (user scope)');
      const b = await forget.execute(['both-sides'], ctx);
      expect(b.output).toContain('Forgot both-sides (project scope)');
      const c = await forget.execute(['both-sides'], ctx);
      expect(c.output).toContain('No memory named');
    });
  });

  test('/forget 命中 → "Forgot <name>.";未命中 → "No memory named"', async () => {
    await withMemoryRoot(async () => {
      const { saveMemory } = await import('./agent/memory.js');
      await saveMemory({ name: 'drop-me', type: 'user', content: 'x', description: 'd' });

      const forget = findCommand('forget')!;
      const hit = await forget.execute(['drop-me'], ctx);
      expect(hit.output).toContain('Forgot drop-me (user scope)');

      const miss = await forget.execute(['no-such'], ctx);
      expect(miss.output).toContain('No memory named');
    });
  });
});

describe('executeCommand error containment', () => {
  test('命令 execute 抛异常 → 返回错误文案而非向上抛', async () => {
    const boom: Command = {
      name: 'boom',
      description: 'throws',
      execute: () => {
        throw new Error('EACCES: permission denied');
      },
    };
    const result = await executeCommand(boom, [], { modelId: 'deepseek', setModelId: () => {} });
    expect(result.output).toContain('Command failed');
    expect(result.output).toContain('EACCES');
  });
});

describe('search command registration', () => {
  test('is registered so /help lists it', () => {
    const search = findCommand('search');
    expect(search).toBeDefined();
    expect(search?.description.length).toBeGreaterThan(0);
    expect(getCommands().map((c) => c.name)).toContain('search');
  });
});

describe('compact command description', () => {
  test('无参查看语义在桩文案中可发现', () => {
    const compact = findCommand('compact');
    expect(compact?.description).toContain('查看上下文预算');
  });
});

describe('技能命令面', () => {
  test('resolveSkillCommand 命中/未命中', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const home = mkdtempSync(path.join(os.tmpdir(), 'tc-skillcmd-'));
    const userDir = path.join(home, 'skills');
    mkdirSync(path.join(userDir, 'cmdskill'), { recursive: true });
    writeFileSync(path.join(userDir, 'cmdskill', 'SKILL.md'), '---\ndescription: d\n---\nbody');
    process.env.TRANSCODE_SKILLS_HOME = userDir;
    try {
      const { resolveSkillCommand } = await import('./commands.js');
      expect((await resolveSkillCommand(process.cwd(), 'cmdskill'))?.name).toBe('cmdskill');
      expect(await resolveSkillCommand(process.cwd(), 'nope')).toBeUndefined();
    } finally {
      delete process.env.TRANSCODE_SKILLS_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('/skills 输出来源与遮蔽', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const home = mkdtempSync(path.join(os.tmpdir(), 'tc-skillcmd2-'));
    const userDir = path.join(home, 'skills');
    mkdirSync(path.join(userDir, 'top'), { recursive: true });
    writeFileSync(path.join(userDir, 'top', 'SKILL.md'), '---\ndescription: user-level one\n---\nbody');
    process.env.TRANSCODE_SKILLS_HOME = userDir;
    try {
      const { executeCommand, findCommand } = await import('./commands.js');
      const cmd = findCommand('skills');
      expect(cmd).toBeTruthy();
      const result = await executeCommand(cmd!, [], { modelId: 'glmc', setModelId: () => {} });
      expect(result.output).toContain('top');
      expect(result.output).toContain('user');
    } finally {
      delete process.env.TRANSCODE_SKILLS_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('/skills install 子命令', () => {
  test('安装 fixture 并逐项输出;缺参给用法;/skills 尾部有提示', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const sandbox = mkdtempSync(path.join(os.tmpdir(), 'tc-cmdinstall-'));
    const agentsHome = path.join(sandbox, 'agents');
    process.env.TRANSCODE_AGENTS_HOME = path.join(agentsHome, '.agents', 'skills');
    const src = path.join(sandbox, 'cmd-skill');
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, 'SKILL.md'), '---\ndescription: via command\n---\nbody');
    try {
      const { executeCommand, findCommand } = await import('./commands.js');
      const ctx = { modelId: 'glmc', setModelId: () => {} };
      const installCmd = findCommand('skills');
      const result = await executeCommand(installCmd!, ['install', src], ctx);
      expect(result.output).toContain('cmd-skill');
      expect(result.output).toContain(agentsHome);

      const noArgs = await executeCommand(installCmd!, ['install'], ctx);
      expect(noArgs.output).toContain('用法');

      const listing = await executeCommand(installCmd!, [], ctx);
      expect(listing.output).toContain('/skills install');
    } finally {
      delete process.env.TRANSCODE_AGENTS_HOME;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe('commands command', () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'tc-commands-cmd-'));
    workspace = mkdtempSync(path.join(tmpdir(), 'tc-commands-ws-'));
    process.env.TRANSCODE_COMMANDS_HOME = path.join(home, 'commands');
    mkdirSync(process.env.TRANSCODE_COMMANDS_HOME, { recursive: true });
    process.env.TRANSCODE_CLAUDE_COMMANDS_HOME = path.join(home, 'claude-commands');
    mkdirSync(process.env.TRANSCODE_CLAUDE_COMMANDS_HOME, { recursive: true });
    process.env.TRANSCODE_SKILLS_HOME = path.join(home, 'skills');
    mkdirSync(process.env.TRANSCODE_SKILLS_HOME, { recursive: true });
    process.env.TRANSCODE_AGENTS_HOME = path.join(home, 'agents-empty');
    mkdirSync(process.env.TRANSCODE_AGENTS_HOME, { recursive: true });
    process.env.TRANSCODE_CLAUDE_HOME = path.join(home, 'claude-empty');
    mkdirSync(process.env.TRANSCODE_CLAUDE_HOME, { recursive: true });
    process.env.TRANSCODE_CODEX_HOME = path.join(home, 'codex-empty');
    mkdirSync(process.env.TRANSCODE_CODEX_HOME, { recursive: true });
  });
  afterEach(() => {
    delete process.env.TRANSCODE_COMMANDS_HOME;
    delete process.env.TRANSCODE_CLAUDE_COMMANDS_HOME;
    delete process.env.TRANSCODE_SKILLS_HOME;
    delete process.env.TRANSCODE_AGENTS_HOME;
    delete process.env.TRANSCODE_CLAUDE_HOME;
    delete process.env.TRANSCODE_CODEX_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  test('列表含名称/来源/遮蔽标注,description 截 80', async () => {
    const cmd = findCommand('commands')!;
    writeFileSync(
      path.join(process.env.TRANSCODE_COMMANDS_HOME!, 'review.md'),
      '---\nargument-hint: target\ndescription: 审查改动\n---\nbody',
    );
    writeFileSync(
      path.join(process.env.TRANSCODE_CLAUDE_COMMANDS_HOME!, 'deploy.md'),
      `---\ndescription: ${'部'.repeat(100)}\n---\nbody`,
    );
    mkdirSync(path.join(workspace, '.transcode', 'commands'), { recursive: true });
    writeFileSync(
      path.join(workspace, '.transcode', 'commands', 'review.md'),
      '---\ndescription: 项目级同名\n---\nbody',
    );
    const prevCwd = process.cwd();
    process.chdir(workspace);
    try {
      const result = await cmd.execute([], { modelId: 'glmc', setModelId: () => {} });
      expect(result.output).toContain('/review <target>');
      expect(result.output).toContain('用户');
      expect(result.output).toContain('审查改动');
      expect(result.output).toContain('兼容·用户');
      expect(result.output).toContain('部'.repeat(80));
      expect(result.output).not.toContain('部'.repeat(81));
      expect(result.output).toContain('遮蔽');
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('与内置同名的命令在列表标注被内置遮蔽', async () => {
    const cmd = findCommand('commands')!;
    writeFileSync(
      path.join(process.env.TRANSCODE_COMMANDS_HOME!, 'route.md'),
      '---\ndescription: 想覆盖内置 /route\n---\nbody',
    );
    const result = await cmd.execute([], { modelId: 'glmc', setModelId: () => {} });
    expect(result.output).toContain('/route');
    expect(result.output).toContain('被内置命令遮蔽');
  });

  test('零命令 → 空态指引含放置路径', async () => {
    const cmd = findCommand('commands')!;
    const result = await cmd.execute([], { modelId: 'glmc', setModelId: () => {} });
    expect(result.output).toContain('~/.transcode/commands');
    expect(result.output).toContain('.transcode/commands');
    expect(result.output).toContain('.claude/commands');
  });

  test('同名碰撞:命令与技能解析各自返回,内置遮蔽提示路径存在', async () => {
    writeFileSync(
      path.join(process.env.TRANSCODE_COMMANDS_HOME!, 'review.md'),
      '---\ndescription: 命令版\n---\n命令正文',
    );
    const skillDir = path.join(process.env.TRANSCODE_SKILLS_HOME!, 'review');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), '---\ndescription: 技能版\n---\n技能正文');
    const custom = await resolveCustomCommand(workspace, 'review');
    const skill = await resolveSkillCommand(workspace, 'review');
    expect(custom?.description).toBe('命令版');
    expect(skill?.description).toBe('技能版');
    expect(findCommand('review')).toBeUndefined();
    expect(findCommand('commands')).toBeDefined();
  });
});

describe('mcp command', () => {
  const ctx = { modelId: 'deepseek', setModelId: () => {} };

  afterEach(async () => {
    const { setMcpManager } = await import('./mcp/manager.js');
    setMcpManager(undefined);
  });

  test('is registered so /help lists it', () => {
    expect(findCommand('mcp')).toBeDefined();
  });

  test('无 manager → 配置位置提示', async () => {
    const mcp = findCommand('mcp')!;
    const result = await mcp.execute([], ctx);
    expect(result.output).toContain('~/.transcode.json');
    expect(result.output).toContain('.transcode/mcp.json');
  });

  test('有 manager → 服务器行、状态、工具名;problems 收尾', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const { McpManager, setMcpManager } = await import('./mcp/manager.js');

    const server = new Server({ name: 'mem', version: '0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(
      ListToolsRequestSchema,
      async () => ({ tools: [{ name: 'echo', description: 'x', inputSchema: { type: 'object', properties: {} } }] }) as never,
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);

    const manager = await McpManager.connect(
      [
        { name: 'mysrv', source: 'user', transport: 'stdio', command: 'x' },
        { name: 'deadsrv', source: 'project', transport: 'stdio', command: 'x' },
      ],
      {
        connectTimeoutMs: 100,
        transportFor: (s) => {
          if (s.name === 'mysrv') return clientT;
          throw new Error('spawn failed');
        },
      },
    );
    setMcpManager(manager);

    const mcp = findCommand('mcp')!;
    const result = await mcp.execute([], ctx);
    expect(result.output).toContain('mysrv');
    expect(result.output).toContain('connected');
    expect(result.output).toContain('mcp__mysrv__echo');
    expect(result.output).toContain('deadsrv');
    expect(result.output).toContain('failed');
    expect(result.output).toContain('spawn failed');
    await manager.close();
  });
});
