import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMcpCommand } from './cli.js';

let configDir: string;
let projectDir: string;
const configPath = (): string => path.join(configDir, 'config.json');
const projectFile = (): string => path.join(projectDir, '.transcode', 'mcp.json');

const userConfig = (): Record<string, unknown> => JSON.parse(readFileSync(configPath(), 'utf8'));
const readProject = (): Record<string, unknown> =>
  existsSync(projectFile()) ? JSON.parse(readFileSync(projectFile(), 'utf8')) : {};

beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'mcp-cli-cfg-'));
  projectDir = mkdtempSync(path.join(tmpdir(), 'mcp-cli-proj-'));
  process.env.TRANSCODE_CONFIG_PATH = configPath();
  writeFileSync(configPath(), JSON.stringify({ apiKeys: { glmc: 'k' } }));
});

afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe('mcp add', () => {
  test('带 -- 分隔:args 原样,既有键保留,输出注明生效时机', async () => {
    const result = await runMcpCommand(['add', 'cg', '--', 'codegraph', 'serve', '--mcp']);
    expect(result.exitCode).toBe(0);
    const servers = (userConfig().mcpServers ?? {}) as Record<string, unknown>;
    expect(servers.cg).toEqual({ command: 'codegraph', args: ['serve', '--mcp'] });
    expect(userConfig().apiKeys).toEqual({ glmc: 'k' });
    expect(result.output).toContain('下次会话启动');
  });

  test('无 -- 分隔:命令词后的 flag 形 token 原样进 args', async () => {
    const result = await runMcpCommand(['add', 'cg', 'codegraph', 'serve', '--mcp']);
    expect(result.exitCode).toBe(0);
    const servers = (userConfig().mcpServers ?? {}) as Record<string, unknown>;
    expect(servers.cg).toEqual({ command: 'codegraph', args: ['serve', '--mcp'] });
  });

  test('http 形:url/headers/timeout', async () => {
    const result = await runMcpCommand([
      'add', 'web', '--url', 'http://x:8080/mcp', '--header', 'A=b', '--timeout', '5000',
    ]);
    expect(result.exitCode).toBe(0);
    const servers = (userConfig().mcpServers ?? {}) as Record<string, unknown>;
    expect(servers.web).toEqual({ url: 'http://x:8080/mcp', headers: { A: 'b' }, timeout: 5000 });
  });

  test('--scope project 写 .transcode/mcp.json,user 配置不动', async () => {
    const result = await runMcpCommand(
      ['add', 'px', '--scope', 'project', '--env', 'K=V', '--', 'node', 'x.js'],
      { cwd: projectDir },
    );
    expect(result.exitCode).toBe(0);
    expect(readProject().px).toEqual({ command: 'node', args: ['x.js'], env: { K: 'V' } });
    expect(((userConfig().mcpServers ?? {}) as Record<string, unknown>).px).toBeUndefined();
  });

  test('用法错:--url 与命令同给 / 缺名 / --scope 非法 → exit 2', async () => {
    const both = await runMcpCommand(['add', 'x', '--url', 'http://a', '--', 'y']);
    expect(both.exitCode).toBe(2);
    expect(both.output).toContain('Usage');
    const noName = await runMcpCommand(['add']);
    expect(noName.exitCode).toBe(2);
    const badScope = await runMcpCommand(['add', 'x', '--scope', 'bad', '--', 'y']);
    expect(badScope.exitCode).toBe(2);
  });

  test('坏条目(空 command)→ exit 1,config 文件字节不变', async () => {
    const before = readFileSync(configPath(), 'utf8');
    const result = await runMcpCommand(['add', 'x', '--', '']);
    expect(result.exitCode).toBe(1);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('损坏配置 → saveConfig 拒写,exit 1,文件不变', async () => {
    writeFileSync(configPath(), '{bad');
    const before = readFileSync(configPath(), 'utf8');
    const result = await runMcpCommand(['add', 'x', '--', 'y']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('拒绝覆写');
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('非法服务器名 → exit 1(normalize 拒绝)', async () => {
    const result = await runMcpCommand(['add', 'bad/name', '--', 'y']);
    expect(result.exitCode).toBe(1);
  });
});

describe('mcp remove', () => {
  test('user 删除后再删报错;只在 project 时提示 --scope project;project 删除成功', async () => {
    const added = await runMcpCommand(['add', 'cg', '--', 'codegraph', 'serve']);
    expect(added.exitCode).toBe(0);
    const removed = await runMcpCommand(['remove', 'cg']);
    expect(removed.exitCode).toBe(0);
    expect(((userConfig().mcpServers ?? {}) as Record<string, unknown>).cg).toBeUndefined();

    const again = await runMcpCommand(['remove', 'cg']);
    expect(again.exitCode).toBe(1);

    await runMcpCommand(['add', 'px', '--scope', 'project', '--', 'node', 'x.js'], { cwd: projectDir });
    const hint = await runMcpCommand(['remove', 'px'], { cwd: projectDir });
    expect(hint.exitCode).toBe(1);
    expect(hint.output).toContain('--scope project');
    const gone = await runMcpCommand(['remove', 'px', '--scope', 'project'], { cwd: projectDir });
    expect(gone.exitCode).toBe(0);
    expect(readProject().px).toBeUndefined();
  });
});

describe('mcp list', () => {
  test('两节列出 user/project 条目与附注行', async () => {
    await runMcpCommand(['add', 'web', '--url', 'http://x:8080/mcp']);
    await runMcpCommand(['add', 'px', '--scope', 'project', '--', 'node', 'x.js'], { cwd: projectDir });
    const result = await runMcpCommand(['list'], { cwd: projectDir });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('用户级');
    expect(result.output).toContain('项目级');
    expect(result.output).toContain('web · http');
    expect(result.output).toContain('px · stdio · node x.js');
    expect(result.output).toContain('ACP > 项目 > 用户');
  });

  test('空配置 → (无);坏条目 → 问题行', async () => {
    const empty = await runMcpCommand(['list'], { cwd: projectDir });
    expect(empty.output).toContain('(无)');
    writeFileSync(configPath(), JSON.stringify({ mcpServers: { bad: { command: 123 } } }));
    const bad = await runMcpCommand(['list'], { cwd: projectDir });
    expect(bad.exitCode).toBe(0);
    expect(bad.output).toContain('缺 command 或 url');
  });
});

describe('mcp 帮助与未知子命令', () => {
  test('裸命令/--help → exit 0 含用法;未知子命令 → exit 2', async () => {
    const bare = await runMcpCommand([]);
    expect(bare.exitCode).toBe(0);
    expect(bare.output).toContain('Usage');
    const help = await runMcpCommand(['--help']);
    expect(help.exitCode).toBe(0);
    const unknown = await runMcpCommand(['frobnicate']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.output).toContain('Usage');
  });
});

describe('review fix: 原型链名字', () => {
  test('remove toString(名字合法但非自有属性)→ exit 1,不假成功', async () => {
    await runMcpCommand(['add', 'real', '--', 'node', 'x.js']);
    const before = readFileSync(configPath(), 'utf8');
    const result = await runMcpCommand(['remove', 'toString']);
    expect(result.exitCode).toBe(1);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('无 mcpServers 键时 remove hasOwnProperty → exit 1 且文案友好', async () => {
    writeFileSync(configPath(), JSON.stringify({ apiKeys: { glmc: 'k' } }));
    const result = await runMcpCommand(['remove', 'hasOwnProperty']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('不在 user 配置里');
  });

  test('project scope 同样只认自有属性', async () => {
    await runMcpCommand(['add', 'real', '--scope', 'project', '--', 'node', 'x.js'], { cwd: projectDir });
    const before = readFileSync(projectFile(), 'utf8');
    const result = await runMcpCommand(['remove', 'constructor', '--scope', 'project'], { cwd: projectDir });
    expect(result.exitCode).toBe(1);
    expect(readFileSync(projectFile(), 'utf8')).toBe(before);
  });
});
