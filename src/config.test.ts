import { describe, expect, test } from 'bun:test';
import { normalizeAgent, normalizeAutoUpdate, normalizeMonitor, normalizeNotifications } from './config.js';

describe('normalizeAgent', () => {
  test('undefined/null/非对象 → 默认 30', () => {
    for (const raw of [undefined, null, 'x', [], 42]) {
      expect(normalizeAgent(raw)).toEqual({ exploreStallThreshold: 30 });
    }
  });

  test('合法值保留:10 与 500 边界', () => {
    expect(normalizeAgent({ exploreStallThreshold: 10 })).toEqual({ exploreStallThreshold: 10 });
    expect(normalizeAgent({ exploreStallThreshold: 500 })).toEqual({ exploreStallThreshold: 500 });
    expect(normalizeAgent({ exploreStallThreshold: 60 })).toEqual({ exploreStallThreshold: 60 });
  });

  test('越界/非整数回默认:9、501、30.5、"60"', () => {
    for (const bad of [9, 501, 30.5, '60', true]) {
      expect(normalizeAgent({ exploreStallThreshold: bad })).toEqual({ exploreStallThreshold: 30 });
    }
  });
});

describe('normalizeAutoUpdate', () => {
  test('false disables auto-update, keeping default target and lastCheck', () => {
    expect(normalizeAutoUpdate(false)).toEqual({
      enabled: false,
      target: 'latest',
      lastCheck: 0,
    });
  });

  test('undefined (no config) defaults to enabled', () => {
    expect(normalizeAutoUpdate(undefined)).toEqual({
      enabled: true,
      target: 'latest',
      lastCheck: 0,
    });
  });

  test('an empty object keeps defaults (enabled, latest, 0)', () => {
    expect(normalizeAutoUpdate({})).toEqual({
      enabled: true,
      target: 'latest',
      lastCheck: 0,
    });
  });

  test('an object preserves its fields', () => {
    expect(normalizeAutoUpdate({ enabled: false, target: '0.3.0' })).toEqual({
      enabled: false,
      target: '0.3.0',
      lastCheck: 0,
    });
    expect(
      normalizeAutoUpdate({ enabled: true, target: '0.3.0', lastCheck: 123 }),
    ).toEqual({ enabled: true, target: '0.3.0', lastCheck: 123 });
  });

  test('invalid values fall back to the enabled default instead of throwing', () => {
    for (const raw of ['yes', 5, null, [true]]) {
      expect(normalizeAutoUpdate(raw)).toEqual({
        enabled: true,
        target: 'latest',
        lastCheck: 0,
      });
    }
  });

  test('registry passes through as a non-empty string', () => {
    expect(
      normalizeAutoUpdate({ registry: 'http://nexus.internal:8081/repository/npm-group' }).registry,
    ).toBe('http://nexus.internal:8081/repository/npm-group');
  });

  test('registry drops when missing, empty, or not a string', () => {
    expect(normalizeAutoUpdate({}).registry).toBeUndefined();
    expect(normalizeAutoUpdate({ registry: '' }).registry).toBeUndefined();
    expect(normalizeAutoUpdate({ registry: 42 }).registry).toBeUndefined();
    expect(normalizeAutoUpdate(false).registry).toBeUndefined();
  });
});

import { normalizeAutoCompact } from './config.js';

describe('normalizeAutoCompact', () => {
  test('undefined → enabled default 200_000; false → disabled; valid override kept', () => {
    expect(normalizeAutoCompact(undefined)).toEqual({ enabled: true, thresholdChars: 200_000, contextTokens: 50_000, keepTurns: 1 });
    expect(normalizeAutoCompact(false)).toEqual({ enabled: false, thresholdChars: 200_000, contextTokens: 50_000, keepTurns: 1 });
    expect(normalizeAutoCompact({ thresholdChars: 50_000 })).toEqual({
      enabled: true,
      thresholdChars: 50_000,
      contextTokens: 12_500,
      keepTurns: 1,
    });
    expect(normalizeAutoCompact({ enabled: false, thresholdChars: 80_000, keepTurns: 5 })).toEqual({
      enabled: false,
      thresholdChars: 80_000,
      contextTokens: 20_000,
      keepTurns: 5,
    });
  });

  test('garbage (string/null/array/negative) falls back to defaults', () => {
    for (const raw of ['yes', 5, null, [1], { thresholdChars: -5 }, { thresholdChars: 'big' }, { keepTurns: 0 }, { keepTurns: 'ten' }]) {
      expect(normalizeAutoCompact(raw)).toEqual({ enabled: true, thresholdChars: 200_000, contextTokens: 50_000, keepTurns: 1 });
    }
  });
});

