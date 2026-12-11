import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resetPermissionMode } from '../agent/permission.js';
import { applyCompletion, filterFiles, mentionQuery } from './file-completion.js';
import REPL from './REPL.js';

describe('mentionQuery', () => {
  test('detects a trailing @token', () => {
    expect(mentionQuery('fix @src')).toBe('src');
    expect(mentionQuery('fix @src/a.ts')).toBe('src/a.ts');
  });

  test('empty query right after @', () => {
    expect(mentionQuery('hello @')).toBe('');
    expect(mentionQuery('@')).toBe('');
  });

  test('@ at the very start of the input', () => {
    expect(mentionQuery('@readme')).toBe('readme');
  });

  test('null when @ is glued to a word (like an email)', () => {
    expect(mentionQuery('mail me a@b.com')).toBeNull();
  });

  test('null when the @token is not the trailing segment', () => {
    expect(mentionQuery('see @foo and more')).toBeNull();
    expect(mentionQuery('no mention here')).toBeNull();
  });
});

describe('filterFiles', () => {
  const files = ['src/app.ts', 'src/main.tsx', 'README.md', 'src/util/string.ts', 'a/b/c.ts'];

  test('empty query returns the whole list (paging reaches the rest)', () => {
    expect(filterFiles(files, '')).toEqual(files);
  });

  test('substring match, case-insensitive', () => {
    expect(filterFiles(files, 'readme')).toEqual(['README.md']);
    expect(filterFiles(files, 'main')).toEqual(['src/main.tsx']);
  });

  test('substring matches rank before subsequence matches', () => {
    const ranked = filterFiles(['axb.ts', 'ab.ts'], 'ab');
    expect(ranked).toEqual(['ab.ts', 'axb.ts']);
  });

  test('subsequence fallback matches characters in order', () => {
    expect(filterFiles(files, 'abc')).toEqual(['a/b/c.ts']);
  });

  test('no matches yields an empty array', () => {
    expect(filterFiles(files, 'zzzz')).toEqual([]);
  });

  test('不截断:候选超出一页也全量返回,分页可达(旧 8 条上限已废)', () => {
    const many = Array.from({ length: 12 }, (_, i) => `file-${String(i + 1).padStart(2, '0')}.txt`);
    expect(filterFiles(many, 'file-')).toEqual(many);
  });
});

describe('applyCompletion', () => {
  test('replaces the trailing token with the selected path', () => {
    expect(applyCompletion('fix @src', 'src/app.ts')).toBe('fix @src/app.ts ');
    expect(applyCompletion('@re', 'README.md')).toBe('@README.md ');
  });

  test('leaves the input untouched when no token is active', () => {
    expect(applyCompletion('no token here', 'README.md')).toBe('no token here');
  });
});

/**
 * REPL 级 @ 弹窗分页:文件表来自 walkFiles(process.cwd()),挂载前 chdir 进
 * 隔离 tmp 工作区;9 个匹配让候选恰好超出一页(页宽 8,与 /cd 弹窗同源)。
 */

const mounted: ReturnType<typeof render>[] = [];
let workspace = '';
let realCwd = '';

const plain = (frame: string): string => frame.replace(/\x1b\[[0-9;]*m/g, '');
const settle = (ms = 100): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await settle(40);
  }
}

function mount(): ReturnType<typeof render> {
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: process.cwd() },
    }),
  );
  mounted.push(instance);
  return instance;
}

describe('@ 弹窗补全分页(REPL 级)', () => {
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), 'transcode-at-paging-'));
    realCwd = process.cwd();
    for (let i = 1; i <= 9; i++) writeFileSync(path.join(workspace, `file-0${i}.txt`), '');
    process.chdir(workspace);
    process.env.TRANSCODE_CONFIG_PATH = path.join(workspace, 'config.json');
    writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
    process.env.TRANSCODE_SESSIONS_DIR = path.join(workspace, 'sessions');
    process.env.TRANSCODE_USER_DIR = path.join(workspace, 'user');
    process.env.TRANSCODE_STATS_DIR = path.join(workspace, 'stats');
    process.env.TRANSCODE_SNAPSHOTS_DIR = path.join(workspace, 'snapshots');
    process.env.TRANSCODE_PERMISSION_MODE = 'auto';
    resetPermissionMode();
    delete process.env.TRANSCODE_SKIP_MODEL_CHECK;
  });

  afterEach(async () => {
    for (const instance of mounted.splice(0)) instance.unmount();
    await settle(50);
    process.chdir(realCwd);
    for (const name of ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR', 'TRANSCODE_STATS_DIR', 'TRANSCODE_SNAPSHOTS_DIR', 'TRANSCODE_PERMISSION_MODE']) {
      delete process.env[name];
    }
    resetPermissionMode();
    rmSync(workspace, { recursive: true, force: true });
  });

  test('9 个匹配:第一页 8 行带页码(1/2),第 9 个不在页内', async () => {
    const instance = mount();
    await settle();
    for (const ch of '@file') instance.stdin.write(ch);
    // 先 loading 后走完 walkFiles;9 个匹配 8 行 = 页 1
    await until(() => plain(instance.lastFrame() ?? '').includes('file-01.txt'));
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('file-08.txt');
    expect(frame).toContain('(1/2)');
    expect(frame).not.toContain('file-09.txt');
  });

  test('→ 翻到第 2 页见第 9 个;Enter 补全页外候选', async () => {
    const instance = mount();
    await settle();
    for (const ch of '@file') instance.stdin.write(ch);
    await until(() => plain(instance.lastFrame() ?? '').includes('file-01.txt'));
    instance.stdin.write('\x1b[C'); // →:翻页保页内偏移(页 1 行 0 → 页 2 行 0)
    await settle(150);
    const page2 = plain(instance.lastFrame() ?? '');
    expect(page2).toContain('file-09.txt');
    expect(page2).toContain('(2/2)');
    expect(page2).not.toContain('file-01.txt');
    instance.stdin.write('\r'); // Enter:补全页 2 的第 9 个
    await settle(150);
    expect(plain(instance.lastFrame() ?? '')).toContain('@file-09.txt'); // 输入行已补全
  });
});
