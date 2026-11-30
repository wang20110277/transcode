import { describe, expect, test } from 'bun:test';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadMcpSources,
  mergeMcpSources,
  normalizeAcpMcpServers,
  normalizeFileMcpServers,
} from './config.js';

describe('normalizeFileMcpServers', () => {
  test('stdio 规范形态:command/args/env/timeout 进 spec', () => {
    const { servers, problems } = normalizeFileMcpServers(
      { myserver: { command: 'npx', args: ['-y', 'srv'], env: { A: '1' }, timeout: 5000 } },
      'user',
    );
    expect(problems).toEqual([]);
    expect(servers).toEqual([
      { name: 'myserver', source: 'user', transport: 'stdio', command: 'npx', args: ['-y', 'srv'], env: { A: '1' }, timeout: 5000 },
    ]);
  });

  test('http 规范形态:url/headers', () => {
    const { servers, problems } = normalizeFileMcpServers(
      { web: { url: 'http://internal:8080/mcp', headers: { Authorization: 'Bearer x' } } },
      'project',
    );
    expect(problems).toEqual([]);
    expect(servers).toEqual([
      { name: 'web', source: 'project', transport: 'http', url: 'http://internal:8080/mcp', headers: { Authorization: 'Bearer x' }, timeout: undefined },
    ]);
  });

  test('坏条目跳过并逐条 problem:空配置、command 非字符串、非法名、非 http(s)、env 类型错', () => {
    const { servers, problems } = normalizeFileMcpServers(
      {
        empty: {},
        notcmd: { command: 123 },
        'bad/name': { command: 'x' },
        ftp: { url: 'ftp://x' },
        badenv: { command: 'x', env: 'nope' },
        negtimeout: { command: 'x', timeout: -1 },
      },
      'user',
    );
    expect(servers).toEqual([
      { name: 'negtimeout', source: 'user', transport: 'stdio', command: 'x', timeout: undefined },
    ]);
    expect(problems.length).toBe(5);
  });

  test('非对象 raw → 空 + 一条 problem', () => {
    expect(normalizeFileMcpServers(null, 'user')).toEqual({ servers: [], problems: [] });
    const { servers, problems } = normalizeFileMcpServers('nope', 'user');
    expect(servers).toEqual([]);
    expect(problems.length).toBe(1);
  });
});

describe('normalizeAcpMcpServers', () => {
  test('{name,command} / {name,url} 收,无 name / 无 command+url 跳', () => {
    const { servers, problems } = normalizeAcpMcpServers([
      { name: 'a', command: 'x', args: ['1'] },
      { name: 'b', url: 'https://y' },
      {},
      { name: 'c' },
    ]);
    expect(servers.map((s) => `${s.name}:${s.transport}`)).toEqual(['a:stdio', 'b:http']);
    expect(servers.every((s) => s.source === 'acp')).toBe(true);
    expect(problems.length).toBe(2);
  });
});

describe('mergeMcpSources', () => {
  test('acp > project > user,整服务器覆盖;未冲突项保留', () => {
    const mk = (name: string, source: 'user' | 'project' | 'acp', command: string) =>
      ({ name, source, transport: 'stdio', command } as const);
    const merged = mergeMcpSources(
      [mk('dup', 'user', 'u'), mk('only-user', 'user', 'u2')],
      [mk('dup', 'project', 'p')],
      [mk('dup', 'acp', 'a')],
    );
    expect(merged).toEqual([mk('dup', 'acp', 'a'), mk('only-user', 'user', 'u2')]);
  });
});

describe('loadMcpSources', () => {
  test('项目级逐级向上,同名 server 深者优先', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mcp-sources-'));
    try {
      execSync('git init -q', { cwd: root });
      mkdirSync(path.join(root, '.transcode'), { recursive: true });
      writeFileSync(path.join(root, '.transcode', 'mcp.json'), JSON.stringify({ dup: { command: 'root-cmd' } }));
      const deep = path.join(root, 'a', 'b');
      mkdirSync(path.join(deep, '.transcode'), { recursive: true });
      writeFileSync(path.join(deep, '.transcode', 'mcp.json'), JSON.stringify({ dup: { command: 'deep-cmd' }, deep2: { command: 'x' } }));
      const { project } = await loadMcpSources(deep);
      const dup = project.find((s) => s.name === 'dup');
      expect(dup && dup.transport === 'stdio' && dup.command).toBe('deep-cmd');
      expect(project.some((s) => s.name === 'deep2')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('坏 JSON → problem,不抛', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mcp-bad-'));
    try {
      execSync('git init -q', { cwd: root });
      mkdirSync(path.join(root, '.transcode'), { recursive: true });
      writeFileSync(path.join(root, '.transcode', 'mcp.json'), '{not json');
      const { project, problems } = await loadMcpSources(root);
      expect(project).toEqual([]);
      expect(problems.length).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
