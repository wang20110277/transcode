import { describe, expect, test, beforeAll, afterAll, mock } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { AIMessageChunk } from '@langchain/core/messages';

/**
 * REPL-level integration test: a scripted model streams a final text answer
 * after tool calls; the landed static entry MUST contain that reply text.
 * This is the seam where "reply vanished from the landed entry" lived.
 */

const textEvents: string[] = [];
/** Captured generateTitle prompt: pins WHICH form the title model receives. */
let titlePrompt = '';
/** Captured monitor-wake stream input: the bg-monitor test asserts the
 * injected [系统通告] wake prompt actually reached the model. */
let bgWakeInput = '';
/** BG-ECHO coverage: stays '' when the queued wake is correctly dropped
 * (register-then-wait consumed it in-turn); anything else means the echo
 * leaked into an extra turn. */
let bgEchoWakeInput = '';
let real: typeof import('../provider/provider.js');

beforeAll(async () => {
  // Override ONLY createModel; re-export the real module for everything else.
  // A COPY of the exports: mock.module replaces a loaded module's exports in
  // place, so the namespace object itself would turn into the mock.
  real = { ...(await import('../provider/provider.js')) };
  let call = 0;
  // The shared `call` counter keeps rising across every test in this file,
  // so the PERM-MARK branch needs its own per-scenario counter to reliably
  // emit the write_file round first and the closing text second.
  let permCall = 0;
  // BG-MON coverage: same per-scenario reason as permCall — this branch
  // runs its own three-round script (bg spawn + register, ack, wake).
  let bgMonCall = 0;
  // BG-ECHO coverage (register-then-wait echo suppression): round 1 spawns
  // a bg task, registers a monitor, then WAITS in the same turn; the exit
  // queues a wake while busy, the wait consumes the registration and hands
  // the model the summary, round 2 closes — the queued wake must be
  // dropped at queue replay, never reaching the model.
  let bgEchoCall = 0;
  // TODO-PANEL coverage: round 1 writes a 6-item todo list (1 completed,
  // item 5 in progress), round 2 closes with text. The folded panel must
  // show only the header + active step; the old full-list render would put
  // EVERY item's content into the transcript.
  let todoCall = 0;
  const scriptedModel = {
    config: { name: 'Stub Model' },
    model: {
      // generateTitle path: capture the prompt so tests can pin that the
      // title model reads the expanded paste content, never the token form.
      invoke: async (input: string) => {
        titlePrompt = input;
        return { content: '标题完成' };
      },
      bindTools: () => ({
        async stream(input: unknown) {
          call++;
          // #63 busy-echo coverage: a prompt whose content carries the
          // SLOW-MARK line stalls the first chunk long enough for the test
          // to observe the busy echo mid-turn. Other prompts stream on.
          if (JSON.stringify(input).includes('SLOW-MARK')) {
            await new Promise((resolve) => setTimeout(resolve, 700));
          }
          // Heartbeat coverage: a longer stall spans the 1s tick so the
          // generating line's elapsed counter is observable mid-turn.
          if (JSON.stringify(input).includes('SLOW2-MARK')) {
            await new Promise((resolve) => setTimeout(resolve, 1600));
          }
          // Permission-wait bell coverage: prompts carrying PERM-MARK get a
          // write_file call (round 1) that must pass the permission gate.
          if (JSON.stringify(input).includes('PERM-MARK')) {
            permCall++;
            const permRounds = [
              [
                new AIMessageChunk({
                  content: '',
                  tool_call_chunks: [
                    {
                      id: 'p1',
                      name: 'write_file',
                      args: '{"path":"/tmp/transcode-repl-it-perm.txt","content":"x"}',
                      index: 0,
                    },
                  ],
                }),
              ],
              [new AIMessageChunk({ content: '权限测试收尾。' })],
            ];
            return (async function* () {
              for (const chunk of permRounds[Math.min(permCall, 2) - 1]!) yield chunk;
            })();
          }
          // Error-turn bell coverage: prompts carrying ERR-MARK fail the
          // stream; the loop retries twice, then ends with stopReason
          // stream_error (returned, not thrown — the round tail carries ⚠).
          if (JSON.stringify(input).includes('ERR-MARK')) {
            throw new Error('模拟失败');
          }
          // BG-MON coverage (monitor wake seam, end to end): round 1 starts
          // a real bg task and registers a monitor, round 2 acknowledges
          // and ends the turn; the task's exit must inject the synthetic
          // prompt, and the wake turn — THIS branch's notification case —
          // must receive it (pinned via bgWakeInput).
          if (JSON.stringify(input).includes('BG-MON')) {
            bgMonCall += 1;
            const history = JSON.stringify(input);
            if (history.includes('[系统通告] 后台任务')) {
              bgWakeInput = history;
              const wakeChunks = [new AIMessageChunk({ content: '收到退出通知,我来看看结果。' })];
              return (async function* () {
                for (const chunk of wakeChunks) yield chunk;
              })();
            }
            if (bgMonCall === 1) {
              const spawnChunks = [
                new AIMessageChunk({ content: '先起个后台任务并挂上监控。' }),
                new AIMessageChunk({
                  content: '',
                  tool_call_chunks: [
                    {
                      id: 'bg1', name: 'bash',
                      args: '{"command":"sleep 0.6","run_in_background":true}', index: 0,
                    },
                    { id: 'bg2', name: 'monitor', args: '{"task_id":"bg-1"}', index: 1 },
                  ],
                }),
              ];
              return (async function* () {
                for (const chunk of spawnChunks) yield chunk;
              })();
            }
            const ackChunks = [new AIMessageChunk({ content: '监控已挂,等它退出叫我。' })];
            return (async function* () {
              for (const chunk of ackChunks) yield chunk;
            })();
          }
          if (JSON.stringify(input).includes('BG-ECHO')) {
            bgEchoCall += 1;
            const history = JSON.stringify(input);
            if (history.includes('[系统通告] 后台任务')) {
              bgEchoWakeInput = history;
              const echoChunks = [new AIMessageChunk({ content: '不该被唤醒:回声漏进来了。' })];
              return (async function* () {
                for (const chunk of echoChunks) yield chunk;
              })();
            }
            if (bgEchoCall === 1) {
              const spawnChunks = [
                new AIMessageChunk({ content: '注册后原地等待结果。' }),
                new AIMessageChunk({
                  content: '',
                  tool_call_chunks: [
                    {
                      id: 'be1', name: 'bash',
                      args: '{"command":"sleep 0.5","run_in_background":true}', index: 0,
                    },
                    { id: 'be2', name: 'monitor', args: '{"task_id":"bg-1"}', index: 1 },
                    { id: 'be3', name: 'monitor', args: '{"task_id":"bg-1","wait":true}', index: 2 },
                  ],
                }),
              ];
              return (async function* () {
                for (const chunk of spawnChunks) yield chunk;
              })();
            }
            const closeChunks = [new AIMessageChunk({ content: '等到结果了,回合收尾。' })];
            return (async function* () {
              for (const chunk of closeChunks) yield chunk;
            })();
          }
          if (JSON.stringify(input).includes('TODO-PANEL')) {
            todoCall++;
            const todoRounds = [
              [
                new AIMessageChunk({ content: '先列清单再动手。' }),
                new AIMessageChunk({
                  content: '',
                  tool_call_chunks: [
                    {
                      id: 'tw1',
                      name: 'todo_write',
                      args: JSON.stringify({
                        todos: [
                          { content: '第一步', status: 'completed' },
                          { content: '第二步', status: 'pending' },
                          { content: '第三步', status: 'pending' },
                          { content: '第四步', status: 'pending' },
                          { content: '第五步', status: 'in_progress' },
                          { content: '第六步', status: 'pending' },
                        ],
                      }),
                      index: 0,
                    },
                  ],
                }),
              ],
              [new AIMessageChunk({ content: '清单面板测试收尾。' })],
            ];
            return (async function* () {
              for (const chunk of todoRounds[Math.min(todoCall, 2) - 1]!) yield chunk;
            })();
          }
          // Exact user shape: round 1 = intro text + two tool calls,
          // round 2 = final answer text after the last tool result.
          const rounds = [
            [
              new AIMessageChunk({ content: '我来看一下项目结构和关键文件。' }),
              new AIMessageChunk({
                content: '',
                tool_call_chunks: [
                  { id: 'c1', name: 'glob', args: '{"pattern":"**/*"}', index: 0 },
                  { id: 'c2', name: 'read_file', args: '{"path":"package.json"}', index: 1 },
                ],
              }),
            ],
            [new AIMessageChunk({ content: '这个项目用 Vite + React,是一个示例应用。' })],
          ];
          const chunks = rounds[Math.min(call, 2) - 1]!;
          return (async function* () {
            for (const chunk of chunks) yield chunk;
          })();
        },
      }),
    },
  };
  mock.module('../provider/provider.js', () => ({
    ...real,
    createModel: () => scriptedModel,
  }));
});

