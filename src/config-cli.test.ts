import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runConfigCommand } from './config-cli.js';

let configDir: string;
const configPath = (): string => path.join(configDir, 'config.json');

const userConfig = (): Record<string, unknown> => JSON.parse(readFileSync(configPath(), 'utf8'));
const writeUserConfig = (config: Record<string, unknown>): void =>
  writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n');

beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'config-cli-cfg-'));
  process.env.TRANSCODE_CONFIG_PATH = configPath();
  writeUserConfig({});
});

afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  rmSync(configDir, { recursive: true, force: true });
});

describe('config 用法与分发', () => {
  test('无子命令:usage 退 2,走 stderr', async () => {
    const result = await runConfigCommand([]);
    expect(result.exitCode).toBe(2);
    expect(result.toStderr).toBe(true);
    expect(result.output).toContain('transcode config');
  });

  test('--help:usage 退 0,走 stdout', async () => {
    const result = await runConfigCommand(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.toStderr).toBeFalsy();
    expect(result.output).toContain('set');
    expect(result.output).toContain('unset');
  });

  test('未知子命令:退 2', async () => {
    const result = await runConfigCommand(['frobnicate']);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('frobnicate');
  });

  test('set 缺值:退 2', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.registry']);
    expect(result.exitCode).toBe(2);
  });
});

describe('config set 白名单字段', () => {
  test('autoUpdate.registry:合法 URL 落盘,既有字段保留', async () => {
    writeUserConfig({ apiKeys: { glmc: 'k' }, autoUpdate: { target: '0.25.3' } });
    const result = await runConfigCommand([
      'set', 'autoUpdate.registry', 'http://nexus.example:8081/repository/npm-group',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.toStderr).toBeFalsy();
    expect(userConfig().autoUpdate).toEqual({
      target: '0.25.3',
      registry: 'http://nexus.example:8081/repository/npm-group',
    });
    expect(userConfig().apiKeys).toEqual({ glmc: 'k' });
    expect(result.output).toContain('nexus.example');
  });

  test('autoUpdate.registry:带空格的值拒绝,文件不动', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.registry', 'http://x && rm -rf /']);
    expect(result.exitCode).toBe(1);
    expect(userConfig().autoUpdate).toBeUndefined();
    expect(result.output).toContain('含空格或特殊字符');
  });

  test('autoUpdate.enabled false:对象形状写入', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.enabled', 'false']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().autoUpdate).toEqual({ enabled: false });
  });

  test('autoUpdate.enabled:文件里是布尔 false 时折叠成对象再改', async () => {
    writeUserConfig({ autoUpdate: false });
    const result = await runConfigCommand(['set', 'autoUpdate.enabled', 'true']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().autoUpdate).toEqual({ enabled: true });
  });

  test('autoUpdate.enabled:非布尔值拒绝', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.enabled', 'yes']);
    expect(result.exitCode).toBe(1);
    expect(userConfig().autoUpdate).toBeUndefined();
  });

  test('autoUpdate.target:版本号落盘;latest 合法', async () => {
    expect((await runConfigCommand(['set', 'autoUpdate.target', '0.26.0'])).exitCode).toBe(0);
    expect(userConfig().autoUpdate).toEqual({ target: '0.26.0' });
    expect((await runConfigCommand(['set', 'autoUpdate.target', 'latest'])).exitCode).toBe(0);
    expect(userConfig().autoUpdate).toEqual({ target: 'latest' });
  });

  test('autoUpdate.target:乱串拒绝', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.target', 'next-ish']);
    expect(result.exitCode).toBe(1);
    expect(userConfig().autoUpdate).toBeUndefined();
  });

  test('autoCompact.contextTokens:数字落盘(不是字符串)', async () => {
    const result = await runConfigCommand(['set', 'autoCompact.contextTokens', '128000']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().autoCompact).toEqual({ contextTokens: 128000 });
  });

  test('autoCompact.contextTokens:负数与乱串拒绝', async () => {
    expect((await runConfigCommand(['set', 'autoCompact.contextTokens', '-1'])).exitCode).toBe(1);
    expect((await runConfigCommand(['set', 'autoCompact.contextTokens', 'big'])).exitCode).toBe(1);
    expect(userConfig().autoCompact).toBeUndefined();
  });

  test('autoCompact.keepTurns:2 落盘;0 拒绝(须 ≥1)', async () => {
    expect((await runConfigCommand(['set', 'autoCompact.keepTurns', '2'])).exitCode).toBe(0);
    expect(userConfig().autoCompact).toEqual({ keepTurns: 2 });
    expect((await runConfigCommand(['set', 'autoCompact.keepTurns', '0'])).exitCode).toBe(1);
  });
});

