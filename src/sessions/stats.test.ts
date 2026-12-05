import { describe, expect, test } from 'bun:test';
import { coerceStats, foldRecord, type SessionStats } from './stats.js';
import type { SessionRecord } from './store.js';

function record(events: unknown[]): SessionRecord {
  return {
    id: 'ses_t',
    title: 't',
    createdAt: 1_000,
    updatedAt: 2_000,
    cwd: '/w',
    model: 'm',
    messages: [],
    events: events as SessionRecord['events'],
  } as SessionRecord;
}

describe('foldRecord schema 2', () => {
  test('models 按 per-model token 聚合', () => {
    const stats = foldRecord(
      record([
        { type: 'usage', model: 'a', inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, ts: 1 },
        { type: 'usage', model: 'a', inputTokens: 1, ts: 2 },
        { type: 'usage', model: 'b', ts: 3 },
      ]),
    );
    expect(stats.schema).toBe(2);
    expect(stats.models).toEqual({
      a: { count: 2, input: 11, output: 2, cacheRead: 5 },
      b: { count: 1, input: 0, output: 0, cacheRead: 0 },
    });
  });

  test('permission.object 折入 repeatAsks,分计不受影响', () => {
    const stats = foldRecord(
      record([
        { type: 'permission', name: 'bash', decision: 'allowed', object: 'rm -rf x', ts: 1 },
        { type: 'permission', name: 'bash', decision: 'denied', object: 'rm -rf x', ts: 2 },
        { type: 'permission', name: 'bash', decision: 'allowed', ts: 3 },
      ]),
    );
    expect(stats.permissions.allowed).toBe(2);
    expect(stats.permissions.denied).toBe(1);
    expect(stats.permissions.ask).toBe(3);
    expect(stats.permissions.repeatAsks).toEqual([{ name: 'bash', object: 'rm -rf x', count: 2 }]);
  });
});

describe('coerceStats(v1 兼容读)', () => {
  const v2Sample: SessionStats = {
    schema: 2,
    sessionId: 's',
    cwd: '/w',
    title: 't',
    startedAt: 1,
    endedAt: 2,
    durationMs: 1,
    rounds: 1,
    coverage: 'full',
    tokens: { input: 3, output: 4, cacheRead: 0, unknownCalls: 0 },
    models: { m: { count: 1, input: 3, output: 4, cacheRead: 0 } },
    tools: {},
    permissions: { ask: 0, allowed: 0, denied: 0, alwaysAllowed: 0, alwaysDenied: 0, byTool: {}, repeatAsks: [] },
    skills: {},
    compactions: 0,
  };

  test('v1 数字 models 升格为 count,token 置 0,repeatAsks 空', () => {
    const v1 = { ...v2Sample, schema: 1, models: { a: 3, b: 1 } };
    const coerced = coerceStats(v1);
    expect(coerced?.schema).toBe(2);
    expect(coerced?.models).toEqual({
      a: { count: 3, input: 0, output: 0, cacheRead: 0 },
      b: { count: 1, input: 0, output: 0, cacheRead: 0 },
    });
    expect(coerced?.permissions.repeatAsks).toEqual([]);
  });

  test('v2 原样往返;非法形状返回 null', () => {
    expect(coerceStats(v2Sample)).toEqual(v2Sample);
    expect(coerceStats(null)).toBeNull();
    expect(coerceStats([1])).toBeNull();
    expect(coerceStats({ schema: 9 })).toBeNull();
  });
});
