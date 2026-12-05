import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { resetPermissionMode } from '../agent/permission.js';
import type { SessionStats } from '../sessions/stats.js';

/**
 * Queue/shadow integration at the REPL seam (deferred Minors #61/#39):
 * a mock warmup turn, then a synchronous two-Enter burst that interleaves
 * two slash chains at their fs-resolution awaits — the window where
 * runChat's busy guard re-queues a dispatch whose slash event was already
 * recorded at handleSubmit entry (the #61 double count), and the
 * shadow-note staleness where handleSubmit's deps miss customCmds (#39).
 *
 * Harness copied from session-stats.integration.test.ts + clear-command's
 * chdir (fixtures under a tmp project root; skill/command homes redirected
 * so nothing real is scanned or symlinked).
 */
const TURN_TEST_TIMEOUT_MS = 20_000;
const turnTest = (name: string, run: () => Promise<void>) => test(name, run, TURN_TEST_TIMEOUT_MS);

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
  // Hermetic discovery: every skills/commands home points under the tmp
  // root, so no real user directory is scanned and the compat-hub sync
  // materializes its symlinks inside the fixture.
  'TRANSCODE_SKILLS_HOME',
  'TRANSCODE_AGENTS_HOME',
  'TRANSCODE_CLAUDE_HOME',
  'TRANSCODE_CODEX_HOME',
  'TRANSCODE_COMMANDS_HOME',
  'TRANSCODE_CLAUDE_COMMANDS_HOME',
];
const mounted: ReturnType<typeof render>[] = [];

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let statsDir: string;
let realCwd: string;

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  const { default: REPL } = await import('./REPL.js');
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: root },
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

function readStats(): SessionStats {
  const files = jsonFilesUnder(statsDir);
  expect(files).toHaveLength(1);
  return JSON.parse(readFileSync(files[0]!, 'utf8')) as SessionStats;
}

beforeEach(() => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), 'transcode-queue-slash-'));
  const commands = path.join(root, '.transcode', 'commands');
  const skill = path.join(root, '.transcode', 'skills', 'skillz');
  mkdirSync(commands, { recursive: true });
  mkdirSync(skill, { recursive: true });
  // fast: the custom command whose chain is fast (scan + hit + cached
  // import); skillz: the skill whose chain is slower (scan + miss + skills
  // scan + hit) — the burst exploits that difference.
  writeFileSync(path.join(commands, 'fast.md'), 'FAST-BODY');
  // help + zzd: the #39 shadow fixture (builtin-name clash + load marker).
  writeFileSync(path.join(commands, 'help.md'), 'HELP-CUSTOM-BODY');
  writeFileSync(path.join(commands, 'zzd.md'), 'ZZD-BODY');
  // SKILL.md is skipped without frontmatter (parseSkillFile returns null).
  writeFileSync(path.join(skill, 'SKILL.md'), '---\ndescription: probe\n---\nSKILLZ-BODY\n');
  const home = path.join(root, 'home');
  for (const dir of [
    'skills',
    'commands',
    'agents',
    'claude',
    'codex',
    'claude-commands',
  ]) {
    mkdirSync(path.join(home, dir), { recursive: true });
  }
  process.env.TRANSCODE_SKILLS_HOME = path.join(home, 'skills');
  process.env.TRANSCODE_AGENTS_HOME = path.join(home, 'agents');
  process.env.TRANSCODE_CLAUDE_HOME = path.join(home, 'claude');
  process.env.TRANSCODE_CODEX_HOME = path.join(home, 'codex');
  process.env.TRANSCODE_COMMANDS_HOME = path.join(home, 'commands');
  process.env.TRANSCODE_CLAUDE_COMMANDS_HOME = path.join(home, 'claude-commands');

  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, JSON.stringify({}));
  statsDir = path.join(root, 'stats');
  process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
  process.env.TRANSCODE_USER_DIR = path.join(home, 'user');
  process.env.TRANSCODE_STATS_DIR = statsDir;
  process.env.TRANSCODE_MOCK = '1';
  process.env.TRANSCODE_PERMISSION_MODE = 'auto';
  resetPermissionMode();
  realCwd = process.cwd();
  process.chdir(root);
});

afterEach(() => {
  process.chdir(realCwd);
  for (const instance of mounted.splice(0)) instance.unmount();
  for (const name of DIR_OVERRIDES) delete process.env[name];
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  resetPermissionMode();
  rmSync(root, { recursive: true, force: true });
});

