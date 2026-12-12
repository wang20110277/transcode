import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { resetPermissionMode } from './agent/permission.js';
import { projectSlugDir } from './sessions/store.js';
import type { SessionEvent, SessionStats } from './sessions/stats.js';

/**
 * Session-stats wiring at the REPL seam: one mock round accumulates events on
 * the session record, and /exit folds them into a stats file under
 * TRANSCODE_STATS_DIR. The harness is copied from
 * permission-rules.integration.test.ts (env isolation + credential cleanup +
 * turnTest): bun stops a test after 5s by default while a turn under full
 * suite load can take much longer, and nothing here may reach a real endpoint.
 */
const TURN_TEST_TIMEOUT_MS = 20_000;
const turnTest = (name: string, run: () => Promise<void>) => test(name, run, TURN_TEST_TIMEOUT_MS);

/**
 * Credential and gateway variables inherited from the developer's shell.
 * They must not leak into this file: nothing here should ever be able to
 * reach a real endpoint.
 */
const ISOLATED_ENV = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'TRANSCODE_MODEL',
  'TRANSCODE_API_KEY',
];
const DIR_OVERRIDES = [
  'TRANSCODE_CONFIG_PATH',
  'TRANSCODE_SESSIONS_DIR',
  'TRANSCODE_USER_DIR',
  'TRANSCODE_STATS_DIR',
  'TRANSCODE_MOCK',
  'TRANSCODE_PERMISSION_MODE',
];
const mounted: ReturnType<typeof render>[] = [];

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let sessionsDir: string;
let statsDir: string;
let savedCwd: string;

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls until the condition holds; a timeout lets the caller's assertion
 * report the stale state. A turn can take longer than a few seconds while
 * the whole suite runs.
 */
async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await settle(40);
  }
}

/** ink-testing-library returns raw ANSI; strip SGR so coloured spans compare as text. */
const frame = (instance: ReturnType<typeof render>): string =>
  (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');

async function mount(): Promise<ReturnType<typeof render>> {
  const { default: REPL } = await import('./screens/REPL.js');
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
    }),
  );
  mounted.push(instance);
  await settle();
  return instance;
}

/** Types text, lets the handlers see it, then presses Enter (a burst would hit the slash popup). */
async function submit(instance: ReturnType<typeof render>, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  await settle(40);
  instance.stdin.write('\r');
}

/** Every *.json under a dir — both trees are <root>/<project-slug>/<uuid>.json. */
function jsonFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...jsonFilesUnder(full));
    else if (entry.name.endsWith('.json')) files.push(full);
  }
  return files;
}

beforeEach(() => {
  savedCwd = process.cwd();
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), 'transcode-session-stats-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, JSON.stringify({}));
  sessionsDir = path.join(root, 'sessions');
  statsDir = path.join(root, 'stats');
  process.env.TRANSCODE_SESSIONS_DIR = sessionsDir;
  process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
  process.env.TRANSCODE_STATS_DIR = statsDir;
  // The mock loop needs no provider. Auto mode keeps the mock's echo call
  // away from the human question, so the round carries no permission events.
  process.env.TRANSCODE_MOCK = '1';
  process.env.TRANSCODE_PERMISSION_MODE = 'auto';
  resetPermissionMode();
});

afterEach(() => {
  // Cross-project tests chdir; bun runs the whole suite in one process, so
  // the original cwd must return before the temp root is removed.
  process.chdir(savedCwd);
  for (const instance of mounted.splice(0)) instance.unmount();
  for (const name of DIR_OVERRIDES) delete process.env[name];
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  resetPermissionMode();
  rmSync(root, { recursive: true, force: true });
});

