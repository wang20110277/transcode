import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';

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
const DIR_OVERRIDES = ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR'];
let savedEnv: Record<string, string | undefined> = {};
let root: string;
const mounted: ReturnType<typeof render>[] = [];

beforeEach(() => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), 'transcode-input-cursor-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
  process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
  process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
  delete process.env.TRANSCODE_PERMISSION_MODE;
});

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  for (const name of DIR_OVERRIDES) delete process.env[name];
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(root, { recursive: true, force: true });
});

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** ink-testing-library returns raw ANSI; strip SGR so coloured spans compare as text. */
const frame = (instance: ReturnType<typeof render>): string =>
  (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');

async function mountRepl(): Promise<ReturnType<typeof render>> {
  const { default: REPL } = await import('./REPL.js');
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'opus', setModelId: () => {} },
      banner: { logo: [], model: 'test-model', dir: '/tmp' },
    }),
  );
  mounted.push(instance);
  await settle(300);
  return instance;
}

async function typeText(instance: ReturnType<typeof render>, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  await settle(60);
}

/** One key, then a frame: handlers see state one render late. */
async function pressKey(instance: ReturnType<typeof render>, key: string): Promise<void> {
  instance.stdin.write(key);
  await settle(150);
}

describe('input box cursor editing', () => {
  test('left arrow moves the cursor; typing inserts at it, not the tail', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x1b[D'); // ← cursor under the o
    // Cursor mid-line: the tail glyph is replaced by the inverted character.
    expect(frame(instance)).not.toContain('▎');
    await typeText(instance, 'X');
    expect(frame(instance)).toContain('hellXo');
  });

  test('right arrow moves forward after moving back', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'ab');
    await pressKey(instance, '\x1b[D');
    await pressKey(instance, '\x1b[D'); // column 0
    await pressKey(instance, '\x1b[C'); // column 1
    await typeText(instance, 'Y');
    expect(frame(instance)).toContain('aYb');
  });

  test('left clamps at column 0', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'ab');
    for (let i = 0; i < 5; i++) await pressKey(instance, '\x1b[D');
    await typeText(instance, 'Z');
    expect(frame(instance)).toContain('Zab');
  });

  test('delete removes the character under the cursor', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x1b[D');
    await pressKey(instance, '\x1b[D'); // under the second l
    await pressKey(instance, '\x1b[3~'); // forward delete
    expect(frame(instance)).toContain('helo');
    // At the end of the line, forward delete is a no-op.
    await pressKey(instance, '\x1b[C');
    await pressKey(instance, '\x1b[C');
    await pressKey(instance, '\x1b[3~');
    expect(frame(instance)).toContain('helo');
  });

  test('backspace removes before the cursor, not the tail', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'axy');
    await pressKey(instance, '\x1b[D');
    await pressKey(instance, '\x1b[D'); // column 1, before y… after x
    await pressKey(instance, '\x7f');
    // x removed although the cursor was mid-line
    expect(frame(instance)).toContain('ay');
    expect(frame(instance)).not.toContain('axy');
  });
});
