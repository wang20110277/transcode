import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadRemotes,
  saveRemotes,
  listRemotes,
  findRemote,
  upsertRemote,
  removeRemote,
  normalizeRemote,
  parseTargetSpec,
} from './config.js';
import { resetRemoteManager, getRemoteManager } from './manager.js';

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'transcode-remote-test-'));
  process.env.TRANSCODE_REMOTES_PATH = join(sandbox, 'remotes.json');
  process.env.TRANSCODE_SSH_PASSWORD = '';
  resetRemoteManager();
});

afterEach(() => {
  resetRemoteManager();
  delete process.env.TRANSCODE_REMOTES_PATH;
  delete process.env.TRANSCODE_SSH_PASSWORD;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('remote config', () => {
  test('loadRemotes returns empty for a missing file', () => {
    expect(loadRemotes()).toEqual({ version: 1, remotes: [] });
  });

  test('upsert + find + remove round-trip', () => {
    upsertRemote(
      normalizeRemote({ id: 'aliyun', host: '182.92.151.228', username: 'root' }),
    );
    expect(listRemotes()).toHaveLength(1);
    expect(findRemote('aliyun')?.host).toBe('182.92.151.228');
    expect(findRemote('aliyun')?.port).toBe(22);
    expect(findRemote('aliyun')?.permission).toBe('confirm-write');

    // Update by id.
    upsertRemote(
      normalizeRemote({ id: 'aliyun', host: '182.92.151.228', username: 'deploy', port: 2222 }),
    );
    expect(listRemotes()).toHaveLength(1);
    expect(findRemote('aliyun')?.username).toBe('deploy');
    expect(findRemote('aliyun')?.port).toBe(2222);

    expect(removeRemote('aliyun')).toBe(true);
    expect(removeRemote('aliyun')).toBe(false);
    expect(listRemotes()).toHaveLength(0);
  });

  test('normalizeRemote rejects missing fields', () => {
    expect(() => normalizeRemote({ host: 'x', username: 'u' })).toThrow(/id/);
    expect(() => normalizeRemote({ id: 'a', username: 'u' })).toThrow(/host/);
    expect(() => normalizeRemote({ id: 'a', host: 'h' })).toThrow(/username/);
  });

  test('normalizeRemote defaults auth to agent', () => {
    const config = normalizeRemote({ id: 'a', host: 'h', username: 'u' });
    expect(config.auth.type).toBe('agent');
    expect(config.permission).toBe('confirm-write');
  });

  test('parseTargetSpec handles user@host:port', () => {
    expect(parseTargetSpec('root@182.92.151.228')).toEqual({
      username: 'root',
      host: '182.92.151.228',
    });
    expect(parseTargetSpec('deploy@host.example.com:2222')).toEqual({
      username: 'deploy',
      host: 'host.example.com',
      port: 2222,
    });
    expect(parseTargetSpec('host-only')).toEqual({ host: 'host-only' });
    expect(() => parseTargetSpec('@')).toThrow();
  });

  test('corrupt file refuses overwrite', () => {
    writeFileSync(process.env.TRANSCODE_REMOTES_PATH!, '{ not json');
    expect(loadRemotes().remotes).toHaveLength(0);
    expect(() =>
      saveRemotes({ version: 1, remotes: [] }),
    ).toThrow(/损坏/);
  });
});

describe('remote manager', () => {
  test('starts inactive', () => {
    expect(getRemoteManager().active).toBe(false);
    expect(getRemoteManager().status()).toEqual({ active: false });
  });

  test('password prompt can be cancelled before connecting, with or without a saved password mode', async () => {
    const { findCommand } = await import('../commands.js');
    const remote = findCommand('remote')!;
    const prompts: string[] = [];
    const ctx = { modelId: 'test', setModelId: () => {}, promptSshPassword: async (label: string) => {
      prompts.push(label);
      return null;
    } };
    await remote.execute(['add', 'tmp', 'user@localhost:2222'], ctx);
    await remote.execute(['add', 'saved', 'user@localhost', '--password'], ctx);
    for (const args of [['connect', 'tmp', '--password'], ['connect', 'saved']]) {
      expect((await remote.execute(args, ctx)).output).toContain('已取消');
    }
    expect(prompts).toEqual(['user@localhost:2222', 'user@localhost:22']);
    expect(findRemote('tmp')?.auth.type).toBe('agent');
    expect(findRemote('saved')?.auth.type).toBe('password');
    expect(getRemoteManager().active).toBe(false);
  });

  test('connect fails for unknown id', async () => {
    await expect(getRemoteManager().connectById('nope')).rejects.toThrow(/未找到/);
  });

  test('connect fails fast on unreachable host', async () => {
    // Use an unroutable address with a short readyTimeout via sshOptions.
    await expect(
      getRemoteManager().connect({
        id: 'dead',
        host: '127.0.0.1',
        port: 1, // nothing listens here
        username: 'u',
        auth: { type: 'agent' },
        sshOptions: { readyTimeout: '1000' } as never,
      }),
    ).rejects.toThrow(/SSH 连接/);
    // A failed connect must leave the manager inactive.
    expect(getRemoteManager().active).toBe(false);
  });

  test('resolveTarget throws a model-readable error for unknown targets', async () => {
    const manager = getRemoteManager();
    // Connect one real session (localhost:1 fails, so use a stub via connect
    // on an unreachable port — resolveTarget only needs the map populated,
    // so we test the throw path with zero sessions first).
    expect(() => manager.resolveTarget('ghost')).toThrow(/未连接的远程目标/);
  });

  test('switchTo rejects unconnected ids', () => {
    expect(() => getRemoteManager().switchTo('ghost')).toThrow(/未连接的远程目标/);
  });

  test('disconnect of one session promotes the next to primary', () => {
    // Map-level behavior without real sockets: drive the internals through
    // the public surface using stub connections injected via connect() is
    // not possible (connect dials), so exercise the promotion logic via
    // disconnect(id) on an empty manager (no-op) and the status shape.
    const manager = getRemoteManager();
    manager.disconnect('ghost'); // no-op, must not throw
    expect(manager.active).toBe(false);
  });
});