// mock.module is process-wide and neither mock.restore() nor a later bun
// file boundary undoes it, and bun runs test files in sorted order: put the
// real exports back, or every later file gets the scripted model.
afterAll(() => {
  mock.module('../provider/provider.js', () => real);
});

function pressEnter(instance: ReturnType<typeof render>, text: string): void {
  // Type each character, then a carriage return (raw-mode Enter).
  for (const ch of text) instance.stdin.write(ch);
  instance.stdin.write('\r');
}

/** Occurrence count: the exactly-once discriminator for one-turn-per-submit
 *  semantics (#57) — toContain alone stays green when every line fired its
 *  own turn, because the scripted model returns the same final answer for
 *  call 3+ (rounds[min(call,2)-1]). */
const occurrences = (frame: string, needle: string): number =>
  frame.split(needle).length - 1;

describe('REPL turn landing (static architecture)', () => {
  test('回复文本必须出现在落地条目中', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      pressEnter(instance, '帮我看下框架');
      // The scripted model is instant, but the throttle/land pipeline needs a
      // few macrotasks — a fixed sleep raced the landing under full-suite
      // load (observed failing in back-to-back whole-suite runs while passing
      // isolated). Poll with a deadline instead, like turnTest's convention.
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (
        Date.now() < deadline &&
        !frame.includes('Vite + React,是一个示例应用。')
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      textEvents.push(frame);
      expect(frame).toContain('帮我看下框架');
      // THE assertion that failed in production: the model's reply text
      // must survive into the landed entry — and exactly once: a second
      // turn would re-emit it (#57).
      expect(frame).toContain('Vite + React,是一个示例应用。');
      expect(occurrences(frame, 'Vite + React,是一个示例应用。')).toBe(1);
      expect(frame).toContain('我来看一下项目结构和关键文件。');
      // 工具标题行加粗落进最终帧(SGR 1 开、22 关;本用例是进程内首个
      // 轮次,存根的共享 call 计数走到 tools 轮,后续用例的轮次只有文本)。
      expect(frame).toMatch(/\x1b\[1m⚙ [^\n]*\x1b\[22m/);
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });

  test('粘贴的多行文本一次回车作为一条消息(不被按行拆成多轮)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-paste-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-paste-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      // Bracketed paste: the whole multi-line blob is ONE paste event —
      // newlines are data, never Enter.
      instance.stdin.emit('paste', '第一行\n第二行\n第三行');
      // One Enter submits the whole buffer as one message.
      instance.stdin.write('\r');
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes('Vite + React,是一个示例应用。')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      // All three lines landed together in the SAME '>' echo (one entry):
      // the old per-line Enter behavior would have fired three turns and
      // the input echo of the later lines would never co-exist in one
      // landed frame section.
      expect(frame).toContain('第一行');
      expect(frame).toContain('第二行');
      expect(frame).toContain('第三行');
      expect(frame).toContain('Vite + React,是一个示例应用。');
      // One submit = one turn: the per-line-Enter regression would fire
      // three turns and re-emit the scripted reply each time (#57).
      expect(occurrences(frame, 'Vite + React,是一个示例应用。')).toBe(1);
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-paste-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });

  test('粘贴轮:框内只见 token,落地回显与标题提示词读展开文', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-token-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-token-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      // 3 newlines > threshold: the box holds only the token.
      instance.stdin.emit('paste', '标题轮第一行内容\n第二行\n第三行\n第四行尾部');
      let frame = instance.lastFrame() ?? '';
      expect(frame).toContain('[Pasted text #1 +3 lines]');
      instance.stdin.write('\r');
      const deadline = Date.now() + 8000;
      while (
        Date.now() < deadline &&
        (!titlePrompt || !frame.includes('第四行尾部'))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      // Landed echo shows the expanded content — the tail line only ever
      // existed inside the paste, never in the token. Each exactly once:
      // a per-line split would land several echoes and repeat them (#57).
      expect(frame).toContain('标题轮第一行内容');
      expect(occurrences(frame, '标题轮第一行内容')).toBe(1);
      expect(frame).toContain('第四行尾部');
      expect(occurrences(frame, '第四行尾部')).toBe(1);
      // After landing, no surface renders the token form anymore.
      expect(frame).not.toContain('[Pasted text #1');
      // The title model reads the expanded head, not "[Pasted text #…]".
      expect(titlePrompt).toContain('标题轮第一行内容');
      expect(titlePrompt).not.toContain('[Pasted text');
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-token-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });

  test('忙时回显保持 token:生成中框外回显只显 token,不泄展开文(#63)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-busy-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-busy-sessions';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-busy-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      // The SLOW-MARK line stalls the scripted model's first chunk for
      // 700ms — the busy window this test observes.
      instance.stdin.emit('paste', 'SLOW-MARK 忙时第一行\n第二行\n第三行\n收尾尾部行');
      let frame = instance.lastFrame() ?? '';
      expect(frame).toContain('[Pasted text #1');
      instance.stdin.write('\r');
      const deadline = Date.now() + 8000;
      frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes('generating')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        frame = instance.lastFrame() ?? '';
      }
      // Mid-turn: the busy echo carries the compact token only — the
      // expanded paste must not leak into any live surface.
      expect(frame).toContain('[Pasted text #1');
      expect(frame).not.toContain('收尾尾部行');
      // …and the turn lands with the expanded echo, token gone everywhere.
      while (Date.now() < deadline && !frame.includes('收尾尾部行')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        frame = instance.lastFrame() ?? '';
      }
      expect(frame).toContain('收尾尾部行');
      expect(frame).not.toContain('[Pasted text #1');
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-busy-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-busy-sessions', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
    }
  });

  test('上箭头回溯→再提交:token 原样召回,再提交再展开(#63)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-recall-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-recall-sessions';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-recall-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      instance.stdin.emit('paste', '回溯轮第一行\n第二行\n第三行\n回溯尾部行');
      instance.stdin.write('\r');
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes('回溯尾部行')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        frame = instance.lastFrame() ?? '';
      }
      // Landed: expanded echo, no token surface left.
      expect(frame).not.toContain('[Pasted text #1');
      // Up-arrow recalls the SUBMITTED form — the token, not the body.
      instance.stdin.write('\x1b[A');
      while (Date.now() < deadline && !frame.includes('[Pasted text #1')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        frame = instance.lastFrame() ?? '';
      }
      expect(frame).toContain('[Pasted text #1');
      // Resubmit: the content map is not pruned, the token expands again.
      instance.stdin.write('\r');
      while (
        Date.now() < deadline &&
        (frame.match(/回溯尾部行/g) ?? []).length < 2
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        frame = instance.lastFrame() ?? '';
      }
      expect((frame.match(/回溯尾部行/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect(frame).not.toContain('[Pasted text #1');
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-recall-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-recall-sessions', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
    }
  });

  test('paste 相位门控与键入插入分支同一契约(picker/permission 相位丢弃)', async () => {
    const mod = await import('./REPL.js');
    const phases = mod.PASTE_INSERT_PHASES;
    // 键入能落到共享插入分支的相位,paste 同样插入
    for (const p of [
      'idle', 'model_pick', 'model_name', 'custom_baseurl',
      'vendor_apikey', 'model_apikey', 'model_check',
      'search_apikey', 'search_check', 'model_context_custom',
    ] as const) {
      expect(phases.has(p)).toBe(true);
    }
    // 分支以无条件 return 吞掉普通字符的相位,paste 必须同样丢弃,
    // 不得写入(多数相位不可见的)输入缓冲
    for (const p of [
      'permission', 'model_select', 'custom_list', 'skills_select',
      'skills_detail', 'session_select', 'model_context', 'search_provider',
    ] as const) {
      expect(phases.has(p)).toBe(false);
    }
  });
});

