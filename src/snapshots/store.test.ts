import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TURN_BYTES,
  decodeRelPath,
  deleteTurn,
  encodeRelPath,
  latestTurnNo,
  readTurnMeta,
  sessionIds,
  snapshotsRoot,
  turnDir,
  writeTurnMeta,
  type TurnMeta,
} from './store.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'transcode-snapstore-test-'));
  process.env.TRANSCODE_SNAPSHOTS_DIR = dir;
});
afterEach(() => {
  delete process.env.TRANSCODE_SNAPSHOTS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const sampleMeta = (): TurnMeta => ({
  files: { 'a%20b.ts': 'a b.ts' },
  created: ['新文件.ts'],
  uncovered: ['超大.bin'],
  gitRestore: ['删掉.ts'],
  gitModified: ['改掉.ts'],
  touchedAfter: { 'a b.ts': 'deadbeef', '删掉.ts': '' },
  toolsSeen: { bash: true, mcp: ['mcp__x__y'] },
});

describe('snapshots store', () => {
  test('snapshotsRoot 尊重 TRANSCODE_SNAPSHOTS_DIR 覆盖', () => {
    expect(snapshotsRoot()).toBe(dir);
  });

  test('相对路径编码往返(空格/CJK/分隔符)', () => {
    const rel = 'a b/中文.ts';
    const encoded = encodeRelPath(rel);
    expect(encoded).not.toContain('/');
    expect(decodeRelPath(encoded)).toBe(rel);
  });

  test('meta 原子写读往返;缺轮为 null', () => {
    writeTurnMeta('s1', 2, sampleMeta());
    expect(readTurnMeta('s1', 2)).toEqual(sampleMeta());
    expect(readTurnMeta('s1', 3)).toBeNull();
  });

  test('损坏 meta 读为 null,不抛', () => {
    mkdirSync(turnDir('s2', 1), { recursive: true });
    writeFileSync(path.join(turnDir('s2', 1), 'meta.json'), '{oops');
    expect(readTurnMeta('s2', 1)).toBeNull();
  });

  test('latestTurnNo 取最大数字目录,忽略非数字名', () => {
    const base = path.join(dir, 's3');
    for (const name of ['3', '17', 'meta 垃圾文件']) mkdirSync(path.join(base, name), { recursive: true });
    expect(latestTurnNo('s3')).toBe(17);
    expect(latestTurnNo('不存在')).toBe(0);
  });

  test('deleteTurn 删除轮目录;sessionIds 列出会话', () => {
    writeTurnMeta('s4', 1, sampleMeta());
    expect(existsSync(turnDir('s4', 1))).toBe(true);
    expect(sessionIds()).toContain('s4');
    deleteTurn('s4', 1);
    expect(existsSync(turnDir('s4', 1))).toBe(false);
  });

  test('默认上限常量与 spec 一致(10 MiB / 100 MiB)', () => {
    expect(DEFAULT_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_MAX_TURN_BYTES).toBe(100 * 1024 * 1024);
  });
});

describe('gcSnapshots', () => {
  test('超龄轮删除;每会话留最新 50 轮;新数据不动;空会话目录清掉', async () => {
    const { gcSnapshots } = await import('./store.js');
    const DAY = 24 * 60 * 60 * 1000;
    const touch = (p: string, ageDays: number) => {
      const t = new Date(Date.now() - ageDays * DAY);
      utimesSync(p, t, t);
    };

    // 会话 1:超龄轮
    writeTurnMeta('old', 1, sampleMeta());
    writeTurnMeta('old', 2, sampleMeta());
    touch(turnDir('old', 1), 40);
    touch(turnDir('old', 2), 40);
    // 会话 2:55 个新轮
    for (let i = 1; i <= 55; i++) writeTurnMeta('deep', i, sampleMeta());
    // 会话 3:新鲜小会话
    writeTurnMeta('fresh', 1, sampleMeta());

    await gcSnapshots({ maxAgeDays: 30, keepPerSession: 50 });

    expect(existsSync(turnDir('old', 1))).toBe(false);
    expect(existsSync(turnDir('old', 2))).toBe(false);
    expect(existsSync(path.join(dir, 'old'))).toBe(false); // 空会话目录清除
    expect(latestTurnNo('deep')).toBe(55);
    expect(existsSync(turnDir('deep', 5))).toBe(false);  // 深度裁剪
    expect(existsSync(turnDir('deep', 6))).toBe(true);
    expect(existsSync(turnDir('fresh', 1))).toBe(true);
  });
});
