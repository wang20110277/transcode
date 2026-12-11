import { afterEach, describe, expect, test } from 'bun:test';
import {
  getPermissionMode,
  PERMISSION_MODES,
  resetPermissionMode,
  setPermissionMode,
  subscribePermissionMode,
  type PermissionMode,
} from './permission.js';

const savedEnv: string | undefined = process.env.TRANSCODE_PERMISSION_MODE;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.TRANSCODE_PERMISSION_MODE;
  else process.env.TRANSCODE_PERMISSION_MODE = savedEnv;
  resetPermissionMode();
});

describe('permission mode', () => {
  test('defaults to auto (REPL/ACP boot default when the env is unset)', () => {
    delete process.env.TRANSCODE_PERMISSION_MODE;
    resetPermissionMode();
    expect(getPermissionMode()).toBe('auto');
  });

  test('initializes from the environment variable', () => {
    process.env.TRANSCODE_PERMISSION_MODE = 'AUTO';
    resetPermissionMode();
    expect(getPermissionMode()).toBe('auto');
  });

  test('invalid environment value falls back to the default (auto)', () => {
    process.env.TRANSCODE_PERMISSION_MODE = 'yolo';
    resetPermissionMode();
    expect(getPermissionMode()).toBe('auto');
  });

  test('initializes to plan from the environment variable', () => {
    process.env.TRANSCODE_PERMISSION_MODE = 'plan';
    resetPermissionMode();
    expect(getPermissionMode()).toBe('plan');
  });

  test('switches at runtime', () => {
    setPermissionMode('auto');
    expect(getPermissionMode()).toBe('auto');
    setPermissionMode('readonly');
    expect(getPermissionMode()).toBe('readonly');
  });

  test('switches to plan at runtime', () => {
    setPermissionMode('plan');
    expect(getPermissionMode()).toBe('plan');
  });

  test('rejects unknown modes (state unchanged)', () => {
    setPermissionMode('ask');
    expect(() => setPermissionMode('yolo' as never)).toThrow();
    expect(getPermissionMode()).toBe('ask');
  });

  test('lists the modes in shift+tab order: auto, readonly, ask, plan', () => {
    expect(PERMISSION_MODES).toEqual(['auto', 'readonly', 'ask', 'plan']);
  });
});

describe('subscribePermissionMode', () => {
  test('切换模式会通知订阅者新模式;退订后不再通知', () => {
    const seen: PermissionMode[] = [];
    const unsubscribe = subscribePermissionMode(mode => seen.push(mode));
    setPermissionMode('auto');
    setPermissionMode('readonly');
    unsubscribe();
    setPermissionMode('ask');
    expect(seen).toEqual(['auto', 'readonly']);
  });
});

describe('nextPermissionMode', () => {
  test('shift+tab 循环:auto → readonly → ask → plan → auto(从默认逐级收紧:只读、问、计划)', async () => {
    const { nextPermissionMode } = await import('./permission.js');
    expect(nextPermissionMode('auto')).toBe('readonly');
    expect(nextPermissionMode('readonly')).toBe('ask');
    expect(nextPermissionMode('ask')).toBe('plan');
    expect(nextPermissionMode('plan')).toBe('auto');
  });
});
