import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createReplBgExitHandler,
  monitorIntervalSeconds,
  monitorTool,
  monitorWakeDisplay,
  monitorWakeStillWanted,
  bgTaskEventFor,
  parseExitCode,
  syntheticMonitorMessage,
} from './monitor.js';
import { bashOutputTool, bashTool } from './bash.js';
import { consumeMonitor, createToolSession, type BackgroundTask, type ToolSession } from './session.js';
import type { ToolContext } from './types.js';
import type { SessionEvent } from '../../sessions/stats.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'transcode-monitor-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(session: ToolSession): ToolContext {
  return { cwd: session.cwd, session };
}

/** 条件等待:10ms 轮询,超时抛错(bash.test.ts 的 until 同款——固定时长
 * 的 sleep 断言在全量负载下会挂)。 */
async function until(cond: () => boolean, what: string, deadline = Date.now() + 4_000): Promise<void> {
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`test condition timeout: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('parseExitCode', () => {
  test('reads the LAST [exit] marker; number / null / absent each distinct', () => {
    expect(parseExitCode('out\n[exit] code=0\n')).toBe(0);
    expect(parseExitCode('[exit] code=127')).toBe(127);
    expect(parseExitCode('out\n[exit] code=null\n')).toBe(null);
    expect(parseExitCode('no marker')).toBe(undefined);
  });

  test('multiple markers: the last one wins (the close hook appends once, be lenient)', () => {
    expect(parseExitCode('[exit] code=1\n[exit] code=0\n')).toBe(0);
    expect(parseExitCode('[exit] code=null\n[exit] code=3\n')).toBe(3);
  });
});

describe('syntheticMonitorMessage', () => {
  test('wake text enters the conversation; display is the one-line terminal echo', () => {
    expect(syntheticMonitorMessage('bg-1', 0)).toEqual({
      text: '[系统通告] 后台任务 bg-1 已退出（exit 0）。用 bash_output(task_id="bg-1") 读取输出并继续处理。',
      display: '🔔 bg-1 已退出 (exit 0)',
    });
  });

  test('null exit code shows as exit null, not 0', () => {
    expect(syntheticMonitorMessage('bg-2', null).display).toBe('🔔 bg-2 已退出 (exit null)');
  });

  test('文本以 [系统通告] 打头:注入的唤醒不是用户输入,转录不得读成用户敲的', () => {
    // 判别特征:前缀与本仓库其它系统通告(/undo、/cd)同族,而不是
    // [task-notification] 这种看起来像协议/用户消息的标记。
    expect(syntheticMonitorMessage('bg-1', 0).text.startsWith('[系统通告] ')).toBe(true);
  });
});

describe('monitorWakeDisplay(从完整唤醒文本还原单行通告)', () => {
  test('还原与 syntheticMonitorMessage 的 display 同形', () => {
    for (const code of [0, 1, null] as const) {
      const { text, display } = syntheticMonitorMessage('bg-7', code);
      expect(monitorWakeDisplay(text)).toBe(display);
    }
  });

  test('旧版 [task-notification] 形态同样可还原(队列冻结后重放的兼容面)', () => {
    expect(
      monitorWakeDisplay('[task-notification] 后台任务 bg-2 已退出（exit 0）。用 bash_output(task_id="bg-2") 读取输出并继续处理。'),
    ).toBe('🔔 bg-2 已退出 (exit 0)');
  });

  test('非唤醒文本返回 undefined(调用方据此判定它不是注入轮)', () => {
    expect(monitorWakeDisplay('普通提示词')).toBeUndefined();
    expect(monitorWakeDisplay('🔔 bg-1 已退出 (exit 0)')).toBeUndefined(); // display 形不是唤醒文本
    expect(monitorWakeDisplay('之前说 [系统通告] 后台任务 bg-1 已退出过')).toBeUndefined();
  });
});

describe('bgTaskEventFor', () => {
  test('object is the bash command head; durationMs from startedAt; exitCode passes through', () => {
    const task: BackgroundTask = {
      id: 'bg-1', pid: 123, logPath: '/tmp/x.log',
      command: 'npm test --all', startedAt: 1_000,
    };
    expect(bgTaskEventFor(task, 1, 61_000)).toEqual({
      type: 'bgTask', object: 'npm test', durationMs: 60_000, exitCode: 1, ts: 61_000,
    });
  });

  test('unclassifiable command head leaves object absent, not empty', () => {
    const task: BackgroundTask = {
      id: 'bg-3', pid: 9, logPath: '/tmp/y.log',
      command: '   ', startedAt: 5,
    };
    expect(bgTaskEventFor(task, 0, 105)).not.toHaveProperty('object');
    expect(bgTaskEventFor(task, 0, 105).durationMs).toBe(100);
  });
});
describe('monitorIntervalSeconds(配置读取)', () => {
  const withConfig = (monitor: unknown): void => {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-monitor-cfg-'));
    cleanups.push(() => {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(dir, { recursive: true, force: true });
    });
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ monitor }));
    process.env.TRANSCODE_CONFIG_PATH = file;
  };

  test('未配置 → 默认 180(3 分钟)', () => {
    withConfig(undefined);
    expect(monitorIntervalSeconds()).toBe(180);
  });

  test('monitor.intervalSeconds 300 → 透传', () => {
    withConfig({ intervalSeconds: 300 });
    expect(monitorIntervalSeconds()).toBe(300);
  });

  test('坏值(越界/非数)回默认 180,不抛', () => {
    withConfig({ intervalSeconds: 9999 });
    expect(monitorIntervalSeconds()).toBe(180);
    withConfig({ intervalSeconds: 'fast' });
    expect(monitorIntervalSeconds()).toBe(180);
  });

  test('register 不传 interval 时用配置值', async () => {
    withConfig({ intervalSeconds: 5 });
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 2', run_in_background: true }, ctx(session));
    const confirm = await monitorTool.execute({ task_id: 'bg-1' }, ctx(session));
    expect(String(confirm)).toContain('每隔 5s 检查');
    expect(session.bgMonitors.get('bg-1')?.intervalMs).toBe(5_000);
  });
});

describe('monitorTool', () => {
  test('wait:true returns the exit summary once the task finishes', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute(
      { command: 'sleep 0.3; echo marker-done-XYZ', run_in_background: true },
      ctx(session),
    );
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    expect(String(summary)).toContain('marker-done-XYZ');
  });

  test('wait:true honors ctx.signal and returns a running summary, not a hang', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx(session));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const summary = await monitorTool.execute(
      { task_id: 'bg-1', wait: true },
      { cwd: session.cwd, session, signal: controller.signal },
    );
    expect(String(summary)).toMatch(/^running bg-1 /);
    // 到 cap/被打断时说不因:引导注册监控接棒,而不是再烧一轮 10 分钟等待。
    expect(String(summary)).toContain('still running');
    expect(String(summary)).toContain('Register monitor(task_id="bg-1")');
  });

  test('monitor rejects unknown task_id', async () => {
    const session = createToolSession(workspace());
    await expect(monitorTool.execute({ task_id: 'bg-9' }, ctx(session)))
      .rejects.toThrow('Unknown task_id bg-9');
  });

  test('register mode: confirmation text; exit fires the hook once; entry cleaned after', async () => {
    const session = createToolSession(workspace());
    const fired: Array<[string, number | null]> = [];
    session.onBgExit = (id, code) => fired.push([id, code]);
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));

    const confirm = await monitorTool.execute(
      { task_id: 'bg-1', interval_seconds: 1 },
      ctx(session),
    );
    expect(String(confirm)).toContain('已挂监控：bg-1');

    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    expect(fired).toEqual([['bg-1', 0]]);
    expect(session.bgExits.get('bg-1')?.code).toBe(0);
    await until(() => !session.bgMonitors.has('bg-1'), 'monitor entry cleaned');
  });

  test('register-then-wait(回声抑制):wait 拿到结果后注册被消费,排队的唤醒注入会被二次校验拦下', async () => {
    const session = createToolSession(workspace());
    const fired: Array<[string, number | null]> = [];
    const queuedInjections: Array<[string, string]> = [];
    // 模拟 REPL 安装的 dispatch:事件+铃+注入(正忙时注入排队,送达才生效)
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => session,
      pushEvent: () => {},
      bell: () => {},
      inject: (text, display) => queuedInjections.push([text, display]),
    });
    session.onBgExit = (id, code) => {
      fired.push([id, code]);
      handler(id, code);
    };
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));

    // register(挂监控);退出后 handler 把唤醒注入排进队列(正忙中),
    // wait 随后拿到结果并消费注册——排队的注入在送达时必须被拦下。
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));

    // wait 轮次:退出后拿到摘要,且消费掉注册(条目与消费记录双落地——
    // 排空侧的 monitorWakeStillWanted 靠消费记录拦下排队注入)
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    expect(session.consumedMonitorWakes.has('bg-1')).toBe(true);

    // 注入已排队(退出时 handler 发出)——送达时校验注册已没了,拦截
    await until(() => queuedInjections.length > 0, 'wake injection queued');
    for (const [text] of queuedInjections) {
      expect(monitorWakeStillWanted(session, text)).toBe(false);
    }
    // 退出事件本身只火一次(统计/铃不受消费影响)
    expect(fired.filter(([id]) => id === 'bg-1')).toHaveLength(1);
  });

  test('wait 拿到结果后,对已退出任务再 register 也消费(摘要回本回合,不再挂新监控)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });

  test('bash_output 读到已退出任务也消费注册(turn 内拿到结果,唤醒不再回声)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    // 先注册(任务还没退出),再等退出,bash_output 读到 exited 摘要
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    const out = await bashOutputTool.execute({ task_id: 'bg-1' }, ctx(session));
    expect(String(out)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });

  test('monitorWakeStillWanted:非唤醒文本一律放行(调用方自决)', () => {
    const session = createToolSession('/tmp');
    expect(monitorWakeStillWanted(session, '普通提示词')).toBe(true);
    expect(monitorWakeStillWanted(session, '/undo')).toBe(true);
    // 形似但非精确前缀的文本也放行(不误拦)
    expect(monitorWakeStillWanted(session, '之前说 [task-notification] 后台任务 bg-1 已退出过')).toBe(true);
  });

  test('monitorWakeStillWanted 判据是消费记录,不是注册条目:兜底 tick 清掉条目后未消费的排队唤醒仍放行(冻结队列迟送达不误杀)', () => {
    const session = createToolSession('/tmp');
    const wake = syntheticMonitorMessage('bg-1', 0).text;
    // 注册条目已被 tick GC(退出记录在案后 tick 清理)——唤醒未被消费,必须放行
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    expect(monitorWakeStillWanted(session, wake)).toBe(true);
    // 消费后(in-turn 读到结果):条目本就没了,唤醒拦截
    consumeMonitor(session, 'bg-1');
    expect(monitorWakeStillWanted(session, wake)).toBe(false);
    // 再注册(条目回来了)不能"复活"已消费的唤醒——判据仍是消费记录。
    // 注意:这测的是 monitorWakeStillWanted 这个纯函数;注册工具自己的
    // re-arm 见下面「cancel 后重新注册」用例(它走的是真注册路径)。
    session.bgMonitors.set('bg-1', { intervalMs: 1000 });
    expect(monitorWakeStillWanted(session, wake)).toBe(false);
  });

  test('旧版 [task-notification] 形态仍被识别为唤醒(排队文本跨构建兼容)', () => {
    const session = createToolSession('/tmp');
    const old = '[task-notification] 后台任务 bg-1 已退出（exit 0）。用 bash_output(task_id="bg-1") 读取输出并继续处理。';
    expect(monitorWakeStillWanted(session, old)).toBe(true);
    consumeMonitor(session, 'bg-1');
    expect(monitorWakeStillWanted(session, old)).toBe(false);
  });
});

describe('monitor cancel(撤注册:结果已另有来路,退出时不再唤醒)', () => {
  test('cancel 消费注册:条目清除 + 已排队的唤醒在送达时被拦下', async () => {
    const session = createToolSession(workspace());
    const queuedInjections: Array<[string, string]> = [];
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => session,
      pushEvent: () => {},
      bell: () => {},
      inject: (text, display) => queuedInjections.push([text, display]),
    });
    session.onBgExit = (id, code) => handler(id, code);
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));

    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('已撤监控：bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    expect(session.consumedMonitorWakes.has('bg-1')).toBe(true);

    // 退出后:铃照响、统计事件照记,但注入必须被拦(结果已另有来路)
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    for (const [text] of queuedInjections) {
      expect(monitorWakeStillWanted(session, text)).toBe(false);
    }
  });

  test('cancel 时已排队的唤醒同样被拦(退出先发生、cancel 后到)', async () => {
    const session = createToolSession(workspace());
    const queuedInjections: Array<[string, string]> = [];
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => session,
      pushEvent: () => {},
      bell: () => {},
      inject: (text, display) => queuedInjections.push([text, display]),
    });
    session.onBgExit = (id, code) => handler(id, code);
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    // 退出先发生:唤醒已排队;随后 cancel(读到结果后撤)——排队的必须被拦
    await until(() => queuedInjections.length > 0, 'wake injection queued');
    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('已撤监控：bg-1');
    for (const [text] of queuedInjections) {
      expect(monitorWakeStillWanted(session, text)).toBe(false);
    }
  });

  test('没挂监控时 cancel 如实说明,不是假装撤了', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx(session));
    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('没有挂着的监控');
  });

  test('cancel 后对仍在跑的任务重新注册会 re-arm(取消不是单向门)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 3', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(session.consumedMonitorWakes.has('bg-1')).toBe(true);

    // 重新注册:监控必须重新可用,消费标记不能把它钉聋
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('已挂监控：bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(true);
    expect(session.consumedMonitorWakes.has('bg-1')).toBe(false);
    const wake = syntheticMonitorMessage('bg-1', 0).text;
    expect(monitorWakeStillWanted(session, wake)).toBe(true);
  });

  test('cancel 对已退出任务不复活唤醒(退出记录在案,重新注册走摘要分支)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    // 已退出:重新注册只回摘要(turn 内拿到结果),不挂新监控、不 re-arm
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });
});

describe('createReplBgExitHandler', () => {
  test('event+bell always; inject only when registered; stale session and unknown id are silent', () => {
    const session = createToolSession('/tmp');
    const t = (id: string): BackgroundTask =>
      ({ id, pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    session.bgTasks.set('bg-1', t('bg-1'));
    session.bgTasks.set('bg-2', t('bg-2'));
    session.bgMonitors.set('bg-2', { intervalMs: 30_000 });
    const events: SessionEvent[] = [];
    const bells: string[] = [];
    const injections: Array<[string, string]> = [];
    let current: ToolSession = session;
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => current,
      pushEvent: (e) => events.push(e),
      bell: (m) => bells.push(m),
      inject: (text2, d) => injections.push([text2, d]),
    });

    handler('bg-1', 0);   // 未注册监控:事件+铃,不注入
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('bgTask');
    expect(bells).toEqual(['后台任务 bg-1 完成 · exit 0']);
    expect(injections).toEqual([]);

    handler('bg-2', 1);   // 已注册监控:再注入
    expect(injections).toHaveLength(1);
    expect(injections[0]![1]).toContain('bg-2 已退出');
    expect(bells[1]).toBe('后台任务 bg-2 出错 · exit 1');

    session.bgTasks.set('bg-3', t('bg-3'));
    current = createToolSession('/other');   // 会话已切换:事件与注入丢弃,兜底铃仍响
    handler('bg-3', 0);
    expect(events).toHaveLength(2);           // 陈旧事件不进新会话的统计
    expect(bells).toHaveLength(3);            // 兜底铃是终端级通道,陈旧退出也报
    expect(bells[2]).toBe('后台任务 bg-3 完成 · exit 0');
    expect(injections).toHaveLength(1);       // 注入不串话到新会话

    handler('bg-404', 0);  // 查无任务:静默
    expect(events).toHaveLength(2);
    expect(bells).toHaveLength(3);
  });
});
