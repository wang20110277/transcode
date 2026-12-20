import { describe, expect, test } from 'bun:test';
import { bgTaskEventFor, parseExitCode, syntheticMonitorMessage } from './monitor.js';
import type { BackgroundTask } from './session.js';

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
      text: '[task-notification] 后台任务 bg-1 已退出（exit 0）。用 bash_output(task_id="bg-1") 读取输出并继续处理。',
      display: '🔔 bg-1 已退出 (exit 0)',
    });
  });

  test('null exit code shows as exit null, not 0', () => {
    expect(syntheticMonitorMessage('bg-2', null).display).toBe('🔔 bg-2 已退出 (exit null)');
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