describe('config set 拒绝项', () => {
  test('model:拒绝并指向 /models', async () => {
    const result = await runConfigCommand(['set', 'model', 'deepseek']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('/models');
    expect(userConfig().model).toBeUndefined();
  });

  test('apiKeys.glm:密钥不可 set', async () => {
    const result = await runConfigCommand(['set', 'apiKeys.glm', 'sk-secret']);
    expect(result.exitCode).toBe(1);
    expect(userConfig().apiKeys).toBeUndefined();
  });

  test('webSearch.apiKey:密钥不可 set', async () => {
    const result = await runConfigCommand(['set', 'webSearch.apiKey', 'sk-secret']);
    expect(result.exitCode).toBe(1);
  });

  test('routing.default:拒绝并指向 /route', async () => {
    const result = await runConfigCommand(['set', 'routing.default', 'glmc']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('/route');
  });

  test('mcpServers:拒绝并指向 transcode mcp', async () => {
    const result = await runConfigCommand(['set', 'mcpServers', '{}']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('transcode mcp');
  });

  test('未知字段:退 1 并提示 list', async () => {
    const result = await runConfigCommand(['set', 'autoUpdate.speed', '10']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('list');
  });
});

describe('config get', () => {
  test('未设置:打印默认值并标注 (默认)', async () => {
    const result = await runConfigCommand(['get', 'autoUpdate.registry']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('registry.npmjs.org');
    expect(result.output).toContain('默认');
  });

  test('已设置:打印 key = value', async () => {
    writeUserConfig({ autoUpdate: { registry: 'http://nexus:8081/group' } });
    const result = await runConfigCommand(['get', 'autoUpdate.registry']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('autoUpdate.registry = http://nexus:8081/group');
    expect(result.output).not.toContain('默认');
  });

  test('autoUpdate:false 时 enabled 显示 false(不是默认)', async () => {
    writeUserConfig({ autoUpdate: false });
    const result = await runConfigCommand(['get', 'autoUpdate.enabled']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('autoUpdate.enabled = false');
    expect(result.output).not.toContain('默认');
  });

  test('apiKeys.glm:脱敏输出,绝不出现明文', async () => {
    writeUserConfig({ apiKeys: { glm: 'sk-1234567890abcd' } });
    const result = await runConfigCommand(['get', 'apiKeys.glm']);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('sk-1234567890abcd');
    expect(result.output).toContain('****');
  });

  test('短密钥:只打掩码不露尾', async () => {
    writeUserConfig({ apiKeys: { glm: 'short' } });
    const result = await runConfigCommand(['get', 'apiKeys.glm']);
    expect(result.output).not.toContain('short');
    expect(result.output).toContain('****');
  });

  test('model:可见', async () => {
    writeUserConfig({ model: 'deepseek' });
    const result = await runConfigCommand(['get', 'model']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('deepseek');
  });

  test('autoUpdate.lastCheck:内部字段不可 get', async () => {
    writeUserConfig({ autoUpdate: { lastCheck: 123 } });
    const result = await runConfigCommand(['get', 'autoUpdate.lastCheck']);
    expect(result.exitCode).toBe(1);
  });

  test('未知 key:退 1', async () => {
    const result = await runConfigCommand(['get', 'nope.field']);
    expect(result.exitCode).toBe(1);
  });
});

describe('config unset', () => {
  test('删除字段,同块其他字段保留', async () => {
    writeUserConfig({ autoUpdate: { registry: 'http://nexus:8081', target: '0.25.3' } });
    const result = await runConfigCommand(['unset', 'autoUpdate.registry']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().autoUpdate).toEqual({ target: '0.25.3' });
  });

  test('未设置的字段:退 0 并说明已是默认', async () => {
    const result = await runConfigCommand(['unset', 'autoUpdate.registry']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('默认');
  });

  test('非白名单字段:退 1', async () => {
    writeUserConfig({ model: 'deepseek' });
    const result = await runConfigCommand(['unset', 'model']);
    expect(result.exitCode).toBe(1);
    expect(userConfig().model).toBe('deepseek');
  });
});

describe('config list', () => {
  test('分组展示:白名单字段 + 指针 + 密钥脱敏', async () => {
    writeUserConfig({
      apiKeys: { glm: 'sk-1234567890abcd' },
      model: 'deepseek',
      autoUpdate: { registry: 'http://nexus:8081' },
      profiles: { p1: { baseUrl: 'http://x', model: 'm' }, p2: { baseUrl: 'http://y', model: 'n' } },
      mcpServers: { cg: { command: 'codegraph' } },
      autoUpdate2: undefined,
    });
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('autoUpdate.registry = http://nexus:8081');
    expect(result.output).not.toContain('sk-1234567890abcd');
    expect(result.output).toContain('****');
    expect(result.output).toContain('/models');
    expect(result.output).toContain('transcode mcp list');
    // lastCheck 是内部字段:不展示值
    expect(result.output).not.toMatch(/lastCheck\s*=\s*\d/);
  });

  test('空配置:全部显示默认,exit 0', async () => {
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('autoUpdate.enabled = true');
    expect(result.output).toContain('默认');
  });
});

describe('损坏配置的防护', () => {
  test('set 遇损坏文件:退 1,文件原样保留', async () => {
    writeFileSync(configPath(), '{ broken json !!');
    const result = await runConfigCommand(['set', 'autoUpdate.enabled', 'false']);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('损坏');
    expect(readFileSync(configPath(), 'utf8')).toBe('{ broken json !!');
  });
});

describe('config notifications 字段', () => {
  test('set notifications.enabled false:落盘,get 无默认标', async () => {
    const result = await runConfigCommand(['set', 'notifications.enabled', 'false']);
    expect(result.exitCode).toBe(0);
    expect(userConfig()).toEqual({ notifications: { enabled: false } });
    const got = await runConfigCommand(['get', 'notifications.enabled']);
    expect(got.output).toContain('notifications.enabled = false');
    expect(got.output).not.toContain('(默认)');
  });

  test('set notifications.minSeconds 30:落盘数字;get 如实', async () => {
    const result = await runConfigCommand(['set', 'notifications.minSeconds', '30']);
    expect(result.exitCode).toBe(0);
    expect(userConfig()).toEqual({ notifications: { minSeconds: 30 } });
    const got = await runConfigCommand(['get', 'notifications.minSeconds']);
    expect(got.output).toContain('notifications.minSeconds = 30');
  });

  test('set notifications.minSeconds -1:拒参,文件不动(同 autoCompact 惯例:按退出码断)', async () => {
    const result = await runConfigCommand(['set', 'notifications.minSeconds', '-1']);
    expect(result.exitCode).toBe(1);
    expect(userConfig()).toEqual({});
  });

  test('set notifications.minSeconds abc:拒参', async () => {
    const result = await runConfigCommand(['set', 'notifications.minSeconds', 'abc']);
    expect(result.exitCode).toBe(1);
  });

  test('未设置时 get notifications.minSeconds 显示默认 10 带(默认)标', async () => {
    const got = await runConfigCommand(['get', 'notifications.minSeconds']);
    expect(got.exitCode).toBe(0);
    expect(got.output).toContain('notifications.minSeconds = 10(默认)');
  });

  test('list 含 notifications 两行', async () => {
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('notifications.enabled');
    expect(result.output).toContain('notifications.minSeconds');
  });

  test('unset notifications.enabled:移除后 get 显默认', async () => {
    await runConfigCommand(['set', 'notifications.enabled', 'false']);
    const undone = await runConfigCommand(['unset', 'notifications.enabled']);
    expect(undone.exitCode).toBe(0);
    // Existing convention: unset leaves the (now-empty) section object —
    // normalizeNotifications({}) equals the absent form.
    expect(userConfig()).toEqual({ notifications: {} });
    const got = await runConfigCommand(['get', 'notifications.enabled']);
    expect(got.output).toContain('notifications.enabled = true(默认)');
  });
});

describe('config notifications.voice 嵌套字段', () => {
  test('set notifications.voice.enabled true:嵌套落盘,同 section 既有键保留', async () => {
    writeUserConfig({ notifications: { enabled: true, minSeconds: 30 } });
    const result = await runConfigCommand(['set', 'notifications.voice.enabled', 'true']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().notifications).toEqual({
      enabled: true,
      minSeconds: 30,
      voice: { enabled: true },
    });
    const got = await runConfigCommand(['get', 'notifications.voice.enabled']);
    expect(got.output).toContain('notifications.voice.enabled = true');
  });

  test('unset notifications.voice.enabled:删叶,子对象空则连 voice 键删', async () => {
    await runConfigCommand(['set', 'notifications.voice.enabled', 'true']);
    const undone = await runConfigCommand(['unset', 'notifications.voice.enabled']);
    expect(undone.exitCode).toBe(0);
    expect(userConfig()).toEqual({ notifications: {} });
    const got = await runConfigCommand(['get', 'notifications.voice.enabled']);
    expect(got.output).toContain('notifications.voice.enabled = false(默认)');
  });

  test('unset 时 voice 还有别的叶:只删指定叶', async () => {
    await runConfigCommand(['set', 'notifications.voice.speaker', 'Tingting']);
    await runConfigCommand(['set', 'notifications.voice.enabled', 'true']);
    const undone = await runConfigCommand(['unset', 'notifications.voice.enabled']);
    expect(undone.exitCode).toBe(0);
    expect(userConfig().notifications).toEqual({ voice: { speaker: 'Tingting' } });
  });

  test('set notifications.voice.speaker "OK-voice.1":落盘;get 如实', async () => {
    const result = await runConfigCommand(['set', 'notifications.voice.speaker', 'OK-voice.1']);
    expect(result.exitCode).toBe(0);
    expect(userConfig().notifications).toEqual({ voice: { speaker: 'OK-voice.1' } });
    const got = await runConfigCommand(['get', 'notifications.voice.speaker']);
    expect(got.output).toContain('notifications.voice.speaker = OK-voice.1');
  });

  test('speaker 非法值拒绝:空值/超 64 字符/含控制字符', async () => {
    const too = 'x'.repeat(65);
    for (const bad of ['', too, 'bad\x00voice']) {
      const result = await runConfigCommand(['set', 'notifications.voice.speaker', bad]);
      expect(result.exitCode).toBe(1);
    }
    expect(userConfig()).toEqual({});
  });

  test('voice.enabled 非布尔拒绝;文件不动', async () => {
    const result = await runConfigCommand(['set', 'notifications.voice.enabled', 'yes']);
    expect(result.exitCode).toBe(1);
    expect(userConfig()).toEqual({});
  });

  test('未设置时 list 含 voice 两行且带(默认)标', async () => {
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('notifications.voice.enabled = false(默认)');
    expect(result.output).toContain('notifications.voice.speaker =');
  });
});

describe('config monitor 字段', () => {
  test('set monitor.intervalSeconds 300:落盘数字;get 如实', async () => {
    const result = await runConfigCommand(['set', 'monitor.intervalSeconds', '300']);
    expect(result.exitCode).toBe(0);
    expect(userConfig()).toEqual({ monitor: { intervalSeconds: 300 } });
    const got = await runConfigCommand(['get', 'monitor.intervalSeconds']);
    expect(got.output).toContain('monitor.intervalSeconds = 300');
    expect(got.output).not.toContain('(默认)');
  });

  test('边界值合法:1 与 3600', async () => {
    expect((await runConfigCommand(['set', 'monitor.intervalSeconds', '1'])).exitCode).toBe(0);
    expect(userConfig()).toEqual({ monitor: { intervalSeconds: 1 } });
    expect((await runConfigCommand(['set', 'monitor.intervalSeconds', '3600'])).exitCode).toBe(0);
    expect(userConfig()).toEqual({ monitor: { intervalSeconds: 3600 } });
  });

  test('越界/非整数拒:0、3601、abc、30.5,文件不动', async () => {
    for (const bad of ['0', '3601', 'abc', '30.5', '-1']) {
      const result = await runConfigCommand(['set', 'monitor.intervalSeconds', bad]);
      expect(result.exitCode).toBe(1);
    }
    expect(userConfig()).toEqual({});
  });

  test('未设置时 get 显默认 180 带(默认)标', async () => {
    const got = await runConfigCommand(['get', 'monitor.intervalSeconds']);
    expect(got.exitCode).toBe(0);
    expect(got.output).toContain('monitor.intervalSeconds = 180(默认)');
  });

  test('list 含 monitor 一节', async () => {
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('后台任务监控(monitor)');
    expect(result.output).toContain('monitor.intervalSeconds = 180(默认)');
  });

  test('unset monitor.intervalSeconds:删后 get 显默认', async () => {
    await runConfigCommand(['set', 'monitor.intervalSeconds', '300']);
    const undone = await runConfigCommand(['unset', 'monitor.intervalSeconds']);
    expect(undone.exitCode).toBe(0);
    expect(userConfig()).toEqual({ monitor: {} });
    const got = await runConfigCommand(['get', 'monitor.intervalSeconds']);
    expect(got.output).toContain('monitor.intervalSeconds = 180(默认)');
  });

  test('get monitor 整块:单行输出', async () => {
    await runConfigCommand(['set', 'monitor.intervalSeconds', '300']);
    const got = await runConfigCommand(['get', 'monitor']);
    expect(got.exitCode).toBe(0);
    expect(got.output).toContain('monitor.intervalSeconds = 300');
    expect(got.output).not.toContain('(默认)');
  });
});

describe('config agent 字段', () => {
  test('set agent.exploreStallThreshold 60:落盘数字;get 如实', async () => {
    const result = await runConfigCommand(['set', 'agent.exploreStallThreshold', '60']);
    expect(result.exitCode).toBe(0);
    expect(userConfig()).toEqual({ agent: { exploreStallThreshold: 60 } });
    const got = await runConfigCommand(['get', 'agent.exploreStallThreshold']);
    expect(got.output).toContain('agent.exploreStallThreshold = 60');
    expect(got.output).not.toContain('(默认)');
  });

  test('边界值合法:10 与 500', async () => {
    expect((await runConfigCommand(['set', 'agent.exploreStallThreshold', '10'])).exitCode).toBe(0);
    expect(userConfig()).toEqual({ agent: { exploreStallThreshold: 10 } });
    expect((await runConfigCommand(['set', 'agent.exploreStallThreshold', '500'])).exitCode).toBe(0);
    expect(userConfig()).toEqual({ agent: { exploreStallThreshold: 500 } });
  });

  test('越界/非整数拒:9、501、abc、30.5,文件不动', async () => {
    for (const bad of ['9', '501', 'abc', '30.5', '-1']) {
      const result = await runConfigCommand(['set', 'agent.exploreStallThreshold', bad]);
      expect(result.exitCode).toBe(1);
    }
    expect(userConfig()).toEqual({});
  });

  test('未设置时 get 显默认 30 带(默认)标', async () => {
    const got = await runConfigCommand(['get', 'agent.exploreStallThreshold']);
    expect(got.exitCode).toBe(0);
    expect(got.output).toContain('agent.exploreStallThreshold = 30(默认)');
  });

  test('list 含 agent 一节', async () => {
    const result = await runConfigCommand(['list']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Agent 行为(agent)');
    expect(result.output).toContain('agent.exploreStallThreshold = 30(默认)');
  });

  test('unset agent.exploreStallThreshold:删后 get 显默认', async () => {
    await runConfigCommand(['set', 'agent.exploreStallThreshold', '60']);
    const undone = await runConfigCommand(['unset', 'agent.exploreStallThreshold']);
    expect(undone.exitCode).toBe(0);
    expect(userConfig()).toEqual({ agent: {} });
    const got = await runConfigCommand(['get', 'agent.exploreStallThreshold']);
    expect(got.output).toContain('agent.exploreStallThreshold = 30(默认)');
  });
});
