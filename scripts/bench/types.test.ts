// scripts/bench/types.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadTaskManifest, loadVariant, buildTaskPrompt } from './types.js';

const write = (dir: string, name: string, data: unknown) =>
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2));

describe('loadTaskManifest', () => {
  test('最小 manifest 走默认值', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', {
      id: 't1', title: '玩具', base: 'a'.repeat(40), fix: 'b'.repeat(40),
      judge: { accept: { files: ['src/add.test.ts'] } },
    });
    const m = loadTaskManifest(dir);
    expect(m.limits.timeoutMin).toBe(15);
    expect(m.limits.maxTokens).toBe(300000);
    expect(m.card).toBe('task.md');
  });

  test('缺 accept.files 抛错并带路径', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', { id: 't1', title: 'x', base: 'a', fix: 'b', judge: {} });
    expect(() => loadTaskManifest(dir)).toThrow(/task\.json/);
  });

  test('exclude 字段可选', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', {
      id: 't1', title: 'x', base: 'a'.repeat(40), fix: 'b'.repeat(40),
      judge: { accept: { files: ['s.test.ts'] }, exclude: ['src/provider/model-list.test.ts'] },
    });
    expect(loadTaskManifest(dir).judge.exclude).toEqual(['src/provider/model-list.test.ts']);
  });
});

describe('loadVariant', () => {
  test('读变体并补 runner 默认', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'v.json', { label: 'x', bin: 'dist/cli.js' });
    expect(loadVariant(path.join(dir, 'v.json')).runner).toBe('node');
  });
});

describe('buildTaskPrompt', () => {
  test('任务卡被前后文包裹且含约束', () => {
    const p = buildTaskPrompt('修好它');
    expect(p).toContain('修好它');
    expect(p).toContain('不改模块路径与公共面');
    expect(p).toContain('不引入新依赖');
  });
});