describe('writeContextTokens', () => {
  test('写入/删除 byModel 条目且不覆盖其它配置段', async () => {
    const { writeContextTokens } = await import('./config.js');
    const { readFileSync, rmSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = mkdtempSync(path.join(tmpdir(), 'transcode-ctx-'));
    const configPath = path.join(root, 'c.json');
    process.env.TRANSCODE_CONFIG_PATH = configPath;
    try {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(configPath, JSON.stringify({ apiKeys: { glm: 'k' }, autoCompact: { enabled: true, keepTurns: 2 } }));
      writeContextTokens('glmc:glm-5.3', 1_000_000);
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(saved.apiKeys).toEqual({ glm: 'k' });
      expect(saved.autoCompact).toEqual({ enabled: true, keepTurns: 2, byModel: { 'glmc:glm-5.3': 1_000_000 } });
      writeContextTokens('glmc:glm-5.3', null);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).autoCompact.byModel).toEqual({});
    } finally {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('context budget choices', () => {
  test('选档映射:label→tokens,含默认删除哨兵', async () => {
    const { CONTEXT_BUDGET_CHOICES } = await import('./config.js');
    const labels = CONTEXT_BUDGET_CHOICES.map(c => c.label);
    expect(labels).toContain('默认(100k)');
    expect(labels).toContain('1M');
    const oneM = CONTEXT_BUDGET_CHOICES.find(c => c.label === '1M');
    expect(oneM?.tokens).toBe(1_000_000);
    const def = CONTEXT_BUDGET_CHOICES.find(c => c.label.startsWith('默认'));
    expect(def?.tokens).toBe(null); // null = 删除该模型条目回退全局
    expect(CONTEXT_BUDGET_CHOICES.some(c => c.label === '自定义…')).toBe(true);
  });
});

describe('writeContextTokens boolean form', () => {
  test('autoCompact: false 时写入保留 enabled:false(总闸不被改掉)', async () => {
    const { writeContextTokens } = await import('./config.js');
    const { readFileSync, writeFileSync, rmSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = mkdtempSync(path.join(tmpdir(), 'transcode-ctx-bool-'));
    const configPath = path.join(root, 'c.json');
    process.env.TRANSCODE_CONFIG_PATH = configPath;
    try {
      writeFileSync(configPath, JSON.stringify({ autoCompact: false }));
      writeContextTokens('m', 1_000_000);
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(saved.autoCompact.enabled).toBe(false);
      expect(saved.autoCompact.byModel).toEqual({ m: 1_000_000 });
    } finally {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('loadConfig 损坏保护(#8)', () => {
  test('坏 JSON:读作空但拒绝落盘,原文件不动', async () => {
    const { writeFileSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tc-cfg-corrupt-'));
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"apiKeys": {"glmc": "k"}'); // 手抖截断
    process.env.TRANSCODE_CONFIG_PATH = file;
    const { loadConfig, saveConfig } = await import('./config.js');
    try {
      expect(loadConfig()).toEqual({}); // 读路径仍可用
      expect(() => saveConfig({ autoCompact: {} })).toThrow(/corrupt|损坏/i);
      expect(readFileSync(file, 'utf8')).toBe('{"apiKeys": {"glmc": "k"}'); // 原文件未被动
    } finally {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('文件缺失:照常空读可写;好文件读写不受影响', async () => {
    const path = await import('node:path');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tc-cfg-ok-'));
    const file = path.join(dir, 'config.json');
    process.env.TRANSCODE_CONFIG_PATH = file;
    const { loadConfig, saveConfig } = await import('./config.js');
    try {
      expect(loadConfig()).toEqual({});
      saveConfig({ webSearch: true });
      expect(loadConfig().webSearch).toBe(true);
      saveConfig({ apiKeys: { glmc: 'k' }, webSearch: true }); // 后续写不丢段
      expect(loadConfig().apiKeys?.glmc).toBe('k');
    } finally {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('normalizeNotifications', () => {
  test('缺省 → 默认开、10s,voice 默认关', () => {
    expect(normalizeNotifications(undefined))
      .toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
  });
  test('false 简写 → 关、minSeconds 仍默认,voice 默认关', () => {
    expect(normalizeNotifications(false))
      .toEqual({ enabled: false, minSeconds: 10, voice: { enabled: false } });
  });
  test('合法对象透传(含 minSeconds: 0)', () => {
    expect(normalizeNotifications({ enabled: false, minSeconds: 0 }))
      .toEqual({ enabled: false, minSeconds: 0, voice: { enabled: false } });
  });
  test('坏值逐字段回默认:非布尔、负数、NaN、Infinity、字符串', () => {
    expect(normalizeNotifications({ enabled: 'yes', minSeconds: -1 }))
      .toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
    expect(normalizeNotifications({ minSeconds: Number.NaN }))
      .toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
    expect(normalizeNotifications({ minSeconds: Number.POSITIVE_INFINITY }))
      .toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
    expect(normalizeNotifications({ minSeconds: '10' }))
      .toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
  });
  test('垃圾形态(null/数组/字符串)整体回默认', () => {
    expect(normalizeNotifications(null)).toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
    expect(normalizeNotifications([1])).toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
    expect(normalizeNotifications('on')).toEqual({ enabled: true, minSeconds: 10, voice: { enabled: false } });
  });
  test('voice.enabled 显式 true 保留;speaker 合法值保留(trim)', () => {
    expect(normalizeNotifications({ voice: { enabled: true, speaker: 'Tingting' } }).voice)
      .toEqual({ enabled: true, speaker: 'Tingting' });
    expect(normalizeNotifications({ voice: { enabled: true, speaker: '  Huihui  ' } }).voice)
      .toEqual({ enabled: true, speaker: 'Huihui' });
  });
  test('speaker 空串/纯空白/超 64 字符/非字符串 → 省略该键', () => {
    expect(normalizeNotifications({ voice: { enabled: true, speaker: '' } }).voice).toEqual({ enabled: true });
    expect(normalizeNotifications({ voice: { enabled: true, speaker: '   ' } }).voice).toEqual({ enabled: true });
    expect(normalizeNotifications({ voice: { enabled: true, speaker: 'x'.repeat(65) } }).voice).toEqual({ enabled: true });
    expect(normalizeNotifications({ voice: { enabled: true, speaker: 42 } }).voice).toEqual({ enabled: true });
  });
  test('voice 非对象/坏 enabled → 整体默认关', () => {
    expect(normalizeNotifications({ voice: 'yes' }).voice).toEqual({ enabled: false });
    expect(normalizeNotifications({ voice: { enabled: 'true' } }).voice).toEqual({ enabled: false });
    expect(normalizeNotifications({ voice: null }).voice).toEqual({ enabled: false });
  });
});

describe('normalizeMonitor', () => {
  test('缺省 → 默认 180s(3 分钟)', () => {
    expect(normalizeMonitor(undefined)).toEqual({ intervalSeconds: 180 });
  });
  test('合法对象透传;边界 1 与 3600 都收', () => {
    expect(normalizeMonitor({ intervalSeconds: 300 })).toEqual({ intervalSeconds: 300 });
    expect(normalizeMonitor({ intervalSeconds: 1 })).toEqual({ intervalSeconds: 1 });
    expect(normalizeMonitor({ intervalSeconds: 3600 })).toEqual({ intervalSeconds: 3600 });
  });
  test('坏值回默认:越界、非整数、非数字、未知键不扩大配置', () => {
    expect(normalizeMonitor({ intervalSeconds: 0 })).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor({ intervalSeconds: 3601 })).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor({ intervalSeconds: 30.5 })).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor({ intervalSeconds: '60' })).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor({ somethingElse: true })).toEqual({ intervalSeconds: 180 });
  });
  test('垃圾形态(null/数组/字符串/false)整体回默认', () => {
    expect(normalizeMonitor(null)).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor([60])).toEqual({ intervalSeconds: 180 });
    expect(normalizeMonitor('fast')).toEqual({ intervalSeconds: 180 });
    // monitor:false 不携带额外语义(兜底轮询不可关,只是回默认间隔)
    expect(normalizeMonitor(false)).toEqual({ intervalSeconds: 180 });
  });
});
