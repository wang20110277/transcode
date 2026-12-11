import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { rmSync, writeFileSync } from 'node:fs';
import { resetPermissionMode } from '../agent/permission.js';
import REPL from './REPL.js';
import { applyModeCompletion, filterModeNames, modeArgQuery } from './mode-completion.js';

// 纯函数层测试:REPL 级弹窗交互测试追加在本文件下方(同一挂载 harness)。

describe('modeArgQuery', () => {
  test('裸 /mode 与非 /mode 输入不算参数补全(裸 /mode 维持显示用法的现状)', () => {
    expect(modeArgQuery('/mode')).toBeNull();
    expect(modeArgQuery('/models')).toBeNull();
    expect(modeArgQuery('hello')).toBeNull();
    expect(modeArgQuery('/mode ask 第二参数')).toBeNull();
  });

  test('/mode 后跟空格命中:片段可为空(刚敲完空格)', () => {
    expect(modeArgQuery('/mode ')).toEqual({ frag: '' });
    expect(modeArgQuery('/mode au')).toEqual({ frag: 'au' });
    expect(modeArgQuery('/mode  readonly')).toEqual({ frag: 'readonly' });
  });
});

describe('filterModeNames', () => {
  test('按 shift+tab 顺序列出候选;当前模式带 current 标;每行有说明', () => {
    const rows = filterModeNames('auto', '');
    expect(rows.map(row => row.name)).toEqual(['auto', 'readonly', 'ask', 'plan']);
    expect(rows[0]!.current).toBe(true);
    expect(rows.slice(1).every(row => !row.current)).toBe(true);
    expect(rows.every(row => row.hint.length > 0)).toBe(true);
  });

  test('片段前缀过滤', () => {
    expect(filterModeNames('plan', 'a').map(row => row.name)).toEqual(['auto', 'ask']);
    expect(filterModeNames('plan', 're').map(row => row.name)).toEqual(['readonly']);
    expect(filterModeNames('auto', 'x')).toEqual([]);
  });

  test('唯一精确命中时收起:Enter 直接提交,不再补全(对齐 / 与 /cd 的收起规则)', () => {
    expect(filterModeNames('auto', 'auto')).toEqual([]);
    expect(filterModeNames('auto', 'plan')).toEqual([]);
    // 单个但非精确命中(还没打全)仍弹,便于上下选择:
    expect(filterModeNames('auto', 'pl').map(row => row.name)).toEqual(['plan']);
  });
});

describe('applyModeCompletion', () => {
  test('替换尾部片段,前缀与多余空格原样保留', () => {
    expect(applyModeCompletion('/mode au', 'au', 'auto')).toBe('/mode auto');
    expect(applyModeCompletion('/mode ', '', 'plan')).toBe('/mode plan');
    expect(applyModeCompletion('/mode  re', 're', 'readonly')).toBe('/mode  readonly');
  });

  test('非 /mode 输入原样返回(防御,与 applyDirCompletion 同形)', () => {
    expect(applyModeCompletion('hello', '', 'auto')).toBe('hello');
    expect(applyModeCompletion('/mode', '', 'auto')).toBe('/mode');
  });
});

/**
 * REPL 级弹窗交互:输入 `/mode ` 弹出四模式候选,↑↓ 选择、Tab/Enter 补全、
 * Esc 关闭、打全唯一候选自动收起——Termux 触屏键盘没有 SHIFT,shift+tab 循环
 * 不可达,这条补全路径不依赖任何修饰键。
 */

const CONFIG_PATH = '/tmp/transcode-mode-completion-config.json';
/** auto 行的说明文字,弹窗在屏上的唯一标志(角标与 /mode 用法输出都没有它)。 */
const POPUP_MARK = '全部自动允许';

const mounted: ReturnType<typeof render>[] = [];

function plain(frame: string): string {
  return frame.replace(/\x1b\[[0-9;]*m/g, '');
}

function mount(): ReturnType<typeof render> {
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
    }),
  );
  mounted.push(instance);
  return instance;
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 50));
}

function type(instance: ReturnType<typeof render>, text: string): void {
  for (const ch of text) instance.stdin.write(ch);
}

beforeEach(() => {
  delete process.env.TRANSCODE_PERMISSION_MODE;
  resetPermissionMode();
  process.env.TRANSCODE_CONFIG_PATH = CONFIG_PATH;
  writeFileSync(CONFIG_PATH, '{}');
});

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  rmSync(CONFIG_PATH, { force: true });
  delete process.env.TRANSCODE_CONFIG_PATH;
});

describe('/mode 弹窗补全(REPL 级)', () => {
  test('`/mode ` 弹出四模式候选,当前模式带 (current) 标', async () => {
    const instance = mount();
    await settle();
    type(instance, '/mode ');
    await settle();
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain(POPUP_MARK);
    expect(frame).toContain('(current)');
  });

  test('↓ 选中 readonly,Enter 补全、再 Enter 提交切换,角标即时刷新', async () => {
    const instance = mount();
    await settle();
    type(instance, '/mode ');
    await settle();
    instance.stdin.write('\x1b[B'); // ↓ → 第二行 readonly
    await settle();
    instance.stdin.write('\r'); // Enter:补全为 /mode readonly(弹窗随精确匹配收起)
    await settle();
    instance.stdin.write('\r'); // Enter:提交切换
    await settle();
    expect(plain(instance.lastFrame() ?? '')).toMatch(/mode: readonly ·/);
  });

  test('Esc 关闭弹窗,Enter 直接提交裸 /mode 显示用法', async () => {
    const instance = mount();
    await settle();
    type(instance, '/mode ');
    await settle();
    instance.stdin.write('\x1b');
    await settle();
    expect(plain(instance.lastFrame() ?? '')).not.toContain(POPUP_MARK);
    instance.stdin.write('\r');
    await settle();
    expect(plain(instance.lastFrame() ?? '')).toContain('Current permission mode: auto');
  });

  test('`/mode plan` 打全唯一候选,弹窗自动收起,Enter 直接切换', async () => {
    const instance = mount();
    await settle();
    type(instance, '/mode plan');
    await settle();
    expect(plain(instance.lastFrame() ?? '')).not.toContain(POPUP_MARK);
    instance.stdin.write('\r');
    await settle();
    expect(plain(instance.lastFrame() ?? '')).toMatch(/mode: plan ·/);
  });
});