describe('generating 心跳(REPL.tsx:2849)', () => {
  test('忙时耗时每秒 +1,轮末消失且不再出现', async () => {
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-heartbeat-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    // #80:记录 setInterval 创建的 id 与 clearInterval 清掉的 id
    const createdIds = new Set<number>();
    const clearedIds = new Set<number>();
    const originalSet = globalThis.setInterval;
    const originalClear = globalThis.clearInterval;
    (globalThis as { setInterval: typeof setInterval }).setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      const id = originalSet(handler, timeout, ...args as []) as unknown as number;
      if (timeout === 1000) createdIds.add(id);
      return id;
    }) as typeof setInterval;
    (globalThis as { clearInterval: typeof clearInterval }).clearInterval = ((id?: number) => {
      if (id !== undefined) clearedIds.add(id);
      return originalClear(id);
    }) as typeof clearInterval;
    try {
      for (const ch of 'SLOW2-MARK 心跳观察') instance.stdin.write(ch);
      instance.stdin.write('\r');
      const deadline = Date.now() + 10_000;
      const frame = () => (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
      // 忙时:0s 起跳,1s 递增(1.6s 停滞窗口内可见)
      while (Date.now() < deadline && !frame().includes('generating 0s')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(frame()).toContain('generating 0s');
      while (Date.now() < deadline && !frame().includes('generating 1s')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(frame()).toContain('generating 1s');
      // 轮末:行消失
      while (Date.now() < deadline && frame().includes('generating')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(frame()).not.toContain('generating');
      // interval 已停:静置 1.3s 后不再冒出 generating(泄漏即复现)
      await new Promise((resolve) => setTimeout(resolve, 1300));
      expect(frame()).not.toContain('generating');
      // #80:把泄漏检测做实——本轮创建的每个 1s interval 都必须已被清理
      for (const id of createdIds) expect(clearedIds).toContain(id);
      expect(createdIds.size).toBeGreaterThanOrEqual(1);
    } finally {
      (globalThis as { setInterval: typeof setInterval }).setInterval = originalSet;
      (globalThis as { clearInterval: typeof clearInterval }).clearInterval = originalClear;
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-heartbeat-config.json', { force: true });
    }
  }, 20_000);

  test('轮末 token 行带耗时,与心跳同一进位格式', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-elapsed-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-elapsed-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      pressEnter(instance, '帮我看下框架');
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes('Vite + React,是一个示例应用。')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      // 存根模型无 usage_metadata → 诚实缺数的 Σ ?;耗时与完成时刻必须随行
      // 落地,秒数与分钟两形态都接受(慢机下轮次可能跨过 60s)。
      expect(frame).toMatch(/Σ \? tokens · 耗时 \d+(s|m \d+s) · 完成 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
      // Σ ? 行不得出现 tok/s(诚实缺数)
      expect(frame.includes('tok/s')).toBe(false);
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-elapsed-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  }, 20_000);

  test('上一轮统计行在下一轮开始时落进滚动历史(0.41.0)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-tokenline-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-tokenline-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const waitFrame = async (needle: string): Promise<string> => {
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes(needle)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      return frame;
    };
    try {
      // 第一轮:存根模型无 usage_metadata → 诚实缺数的 Σ ? 行,轮末进活动区
      pressEnter(instance, '帮我看下框架');
      const first = await waitFrame('Vite + React,是一个示例应用。');
      expect(first).toMatch(/Σ \? tokens · 耗时 \d+(s|m \d+s) · 完成 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
      // 第二轮:开始时第一轮的统计行落进静态历史;轮末新统计行进活动区。
      // 两轮的存根回复文本相同,不能拿文本当第二轮信号——轮询到 Σ 行出现
      // 两次(历史一份 + 活动区一份)即第二轮已结束且第一轮的行已落地。
      pressEnter(instance, '继续');
      const deadline = Date.now() + 8000;
      let second = instance.lastFrame() ?? '';
      while (
        Date.now() < deadline &&
        occurrences(second, 'Σ ? tokens') < 2
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        second = instance.lastFrame() ?? '';
      }
      expect(occurrences(second, 'Σ ? tokens')).toBe(2);
      // 落地那份带耗时与完成时刻,格式与活动区一致
      expect(second).toMatch(/Σ \? tokens · 耗时 \d+(s|m \d+s) · 完成 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-tokenline-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  }, 20_000);
});

describe('回合完成通知(notifications config)', () => {
  // Bell bytes land on stderr; spy it for the duration of one test. Only
  // bell-shaped output is asserted (\x07 / OSC 9), so unrelated stderr
  // noise never interferes.
  const spyStderr = (): { cap: string[]; restore: () => void } => {
    const cap: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string) => {
      cap.push(s);
      return true;
    }) as typeof process.stderr.write;
    return { cap, restore: () => { process.stderr.write = orig; } };
  };
  const hasBell = (cap: string[]) => cap.some((s) => s.includes('\x07'));
  const stripAnsi = (instance: ReturnType<typeof render>) =>
    (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const waitFor = async (
    instance: ReturnType<typeof render>,
    needle: string | ((f: string) => boolean),
    deadlineMs: number,
  ): Promise<string> => {
    const match = typeof needle === 'string' ? (f: string) => f.includes(needle) : needle;
    const deadline = Date.now() + deadlineMs;
    let frame = stripAnsi(instance);
    while (Date.now() < deadline && !match(frame)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      frame = stripAnsi(instance);
    }
    return frame;
  };

  test('轮末响:minSeconds 0,自然结束轮 stderr 出 OSC 9 + BEL', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bell1-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bell1-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bell1-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bell1-config.json', JSON.stringify({ notifications: { minSeconds: 0 } }));
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const { cap, restore } = spyStderr();
    try {
      pressEnter(instance, '铃响观察');
      const frame = await waitFor(instance, 'Vite + React,是一个示例应用。', 8000);
      expect(frame).toContain('Vite + React,是一个示例应用。');
      expect(cap.some((s) => s.startsWith('\x1b]9;完成 · 耗时 '))).toBe(true);
      expect(hasBell(cap)).toBe(true);
    } finally {
      restore();
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bell1-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bell1-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bell1-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('短轮静默:默认 10s 阈值,mock 毫秒轮零铃字节', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bell2-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bell2-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bell2-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bell2-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const { cap, restore } = spyStderr();
    try {
      pressEnter(instance, '静默观察');
      const frame = await waitFor(instance, 'Vite + React,是一个示例应用。', 8000);
      expect(frame).toContain('Vite + React,是一个示例应用。');
      expect(hasBell(cap)).toBe(false);
    } finally {
      restore();
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bell2-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bell2-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bell2-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('Esc 取消不响:阈值 0 也不响(取消永不响)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bell3-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bell3-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bell3-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bell3-config.json', JSON.stringify({ notifications: { minSeconds: 0 } }));
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const { cap, restore } = spyStderr();
    try {
      // SLOW-MARK stalls the first chunk 700ms — the busy window for Esc.
      for (const ch of 'SLOW-MARK 取消观察') instance.stdin.write(ch);
      instance.stdin.write('\r');
      const busy = await waitFor(instance, 'generating', 8000);
      expect(busy).toContain('generating');
      instance.stdin.write('\x1b');
      const done = await waitFor(instance, '(cancelled)', 8000);
      expect(done).toContain('(cancelled)');
      expect(hasBell(cap)).toBe(false);
    } finally {
      restore();
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bell3-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bell3-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bell3-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('权限等待响:ask 模式弹问即铃,不受阈值约束', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bell4-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bell4-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bell4-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bell4-config.json', JSON.stringify({ notifications: { minSeconds: 0 } }));
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const { cap, restore } = spyStderr();
    try {
      pressEnter(instance, '/mode ask');
      // Settle on the mode indicator (not any 'ask' text — the /mode usage
      // error also contains it) before typing the next prompt: a write that
      // follows '\r' in the same tick merges into the same input line.
      const modeFrame = await waitFor(instance, (f) => /mode: ask ·/.test(f), 4000);
      expect(modeFrame).toMatch(/mode: ask ·/);
      // Unconditional tick boundary: waitFor can match its first frame
      // without awaiting, and a write in the same tick as '\r' merges
      // into one stdin chunk (known harness pitfall).
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const ch of 'PERM-MARK 权限测试') instance.stdin.write(ch);
      instance.stdin.write('\r');
      const asked = await waitFor(instance, '— allow?', 8000);
      expect(asked).toContain('— allow?');
      expect(cap.some((s) => s.startsWith('\x1b]9;等待权限确认 · write:'))).toBe(true);
      expect(hasBell(cap)).toBe(true);
      // Deny (plain 'n', no Enter) and let the turn settle.
      instance.stdin.write('n');
      const done = await waitFor(instance, '权限测试收尾。', 8000);
      expect(done).toContain('权限测试收尾。');
      // The denied-tool turn still ends naturally → turn-end bell is fine;
      // this test only requires the permission bell to have fired.
    } finally {
      restore();
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bell4-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bell4-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bell4-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('出错轮响且标错:stream 失败轮铃标出错', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bell5-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bell5-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bell5-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bell5-config.json', JSON.stringify({ notifications: { minSeconds: 0 } }));
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    const { cap, restore } = spyStderr();
    try {
      pressEnter(instance, 'ERR-MARK 失败观察');
      const frame = await waitFor(instance, '模型连接失败', 8000);
      expect(frame).toContain('模型连接失败');
      expect(cap.some((s) => s.startsWith('\x1b]9;出错 · 耗时 '))).toBe(true);
      expect(hasBell(cap)).toBe(true);
    } finally {
      restore();
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bell5-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bell5-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bell5-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('监控接棒:后台任务退出注入合成提醒,唤醒轮的模型收到 [系统通告]', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bg-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bg-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bg-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bg-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    // 前一用例(/mode ask)把模块级模式切到了 ask 且未恢复——本用例要跑
    // bash run_in_background(execute 类,会弹权限门),先拨回默认 auto。
    const { setPermissionMode } = await import('../agent/permission.js');
    setPermissionMode('auto');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      pressEnter(instance, '起个后台任务并监控它 BG-MON');
      // 全链路:起任务 → 注册 → 收尾(0.6s 后退出)→ 铃 + 注入 → 唤醒轮
      // 流出收尾文本。正忙时注入走 busy-enqueue/auto-continue,同一终态。
      const frame = await waitFor(instance, '收到退出通知,我来看看结果。', 10_000);
      // 注入轮的 display 行落地在条目里
      expect(frame).toContain('🔔 bg-1 已退出 (exit 0)');
      expect(frame).toContain('收到退出通知,我来看看结果。');
      // 注入文本真正抵达模型(脚本模型捕获的唤醒轮输入)
      expect(bgWakeInput).toContain('[系统通告]');
      expect(bgWakeInput).toContain('bash_output');
      expect(bgWakeInput).toContain('exit 0');
      // 注入的唤醒不是用户输入:落地行不得带 `> ` 输入符,且是 dim 通告形。
      const landed = frame.split('\n').find((l) => l.includes('🔔 bg-1 已退出'));
      expect(landed).toBeDefined();
      expect(landed!.trimStart().startsWith('> ')).toBe(false);
    } finally {
      bgWakeInput = '';
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bg-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bg-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bg-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('回声抑制:register 后同回合 wait 拿到结果,排队的唤醒在队列重放时被拦下,不再多跑一轮', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-bgecho-config.json';
    process.env.TRANSCODE_SESSIONS_DIR = '/tmp/transcode-repl-it-bgecho-sessions';
    process.env.TRANSCODE_STATS_DIR = '/tmp/transcode-repl-it-bgecho-stats';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-bgecho-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const { setPermissionMode } = await import('../agent/permission.js');
    setPermissionMode('auto');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      pressEnter(instance, '注册后原地等它 BG-ECHO');
      // 全链路:spawn → register → wait(0.5s 后退出,退出时唤醒被排队、
      // wait 随即消费注册并把摘要交给模型)→ 收尾落地。排队的唤醒在
      // turn 结束的队列重放入口被消费记录拦下——不该有第三个回合。
      const frame = await waitFor(instance, '等到结果了,回合收尾。', 10_000);
      expect(frame).toContain('等到结果了,回合收尾。');
      // 给潜在的错误重放留出落地窗口:若回声未被拦下,脚本模型会流出
      // '不该被唤醒' 并把捕获变量置上。
      await new Promise((resolve) => setTimeout(resolve, 800));
      const last = stripAnsi(instance);
      expect(bgEchoWakeInput).toBe('');
      expect(last).not.toContain('不该被唤醒');
      expect(last).not.toContain('🔔 bg-1 已退出');
    } finally {
      bgEchoWakeInput = '';
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-bgecho-config.json', { force: true });
      rmSync('/tmp/transcode-repl-it-bgecho-sessions', { recursive: true, force: true });
      rmSync('/tmp/transcode-repl-it-bgecho-stats', { recursive: true, force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
      delete process.env.TRANSCODE_SESSIONS_DIR;
      delete process.env.TRANSCODE_STATS_DIR;
    }
  }, 20_000);

  test('todo 清单:转录只留事件行,输入框上方固定面板折叠展示(不再全量刷屏)', async () => {
    process.env.TRANSCODE_CONFIG_PATH = '/tmp/transcode-repl-it-todo-config.json';
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync('/tmp/transcode-repl-it-todo-config.json', '{}');
    const { default: REPL } = await import('./REPL.js');
    const instance = render(
      React.createElement(REPL, {
        ctx: { modelId: 'stub', setModelId: () => {} },
        banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
      }),
    );
    try {
      pressEnter(instance, 'TODO-PANEL 跑一遍');
      const deadline = Date.now() + 8000;
      let frame = instance.lastFrame() ?? '';
      while (Date.now() < deadline && !frame.includes('清单面板测试收尾。')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      // 面板:表头 + 进行中项 + 折叠计数行。
      expect(frame).toContain('▸ 任务 1/6 完成');
      expect(frame).toContain('[~] 5. 第五步');
      expect(frame).toContain('… 其余 5 项');
      // 转录:todo_write 走通用一行事件(旧代码无此行——它特判全文直出)。
      expect(frame).toMatch(/⚙ todos/);
      // 旧全量渲染的判别特征:非焦点项内容绝不出现在帧上(折叠面板不显示,
      // 转录不再直出工具结果全文)。
      expect(frame).not.toContain('第一步');
      expect(frame).not.toContain('第六步');
      // /new 开新对话后面板必须消失:新会话 todos 为空,stale 面板会把上一
      // 个对话的进行中步骤误挂到新对话头上(审查 Important 1)。
      pressEnter(instance, '/new');
      const newDeadline = Date.now() + 5000;
      while (Date.now() < newDeadline && !frame.includes('已开始新对话。')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        frame = instance.lastFrame() ?? '';
      }
      expect(frame).toContain('已开始新对话。');
      expect(frame).not.toContain('▸ 任务 1/6 完成');
      expect(frame).not.toContain('[~] 5. 第五步');
    } finally {
      instance.unmount();
      rmSync('/tmp/transcode-repl-it-todo-config.json', { force: true });
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });
});