describe('session stats at the REPL seam', () => {
  turnTest('a mock round then /exit persists session events and folds a stats file', async () => {
    const instance = await mount();

    // One round through the mock loop: a bash toolCall event + roundEnd.
    await submit(instance, 'MOCK_TOOL_BASH run a command');
    await until(() => frame(instance).includes('[mock] tool completed: mock-tool-ok'));
    // persist() has run once the session file exists; give the turn's finally
    // a beat to clear busy before the next submission.
    await until(() => jsonFilesUnder(sessionsDir).length > 0);
    await settle(200);

    // /exit goes through the slash dispatch and flushes stats on the way out.
    await submit(instance, '/exit');
    await until(() => jsonFilesUnder(statsDir).length > 0);

    const statsFiles = jsonFilesUnder(statsDir);
    expect(statsFiles).toHaveLength(1);
    const stats = JSON.parse(readFileSync(statsFiles[0]!, 'utf8')) as SessionStats;

    expect(stats.schema).toBe(2);
    // One round = one runAgentLoop call; /exit runs no loop.
    expect(stats.rounds).toBe(1);
    expect(stats.coverage).toBe('full');
    // The mock model reports no usage_metadata, so every token counter is 0;
    // streamMs is a real measured duration (present but nondeterministic).
    expect(stats.tokens.input).toBe(0);
    expect(stats.tokens.output).toBe(0);
    expect(stats.tokens.cacheRead).toBe(0);
    expect(stats.tokens.unknownCalls).toBe(0);
    expect(stats.tokens.streamMs).toBeGreaterThanOrEqual(0);
    expect(stats.models).toEqual({});
    // The mock bash branch's toolCall event; the object is the first two
    // words of the command ("echo mock-tool-ok").
    expect(stats.tools).toEqual({
      bash: { count: 1, errors: 0, objects: ['echo mock-tool-ok'] },
    });
    // The /exit dispatch was recorded before the flush (the stats schema
    // counts slash commands under `skills`).
    expect(stats.skills).toEqual({ exit: 1 });
    // Auto mode: the mock echo never reaches a human question.
    expect(stats.permissions).toEqual({
      ask: 0,
      allowed: 0,
      denied: 0,
      alwaysAllowed: 0,
      alwaysDenied: 0,
      byTool: {},
      repeatAsks: [],
    });
    expect(stats.compactions).toBe(0);

    // The session record on disk carries the same events (resume continuity):
    // toolCall(bash) + roundEnd from the round, slash(exit) from the flush.
    const sessionFiles = jsonFilesUnder(sessionsDir);
    expect(sessionFiles).toHaveLength(1);
    const record = JSON.parse(readFileSync(sessionFiles[0]!, 'utf8')) as {
      id: string;
      events?: SessionEvent[];
    };
    expect(record.id).toBe(stats.sessionId);
    const events = record.events ?? [];
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.filter((event) => event.type === 'toolCall' && event.name === 'bash')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'roundEnd')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'slash' && event.name === 'exit')).toHaveLength(1);
  });

  turnTest('a mock round shows the ctx gauge but no token line (no usage events)', async () => {
    const instance = await mount();

    await submit(instance, 'MOCK_TOOL_BASH run a command');
    await until(() => frame(instance).includes('[mock] tool completed: mock-tool-ok'));
    await until(() => jsonFilesUnder(sessionsDir).length > 0);
    await settle(200);

    // The mode line carries the ctx gauge once a round has filled the
    // transcript (default budget applies for the stub model).
    const settledFrame = frame(instance);
    expect(settledFrame).toMatch(/ctx \d+%/);
    // The mock model reports no usage_metadata → zero usage events → the
    // round tail must not print a Σ line.
    expect(settledFrame).not.toContain('Σ');
  });

  turnTest('an early-return builtin (/compact config view) also records a slash event', async () => {
    const instance = await mount();

    // A round first: the exit flush only fires once a conversation exists.
    await submit(instance, 'MOCK_TOOL_BASH run a command');
    await until(() => frame(instance).includes('[mock] tool completed: mock-tool-ok'));
    await until(() => jsonFilesUnder(sessionsDir).length > 0);
    await settle(200);

    // Bare /compact only prints the context-budget config and returns long
    // before the findCommand chain — the push must happen before the
    // early-return builtin branches to be counted.
    await submit(instance, '/compact');
    await until(() => frame(instance).includes('上下文预算'));
    await settle(200);

    await submit(instance, '/exit');
    await until(() => jsonFilesUnder(statsDir).length > 0);

    const statsFiles = jsonFilesUnder(statsDir);
    expect(statsFiles).toHaveLength(1);
    const stats = JSON.parse(readFileSync(statsFiles[0]!, 'utf8')) as SessionStats;
    // Both dispatches were recorded: the early-return builtin and /exit.
    expect(stats.skills).toEqual({ compact: 1, exit: 1 });
  });
});

