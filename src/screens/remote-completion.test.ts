import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { findRemote, normalizeRemote, saveRemotes } from '../remote/config.js';
import { remoteCompletion } from './remote-completion.js';
import REPL from './REPL.js';

const saved = ['dev', 'dev-2', 'qa box'].map(id => normalizeRemote({ id, host: 'test.invalid', username: 'user' }));
const menu = (input: string) => remoteCompletion(input, saved, ['dev-2', 'dev']);
const names = (input: string) => menu(input)?.candidates.map(row => row.name);

describe('/remote completion', () => {
  test('bare command keeps help; subcommands filter and advance without executing', () => {
    for (const line of ['/remote', '/remotes ', 'chat /remote ', '/remote list\n']) expect(menu(line)).toBeNull();
    expect(names('/remote ')?.sort()).toEqual(['add', 'connect', 'disconnect', 'edit', 'help', 'list', 'remove', 'status', 'switch']);
    expect(names('/remote s')).toEqual(['status', 'switch']);
    expect(menu('/remote  co')?.candidates[0]?.line).toBe('/remote  connect ');
    expect(menu('/remote connect')?.tabLine).toBe('/remote connect ');
    expect(names('/remote disconnect')).toEqual([]);
    expect(names('/remote list')).toEqual([]);
  });

  test('saved vs connected ids, primary first, exact id wins even when another has that prefix', () => {
    for (const sub of ['connect', 'edit', 'remove']) expect(names(`/remote ${sub} `)).toEqual(['dev', 'dev-2', 'qa box']);
    for (const sub of ['switch', 'disconnect']) expect(names(`/remote ${sub} `)).toEqual(['dev-2', 'dev']);
    expect(menu('/remote switch ')?.candidates[0]?.description).toContain('主目标');
    expect(names('/remote remove dev')).toEqual([]);
    expect(menu('/remote edit qa')?.candidates[0]?.line).toBe('/remote edit "qa box" ');
    expect(remoteCompletion('/remote connect ', [], [])?.hint).toContain('/remote add');
    expect(remoteCompletion('/remote switch ', saved, [])?.hint).toContain('/remote connect');
  });

  test('password, key, agent in order; completing a missing key prompts for a local path', () => {
    for (const line of ['/remote add demo u@host ', '/remote connect dev ']) {
      expect(names(line)?.slice(0, 3)).toEqual(['--password', '--key', '--agent']);
      expect(names(`${line}--auth `)).toEqual(['password', 'key', 'agent']);
      expect(menu(`${line}--k`)?.candidates[0]?.line).toBe(`${line}--key `);
    }
    expect(names('/remote edit dev auth ')).toEqual(['password', 'key', 'agent']);
    expect(menu('/remote edit dev auth k')?.candidates[0]?.line).toBe('/remote edit dev keyPath ');
    expect(names('/remote connect dev --agent ')).toEqual(['--cwd']);
    expect(names('/remote connect dev --password')).toEqual([]);
  });

  test('edit fields, flag values and quoted paths preserve earlier arguments', () => {
    expect(names('/remote edit dev ')).toEqual(['auth', 'keyPath', 'cwd', 'environment', 'permission']);
    expect(names('/remote edit dev permission ')).toEqual(['read-only', 'confirm-write', 'auto']);
    expect(names('/remote edit dev environment ')).toEqual(['development', 'staging', 'production']);
    expect(names('/remote add d u@h --permission r')).toEqual(['read-only']);
    const line = '/remote add d u@h --key "/my keys/test" ';
    expect(names(line)).toEqual(['--cwd', '--env', '--permission']);
    expect(menu(`${line}--env st`)?.candidates[0]?.line).toBe(`${line}--env staging`);
    expect(menu('/remote add d u@h --key "/my ')).toBeNull();
  });
});

describe('/remote REPL', () => {
  let dir: string;
  let instance: ReturnType<typeof render>;
  const oldEnv = new Map<string, string | undefined>();
  const frame = () => (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  async function type(text: string) {
    for (const ch of text) instance.stdin.write(ch);
    await settle();
  }
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'remote-completion-'));
    for (const name of ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_REMOTES_PATH', 'TRANSCODE_USER_DIR']) {
      oldEnv.set(name, process.env[name]);
      process.env[name] = join(dir, name);
    }
    saveRemotes({ version: 1, remotes: saved });
    instance = render(React.createElement(REPL, { ctx: { modelId: 'stub', setModelId: () => {} } }));
    await settle();
  });
  afterEach(async () => {
    instance.unmount();
    await settle();
    for (const [name, value] of oldEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test('Tab completes connect, arrows choose a server, Enter completes before prompting; Esc cancels', async () => {
    await type('/remote co');
    expect(frame()).toContain('连接已保存的服务器');
    await type('\t');
    expect(frame()).toContain('/remote connect ▎');
    expect(frame()).toContain('user@test.invalid:22');
    instance.stdin.write('\x1b[B');
    await settle();
    await type('\r');
    expect(frame()).toContain('/remote connect dev-2▎');
    expect(frame()).not.toContain('SSH 密码');
    await type('\r');
    expect(frame()).toContain('SSH 密码');
    await type('mock-input');
    expect(frame()).not.toContain('mock-input');
    await type('\x1b');
    expect(frame()).toContain('已取消 SSH 连接');
    expect(frame()).not.toContain('mock-input');
  });

  test('Esc closes suggestions; picking a server for removal does not delete it', async () => {
    await type('/remote ');
    expect(frame()).toContain('连接已保存的服务器');
    await type('\x1b');
    expect(frame()).not.toContain('连接已保存的服务器');
    await type('rem');
    await type('\t');
    await type('\r');
    expect(frame()).toContain('/remote remove dev▎');
    expect(findRemote('dev')).toBeDefined();
  });
});
