// scripts/bench/report.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderReport, writeReport } from './report.js';
import type { CellResult } from './types.js';

const cell = (over: Partial<CellResult>): CellResult => ({
  task: 't1', variant: 'v1', outcome: 'success', regression: { passed: true, outputTail: 'x' },
  accept: { passed: true, outputTail: 'y' }, usage: { input: 100, output: 50, cacheRead: 10, unknownCalls: 0 },
  wallMs: 12345, stopReason: 'end_turn', sessionId: 's1', timeout: false, tokenOverCap: false,
  changedFiles: ['src/a.ts'], similarity: 0.5, notes: [], ...over,
});

describe('renderReport', () => {
  test('汇总行 + 每格一行', () => {
    const md = renderReport([cell({}), cell({ task: 't2', outcome: 'agent-fail', accept: { passed: false, outputTail: '' } })]);
    expect(md).toContain('| task | variant | outcome | 回归 | 通过 | tokens(in/out) | 墙钟 | 相似度 |');
    expect(md).toContain('| t1 | v1 | success | ✅ | ✅ | 100/50 |');
    expect(md).toContain('| t2 | v1 | agent-fail | ✅ | ❌ | 100/50 |');
    expect(md).toContain('成功率 1/2');
  });
  test('infra-fail 单列且不计成功率', () => {
    const md = renderReport([cell({}), cell({ task: 't3', outcome: 'infra-fail', regression: null, accept: null, usage: null, notes: ['infra 错误:x'] })]);
    expect(md).toContain('成功率 1/1');
    expect(md).toContain('infra-fail 1');
  });
});

describe('writeReport', () => {
  test('落盘 report.md 与 raw.json', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-rep-'));
    const p = await writeReport([cell({})], dir);
    expect(existsSync(p)).toBe(true);
    expect(existsSync(path.join(dir, 'raw.json'))).toBe(true);
    JSON.parse(readFileSync(path.join(dir, 'raw.json'), 'utf8'));
    rmSync(dir, { recursive: true, force: true });
  });
});
