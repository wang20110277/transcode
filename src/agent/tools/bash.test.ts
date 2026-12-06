import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bashTool, bashOutputTool } from './bash.js';
import { createToolSession, type ToolSession } from './session.js';
import type { ToolContext } from './types.js';

describe('background bash', () => {
  test('run_in_background returns immediately; bash_output waits and reads the log', async () => {
    const session = createToolSession(workspace());
    const start = await bashTool.execute(
      { command: 'printf bg-done-XYZ', run_in_background: true },
      ctx(session),
    );

    expect(start).toMatch(/bg-\d+ started/);
    const id = /bg-\d+/.exec(start)![0]!;

    const output = await bashOutputTool.execute(
      { task_id: id, wait: true },
      ctx(session),
    );
    expect(output).toContain('bg-done-XYZ');
    expect(output).toMatch(/exited/);
  });

  test('bash_output without a task_id lists the background tasks', async () => {
    const dir = workspace();
    const session = createToolSession(dir);
    // 闸门替代 sleep 2:任务在被释放前确定处于 running,列表断言无竞态。
    const command = `${gate('go')} echo gated-done`;
    try {
      const start = await bashTool.execute(
        { command, run_in_background: true },
        ctx(session),
      );
      const id = /bg-\d+/.exec(start)![0]!;

      const listing = await bashOutputTool.execute({}, ctx(session));
      expect(listing).toContain(id);
      expect(listing).toContain('echo gated-done');
      expect(listing).toMatch(/running/);
    } finally {
      release(dir, 'go'); // 让闸住的任务干净退出
    }
  });

  test('bash_output rejects unknown ids', async () => {
    const session = createToolSession(workspace());
    await expect(
      bashOutputTool.execute({ task_id: 'bg-999' }, ctx(session)),
    ).rejects.toThrow(/bg-999/);
  });
});

describe('bash tool wiring', () => {
  test('description uses claudecode-style hard wording against file dumps', () => {
    const d = bashTool.description;
    expect(d).toContain('IMPORTANT');
    expect(d).toContain('NOT cat');
    expect(d).toContain('NOT sed');
    expect(d).toContain('glob');
    expect(d).toContain('write_file');
    expect(d).toContain('Never repeat');
    expect(d).toContain('absolute paths');
  });

  test('isReadOnly is wired to the analyzer', () => {
    expect(bashTool.isReadOnly?.({ command: 'cat config.py 2>/dev/null' })).toBe(true);
    expect(bashTool.isReadOnly?.({ command: 'npm install' })).toBe(false);
  });
});

const cleanups: Array<() => void> = [];
const savedEnv: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'transcode-bash-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(session: ToolSession): ToolContext {
  return { cwd: session.cwd, session };
}

// 固定睡眠做同步在全量负载下会挂(friction 2026-12-01):负载把两次输出挤进
// 同一个 data 事件、或让"运行中"的任务在断言前跑完。改事件等待:条件文件做
// 闸门,每一步只在观察到依赖条件后推进;闸门循环有上限,测试失败也不会泄漏
// 旋转的 shell。
function gate(marker: string): string {
  return `for i in {1..200}; do [ -f ${marker} ] && break; sleep 0.05; done;`;
}

function release(dir: string, marker: string): void {
  writeFileSync(path.join(dir, marker), '');
}

