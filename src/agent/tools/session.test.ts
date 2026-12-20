import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createToolSession, hasFileBeenRead, markFileRead, recordBgExit } from './session.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('createToolSession', () => {
  test('initializes cwd and rootCwd from the workspace root', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-session-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const session = createToolSession(dir);
    expect(session.cwd).toBe(dir);
    expect(session.rootCwd).toBe(dir);
  });

  test('starts with an empty read-file state', () => {
    const session = createToolSession('/tmp');
    expect(session.readFileState.size).toBe(0);
    expect(hasFileBeenRead(session, '/tmp/whatever.txt')).toBe(false);
  });

  test('markFileRead records absolute paths and hasFileBeenRead finds them', () => {
    const session = createToolSession('/tmp');
    markFileRead(session, '/tmp/a.txt');
    expect(hasFileBeenRead(session, '/tmp/a.txt')).toBe(true);
    expect(hasFileBeenRead(session, '/tmp/b.txt')).toBe(false);
  });
});

describe('recordBgExit', () => {
  test('first exit records and fires onBgExit once; duplicates neither record nor fire', () => {
    const session = createToolSession('/tmp');
    const seen: Array<[string, number | null]> = [];
    session.onBgExit = (id, code) => seen.push([id, code]);
    expect(recordBgExit(session, 'bg-1', 0)).toBe(true);
    expect(recordBgExit(session, 'bg-1', 0)).toBe(false);
    expect(seen).toEqual([['bg-1', 0]]);
    expect(session.bgExits.get('bg-1')?.code).toBe(0);
  });

  test('null exit code (signal kill) records and fires like any other', () => {
    const session = createToolSession('/tmp');
    const seen: Array<[string, number | null]> = [];
    session.onBgExit = (id, code) => seen.push([id, code]);
    expect(recordBgExit(session, 'bg-2', null)).toBe(true);
    expect(seen).toEqual([['bg-2', null]]);
  });
});