describe('/resume 切走前落旧会话统计', () => {
  turnTest('切走时活动会话的 stats 落盘且 coverage partial', async () => {
    const instance = await mount();
    await submit(instance, '第一轮独有内容');
    await until(() => frame(instance).includes('[mock]'));
    await submit(instance, '/new');
    await until(() => frame(instance).includes('已开始新对话'));
    await submit(instance, '第二轮独有内容');
    await until(() => frame(instance).includes('[mock]'));
    await settle(300);
    // An argumented /resume skips the popup's Enter-as-completion branch
    // (candidates are empty once the query has a space) and submits
    // directly; a busy-time submit would queue and re-parse on drain
    // (0.23.0), so either path dispatches the command.
    await submit(instance, '/resume 1');
    await until(() => frame(instance).includes('已恢复'));
    const statsFiles = jsonFilesUnder(statsDir);
    expect(statsFiles.length).toBe(2);
    const stats = statsFiles.map(f => JSON.parse(readFileSync(f, 'utf8')) as SessionStats);
    const switchedAway = stats.find(s => (s.title ?? '').includes('第二轮独有'));
    expect(switchedAway).toBeDefined();
    expect(switchedAway!.coverage).toBe('partial');
    expect(switchedAway!.rounds).toBe(1);
    // #78:与 /new 同律——/resume 是导航动作,不属于被切走会话的使用,
    // 切走的旧会话不记 skills.resume。
    expect(switchedAway!.skills).toEqual({});
  });
});

describe('/resume 切走(空事件)', () => {
  turnTest('活动会话无事件时切走不写 stats 文件', async () => {
    const instance = await mount();
    await submit(instance, '第一轮内容甲');
    await until(() => frame(instance).includes('[mock]'));
    await submit(instance, '/new');
    await until(() => frame(instance).includes('已开始新对话'));
    // B 从未跑过轮次:切走(resume 回 A)不得写 B 的 stats——只有 A 一份。
    await submit(instance, '/resume 第一轮内容甲');
    await until(() => frame(instance).includes('已恢复'));
    expect(jsonFilesUnder(statsDir)).toHaveLength(1);
  });
});

describe('跨项目 /resume 的 stats 归属(#83)', () => {
  turnTest('会话 stats 始终落在出生项目目录,不随恢复目录双写', async () => {
    // 会话生于项目 A;之后从项目 B 恢复继续并退出。stats 的归属目录
    // 必须钉在出生项目:否则同一 session 在两个 slug 目录各有一份,
    // 报表按目录聚合即双计。/resume <参数> 经 listSessions() 跨项目检索。
    const projectA = path.join(root, 'project-a');
    const projectB = path.join(root, 'project-b');
    mkdirSync(projectA);
    mkdirSync(projectB);

    process.chdir(projectA);
    const cwdA = process.cwd();
    let instance = await mount();
    await submit(instance, '跨项目标记甲');
    await until(() => frame(instance).includes('[mock]'));
    await submit(instance, '/exit');
    await until(() => jsonFilesUnder(statsDir).length > 0);
    instance.unmount();

    process.chdir(projectB);
    const cwdB = process.cwd();
    instance = await mount();
    await submit(instance, '/resume 跨项目标记甲');
    await until(() => frame(instance).includes('已恢复'));
    await submit(instance, '/exit');
    // The phase-2 flush saves the session record under B's slug right
    // before the stats write — that file appearing means the flush ran.
    await until(() => jsonFilesUnder(sessionsDir).some((f) => f.includes(projectSlugDir(cwdB))));
    // Positive tripwire: without this the "one file" assertions below could
    // pass vacuously if the phase-2 flush silently never ran.
    expect(jsonFilesUnder(sessionsDir).some((f) => f.includes(projectSlugDir(cwdB)))).toBe(true);
    await settle(200);
    instance.unmount();

    const statsFiles = jsonFilesUnder(statsDir);
    // 一份,且在出生项目的目录里。
    expect(statsFiles).toHaveLength(1);
    const stats = JSON.parse(readFileSync(statsFiles[0]!, 'utf8')) as SessionStats;
    expect(stats.cwd).toBe(cwdA);
    expect(path.dirname(statsFiles[0]!).includes(projectSlugDir(cwdA))).toBe(true);
  });
});
