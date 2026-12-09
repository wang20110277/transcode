import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { EventEmitter } from 'node:events';
import { render as inkRender } from 'ink';
import { rmSync, writeFileSync } from 'node:fs';
import { resetPermissionMode } from '../agent/permission.js';
import REPL from './REPL.js';

/**
 * Resize full-repaint wiring: ink-testing-library's fake stdout has a
 * hard-coded `columns` getter and forces debug mode (which bypasses the
 * real render path), so this suite mounts the REPL through ink's real
 * render() against a mutable fake stdout and emits 'resize' itself.
 *
 * What must hold after a WIDTH change (debounced):
 *  - the visible-screen clear sequence (ESC[2J + ESC[H) is written, and
 *    ONLY that clear — never ESC[3J, which would purge the transcript
 *    scrollback;
 *  - <Static> remounts (generation key) and the banner flushes afresh.
 * A height-only GROW must not trigger any of it.
 */

const CONFIG_PATH = '/tmp/transcode-resize-repaint-config.json';

class MutableStdout extends EventEmitter {
  isTTY = true;
  columns = 100;
  rows = 24;
  writes: string[] = [];
  write = (s: string) => {
    this.writes.push(s);
    return true;
  };
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setRawMode() {}
  setEncoding() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
  read = () => null;
}

const unmounts: Array<() => void> = [];

function mount(stdout: MutableStdout): void {
  const instance = inkRender(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: '/tmp' as unknown as string, dir: '/tmp' },
    }),
    // @ts-expect-error -- fake streams satisfy the shape ink reads
    { stdin: new FakeStdin(), stdout, exitOnCtrlC: false, patchConsole: false },
  );
  unmounts.push(() => instance.unmount());
}

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => {
  delete process.env.TRANSCODE_PERMISSION_MODE;
  resetPermissionMode();
  process.env.TRANSCODE_CONFIG_PATH = CONFIG_PATH;
  writeFileSync(CONFIG_PATH, '{}');
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  rmSync(CONFIG_PATH, { force: true });
  delete process.env.TRANSCODE_CONFIG_PATH;
});

describe('REPL resize 全量重画', () => {
  test('宽度变化:清屏(仅 2J,无 3J)+ Static 重挂载重印横幅', async () => {
    const stdout = new MutableStdout();
    mount(stdout);
    await settle(80);
    const bannerBefore = stdout.writes.join('').split('LOGO').length - 1;
    expect(bannerBefore).toBeGreaterThanOrEqual(1);

    stdout.columns = 60;
    stdout.emit('resize');
    await settle(400); // 去抖 200ms + 渲染

    const all = stdout.writes.join('');
    expect(all).toContain('\x1b[2J');
    expect(all).toContain('\x1b[H');
    // 滚动缓冲是会话记录本身,绝不能整段清掉。
    expect(all).not.toContain('\x1b[3J');
    // Static 重挂载:横幅随全量静态输出再印一遍。
    expect(all.split('LOGO').length - 1).toBeGreaterThan(bannerBefore);
  });

  test('高度变大、宽度不变:不清屏、不重印', async () => {
    const stdout = new MutableStdout();
    mount(stdout);
    await settle(80);
    const before = stdout.writes.join('');

    stdout.rows = 40;
    stdout.emit('resize');
    await settle(400);

    const after = stdout.writes.join('');
    expect(after).toBe(before);
  });

  test('去抖窗口内的往返(100→60→100):中间帧已画歪,照样必须清屏重画', async () => {
    const stdout = new MutableStdout();
    mount(stdout);
    await settle(80);

    stdout.columns = 60;
    stdout.emit('resize');
    await settle(50); // 小于 200ms 去抖
    stdout.columns = 100;
    stdout.emit('resize');
    await settle(400);

    expect(stdout.writes.join('')).toContain('\x1b[2J');
  });
});