/** 等待条件成立:5ms 轮询,超时抛错(替代固定时长的 sleep 同步)。 */
async function until(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('test condition timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function run(session: ToolSession, command: string, input: Record<string, unknown> = {}) {
  const result = await bashTool.execute({ command, ...input }, ctx(session));
  return result;
}

describe('bash tool', () => {
  test('runs a simple command and returns its output', async () => {
    const session = createToolSession(workspace());
    const output = await run(session, 'echo hello-tools');
    expect(output).toContain('hello-tools');
    expect(output).toContain('[exit] code=0');
  });

  test('cd persists across bash calls', async () => {
    const dir = workspace();
    mkdirSync(path.join(dir, 'sub'));
    const session = createToolSession(dir);

    await run(session, 'cd sub');
    // pwd -P captures the physical path (/private/var/... on macOS).
    expect(session.cwd).toBe(path.join(realpathSync(dir), 'sub'));

    const output = await run(session, 'basename "$(pwd)"');
    expect(output).toContain('sub');
  });

  test('failed command still updates the session cwd', async () => {
    const dir = workspace();
    mkdirSync(path.join(dir, 'sub'));
    const session = createToolSession(dir);

    // A failing (non-zero) command must still update cwd; note that a literal
    // `exit N` cannot — it terminates the shell before the pwd trailer runs.
    const output = await run(session, 'cd sub && cat /nonexistent-file');
    expect(output).toContain('code=1');
    expect(session.cwd).toBe(path.join(realpathSync(dir), 'sub'));
  });

  test('injects GIT_EDITOR and TRANSCODE environment markers', async () => {
    const session = createToolSession(workspace());
    const output = await run(session, 'echo "$GIT_EDITOR/$TRANSCODE"');
    expect(output).toContain('true/1');
  });

  test('aliases from the user shell config survive via the snapshot', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'transcode-home-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(path.join(home, '.bashrc'), "alias tsmoke='echo alias-ok'\\n");
    setEnv('HOME', home);
    setEnv('SHELL', '/bin/bash');

    const session = createToolSession(workspace());
    const output = await run(session, 'tsmoke');
    expect(output).toContain('alias-ok');
  });

  test('times out long-running commands and reports it', async () => {
    const session = createToolSession(workspace());
    // 1000ms 是 timeout_ms 的 schema 下限,等待超时发生即是被测机制本身;
    // await execute()(kill→close→resolve)已是事件等待,sleep 5 只是
    // 超阈值的载荷,不是同步睡眠 —— 保留。
    const output = await run(session, 'sleep 5', { timeout_ms: 1000 });
    expect(output).toMatch(/timed out after 1000ms/);
  });

  test('truncates oversized output keeping head and tail', async () => {
    const session = createToolSession(workspace());
    const output = await run(session, "head -c 60000 /dev/zero | tr '\\0' x");
    expect(output).toContain('[35000 bytes truncated]');
    expect(output.startsWith('xxxx')).toBe(true);
    expect(output.includes('x'.repeat(10000))).toBe(true);
    expect(output.length).toBeLessThan(30000);
  });

  test('recovers to the workspace root when the cwd was deleted', async () => {
    const dir = workspace();
    const session = createToolSession(dir);
    session.cwd = path.join(dir, 'gone');

    const output = await run(session, 'basename "$(pwd)"');
    expect(output).toContain(path.basename(dir));
    expect(session.cwd).toBe(realpathSync(dir));
  });
});

describe('bash tool_progress 实时进度', () => {
  test('分阶段输出产生节流事件,\\r 已归一,事件止于 resolve 前', async () => {
    const dir = workspace();
    const session = createToolSession(dir);
    const events: Array<{ type: string; tail: string }> = [];
    // 双闸门替代命令内 sleep 0.25:echo b 只在 go1 出现后执行;子进程随后
    // 闸在 go2 上保持存活,携带 'b' 的 trailing 计时器得以发出——负载下
    // 事件可能迟到,但不可能再被提前的 close 取消(旧写法两次输出可被
    // 合并进同一个 data 事件,只剩一个事件)。
    const exec = bashTool.execute(
      { command: `printf 'x\\rY\\n'; ${gate('go1')} echo b; ${gate('go2')}` },
      { cwd: session.cwd, session, emit: (event) => events.push(event as never) },
    );

    await until(() => events.some((e) => e.type === 'tool_progress' && e.tail.includes('Y')));
    release(dir, 'go1');
    await until(() => events.some((e) => e.type === 'tool_progress' && e.tail.includes('b')));
    release(dir, 'go2');
    const output = await exec;
    expect(output).toContain('Y');
    const tails = events.filter((e) => e.type === 'tool_progress').map((e) => e.tail);
    expect(tails.length).toBeGreaterThanOrEqual(2);
    expect(tails[0]).toContain('Y');
    expect(tails[0]).not.toContain('\r');
    expect(tails[tails.length - 1]).toContain('b');
    // 事件全部先于 execute 的 resolve:尾值即终态
    expect(tails[tails.length - 1]).not.toContain('[exit]');
  });

  test('静默命令零发射', async () => {
    const session = createToolSession(workspace());
    const events: Array<{ type: string }> = [];
    // 节流只在 push 时发射:零输出即零事件,与运行时长无关,无需真实等待。
    await bashTool.execute(
      { command: 'true' },
      { cwd: session.cwd, session, emit: (event) => events.push(event as never) },
    );
    expect(events.filter((e) => e.type === 'tool_progress')).toHaveLength(0);
  });
});

describe('snapshot 基线钩', () => {
  test('非只读命令触发 ensureGitBaseline+noteExternal;只读命令不触发', async () => {
    const dir = workspace();
    const session = createToolSession(dir);
    const calls: Array<{ method: string; arg?: string }> = [];
    const snapshot = {
      ensureGitBaseline: () => { calls.push({ method: 'ensureGitBaseline' }); return Promise.resolve(); },
      noteExternal: (t: string) => { calls.push({ method: 'noteExternal', arg: t }) },
    } as unknown as import('../../snapshots/engine.js').TurnSnapshot;
    await bashTool.execute({ command: 'echo hi' }, { cwd: dir, session, snapshot });
    expect(calls).toEqual([]);
    await bashTool.execute({ command: 'echo x > mut.txt' }, { cwd: dir, session, snapshot });
    expect(calls).toEqual([
      { method: 'ensureGitBaseline' },
      { method: 'noteExternal', arg: 'bash' },
    ]);
  });
});