describe('queue slash accounting at the REPL seam', () => {
  // The #61 double count lives in the runChat busy-guard re-queue of an
  // already-recorded slash dispatch — reachable only through a µs-scale
  // Enter/resolve interleave that stdin timing cannot drive determinately
  // (ink-testing-library dispatches writes asynchronously; the same gap
  // that froze the queue in earlier choreography attempts). The guard's
  // contract is therefore pinned at the reducer seam (input-queue.test.ts
  // slashCounted 契约); this test holds the timing-robust invariant the
  // fix must NOT break: every user dispatch through the busy-Enter queue
  // records exactly one slash event, however the Enters interleave.
  turnTest('忙时排队的 slash 每次用户派发恰好记一次账(防过度修复不变量)', async () => {
    const instance = await mount();

    // Three rapid dispatches while turns are in flight: each Enter either
    // lands idle (direct submit) or while busy (keydown enqueues the raw
    // form; the natural-end continuation replays it) — every interleaving
    // must run each dispatch exactly once and count it exactly once.
    await submit(instance, 'MOCK_TOOL_BASH first round');
    // 'generating' proves the turn is live (busy=true): chars typed now
    // land in the box while busy — the legit queueing flow. Settling
    // between writes matters: a write burst coalesces with the pending
    // Enter chunk and ink misparses it (the submit() comment's warning).
    await until(() => frame(instance).includes('generating'));
    for (const ch of '/skillz') instance.stdin.write(ch);
    await settle(40);
    instance.stdin.write('\r');
    // However the Enter interleaves (direct submit if the turn already
    // ended, busy-Enqueue + continuation replay if not), the dispatch must
    // run and count exactly once.
    await until(() => frame(instance).includes('SKILLZ-BODY'));
    await settle(300);
    await submit(instance, '/fast');
    await until(() => frame(instance).includes('FAST-BODY'));
    await settle(300);

    await until(
      () =>
        frame(instance).includes('tool completed') &&
        frame(instance).includes('SKILLZ-BODY') &&
        frame(instance).includes('FAST-BODY'),
    );
    // Let the last turn's finally clear busy before /exit (a busy /exit
    // would be queued instead of flushing).
    await settle(400);

    await submit(instance, '/exit');
    await until(() => jsonFilesUnder(statsDir).length > 0);

    const stats = readStats();
    expect(stats.rounds).toBe(3);
    expect(stats.skills).toEqual({ skillz: 1, fast: 1, exit: 1 });
  });

  turnTest('同名自定义命令被内置遮蔽时提示可见(#39)', async () => {
    const instance = await mount();

    // '/' opens the popup; the zzd row appears only after the async
    // discovery has loaded customCmds into state.
    // #65: rows are keyed by bare name — builtin and custom 'help' collide.
    // The duplicate-key React warning is captured and must be absent.
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      instance.stdin.write('/');
      await until(() => frame(instance).includes('zzd'));
    } finally {
      console.error = origError;
    }
    expect(errors.filter(e => e.includes('same key'))).toEqual([]);

    // Trailing space: no candidate starts with 'help ' so the popup is
    // suppressed and Enter submits (a lone exact match would complete).
    // submit() settles before '\r' so the popup memo has re-rendered with
    // the trailing space — a same-write Enter hits the completion branch.
    await submit(instance, 'help ');
    await until(() => frame(instance).includes('List and switch model'));

    // The builtin /help output landed AND the shadow note shows — the note
    // reads customCmds, which must be live in handleSubmit's closure (the
    // deps gap left it stale-empty forever).
    expect(frame(instance)).toContain('同名命令 /help 被内置命令遮蔽');
  });
});

describe('paste-token round-trips at the REPL seam (#63)', () => {
  turnTest('/resume 回放超 10k 回显走截断渲染(头尾保留,中段折叠)', async () => {
    const instance = await mount();

    // ~12k echo over 6 lines: the landed input echo renders folded.
    const big = Array.from({ length: 6 }, (_, i) => `R${i}-` + 'k'.repeat(2000)).join('\n');
    instance.stdin.emit('paste', big);
    instance.stdin.write('\r');
    await until(() => frame(instance).includes('[mock]'));
    await settle(300);
    expect(frame(instance)).toMatch(/… \+\d+ lines …/);

    await submit(instance, '/exit');
    await until(() => jsonFilesUnder(statsDir).length > 0);
    instance.unmount();

    // A fresh REPL over the same dirs: /resume picks the session back up
    // and the replayed echo still goes through the truncating render.
    const second = await mount();
    await submit(second, '/resume');
    // The picker row carries the session title — the echo head.
    await until(() => frame(second).includes('R0-'));
    second.stdin.write('\r');
    await until(() => /… \+\d+ lines …/.test(frame(second)));
    expect(frame(second)).toContain('R0-');
  });
});

describe('quote-aware slash args at the REPL seam (#36)', () => {
  turnTest('引号内的空格参数作为单参传给命令($ARGUMENTS 收到去引号全文)', async () => {
    const qcmd = path.join(root, '.transcode', 'commands');
    writeFileSync(path.join(qcmd, 'q.md'), '---\ndescription: q\n---\nQ=$ARGUMENTS');
    const instance = await mount();
    // 旧拆参:"two 与 words" 带着字面引号分开传;$ARGUMENTS 拼回 '"two words"'
    await submit(instance, '/q "two words"');
    await until(() => frame(instance).includes('Q='));
    const f = frame(instance);
    expect(f).toContain('Q=two words');
    expect(f).not.toContain('Q="two');
    // 不带引号的行为不变:多空白仍拆多参(until 不报错,断言钉结果)
    await submit(instance, '/q plain  args');
    await until(() => (frame(instance).match(/Q=plain args/g) ?? []).length > 0);
    expect(frame(instance).match(/Q=plain args/g)).not.toBeNull();
  });
});
