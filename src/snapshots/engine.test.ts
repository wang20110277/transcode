import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readTurnMeta, turnDir } from './store.js';
import { TurnSnapshot } from './engine.js';

let work: string;
let snapDir: string;

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'transcode-snapengine-test-'));
  snapDir = mkdtempSync(path.join(tmpdir(), 'transcode-snapengine-snap-'));
  process.env.TRANSCODE_SNAPSHOTS_DIR = snapDir;
});
afterEach(() => {
  delete process.env.TRANSCODE_SNAPSHOTS_DIR;
  rmSync(work, { recursive: true, force: true });
  rmSync(snapDir, { recursive: true, force: true });
});

describe('TurnSnapshot 声明式改前钩', () => {
  test('首触拷原内容:磁盘已改,快照仍是原字节,权限位保留', async () => {
    const file = path.join(work, 'a.txt');
    writeFileSync(file, 'ORIGINAL');
    chmodSync(file, 0o755);
    const snap = new TurnSnapshot({ sessionId: 's', turnNo: 1, root: work });
    await snap.ensureOriginal(file);
    writeFileSync(file, 'CHANGED');

    const meta = readTurnMeta('s', 1)!;
    expect(Object.values(meta.files)).toEqual(['a.txt']);
    const stored = path.join(turnDir('s', 1), 'files', 'a.txt');
    expect(readFileSync(stored, 'utf8')).toBe('ORIGINAL');
    expect(statSync(stored).mode & 0o777).toBe(0o755);
  });

  test('不存在的路径记入 created,并立即落盘 meta(崩溃安全)', async () => {
    const snap = new TurnSnapshot({ sessionId: 's', turnNo: 2, root: work });
    await snap.ensureOriginal(path.join(work, 'new', 'b.txt'));
    expect(readTurnMeta('s', 2)!.created).toEqual(['new/b.txt']);
  });

  test('超 maxFileBytes 跳过并进 uncovered,轮继续;累计超 maxTurnBytes 同理', async () => {
    const big = path.join(work, 'big.bin');
    const small = path.join(work, 'small.txt');
    writeFileSync(big, 'x'.repeat(50));
    writeFileSync(small, 'ok');
    const snap = new TurnSnapshot({ sessionId: 's', turnNo: 3, root: work, maxFileBytes: 5 });
    await snap.ensureOriginal(big);
    await snap.ensureOriginal(small);
    const meta = readTurnMeta('s', 3)!;
    expect(meta.uncovered).toEqual(['big.bin']);
    expect(Object.values(meta.files)).toEqual(['small.txt']);

    const f1 = path.join(work, 't1.txt');
    const f2 = path.join(work, 't2.txt');
    writeFileSync(f1, 'aaa');
    writeFileSync(f2, 'bbb');
    const capped = new TurnSnapshot({ sessionId: 's', turnNo: 4, root: work, maxTurnBytes: 4 });
    await capped.ensureOriginal(f1);
    await capped.ensureOriginal(f2);
    const meta2 = readTurnMeta('s', 4)!;
    expect(meta2.uncovered).toEqual(['t2.txt']);
    expect(Object.values(meta2.files)).toEqual(['t1.txt']);
  });

  test('同路径二次 ensureOriginal 不重复拷,快照保持首触字节', async () => {
    const file = path.join(work, 'a.txt');
    writeFileSync(file, 'FIRST');
    const snap = new TurnSnapshot({ sessionId: 's', turnNo: 5, root: work });
    await snap.ensureOriginal(file);
    writeFileSync(file, 'SECOND');
    await snap.ensureOriginal(file);
    writeFileSync(file, 'THIRD');
    expect(readFileSync(path.join(turnDir('s', 5), 'files', 'a.txt'), 'utf8')).toBe('FIRST');
    expect(Object.keys(readTurnMeta('s', 5)!.files)).toHaveLength(1);
  });

  test('无任何可恢复状态时 seal() 删掉轮目录;有状态则保留并写 meta', async () => {
    const empty = new TurnSnapshot({ sessionId: 's', turnNo: 6, root: work });
    empty.noteExternal('bash');
    await empty.seal();
    expect(existsSync(turnDir('s', 6))).toBe(false);

    const file = path.join(work, 'a.txt');
    writeFileSync(file, 'X');
    const snap = new TurnSnapshot({ sessionId: 's', turnNo: 7, root: work });
    await snap.ensureOriginal(file);
    snap.noteExternal('bash');
    snap.noteExternal('mcp__srv__tool');
    snap.noteExternal('mcp__srv__tool');
    await snap.seal();
    const meta = readTurnMeta('s', 7)!;
    expect(meta.toolsSeen).toEqual({ bash: true, mcp: ['mcp__srv__tool'] });
    expect(existsSync(turnDir('s', 7))).toBe(true);
  });
});
