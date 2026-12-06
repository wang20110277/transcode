import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { splitKeys } from '../tui/keyed-stdin.js';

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
const DIR_OVERRIDES = ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR', 'TRANSCODE_STATS_DIR'];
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
  process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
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
  // Route through splitKeys like production's keyed-stdin: one discrete
  // key per write, with DEL (Mac delete) normalized to \b.
  for (const key of splitKeys(text)) instance.stdin.write(key);
  await settle(60);
}

/** One key, then a frame: handlers see state one render late. */
async function pressKey(instance: ReturnType<typeof render>, key: string): Promise<void> {
  for (const k of splitKeys(key)) instance.stdin.write(k);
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
    await pressKey(instance, '\x1b[D'); // column 1
    await pressKey(instance, '\x7f');
    // The a before the cursor is gone although the cursor was mid-line;
    // the tail y survives.
    expect(frame(instance)).toContain('xy');
    expect(frame(instance)).not.toContain('axy');
  });

  test('backspace at the end of the line still deletes the last character', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello'); // cursor at the end
    await pressKey(instance, '\x7f');
    expect(frame(instance)).toContain('hell');
    expect(frame(instance)).not.toContain('hello');
  });

  test('after moving out and back to the end, backspace still deletes', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x1b[D'); // mid-line…
    await pressKey(instance, '\x1b[C'); // …and back to the end
    await pressKey(instance, '\x7f');
    expect(frame(instance)).toContain('hell');
    expect(frame(instance)).not.toContain('hello');
  });

  test('the Mac delete key (\x7f) is BACKSPACE even though Ink names it delete', async () => {
    // Ink's parse-keypress maps \x7f to key.name 'delete' (an enquirer
    // compatibility quirk), so key.backspace alone cannot tell the Mac
    // delete key from fn+delete — the raw sequence can. At column 2 the
    // two semantics differ: backspace gives 'ac', forward delete 'ab'.
    const instance = await mountRepl();
    await typeText(instance, 'abc');
    await pressKey(instance, '\x1b[D'); // cursor 2, under c
    await pressKey(instance, '\x7f');
    expect(frame(instance)).toContain('ac');
    expect(frame(instance)).not.toContain('abc');
  });

  test('ctrl+u kills to the start of the line (whole line from the end)', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x15'); // ctrl+u
    expect(frame(instance)).not.toContain('hello');
    await typeText(instance, 'hello');
    await pressKey(instance, '\x1b[D');
    await pressKey(instance, '\x1b[D'); // cursor 3: 'hel' goes, 'lo' stays
    await pressKey(instance, '\x15');
    expect(frame(instance)).toContain('lo');
    expect(frame(instance)).not.toContain('hello');
  });

  test('ctrl+k kills from the cursor to the end', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x1b[D');
    await pressKey(instance, '\x1b[D'); // cursor 3
    await pressKey(instance, '\x0b'); // ctrl+k
    expect(frame(instance)).toContain('hel');
    expect(frame(instance)).not.toContain('hell');
  });

  test('ctrl+w kills the word before the cursor', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello world');
    await pressKey(instance, '\x17'); // ctrl+w
    expect(frame(instance)).toContain('hello');
    expect(frame(instance)).not.toContain('world');
  });

  test('ctrl+z undoes deletions step by step', async () => {
    const instance = await mountRepl();
    await typeText(instance, 'hello');
    await pressKey(instance, '\x15'); // ctrl+u — line gone
    await pressKey(instance, '\x1a'); // ctrl+z — back
    expect(frame(instance)).toContain('hello');
    // Backspaces are undoable too, one step each.
    await pressKey(instance, '\x7f');
    await pressKey(instance, '\x7f'); // 'hel'
    await pressKey(instance, '\x1a');
    expect(frame(instance)).toContain('hell');
    await pressKey(instance, '\x1a');
    expect(frame(instance)).toContain('hello');
  });
});
