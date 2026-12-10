import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { encodeRelPath, readTurnMeta, turnDir, writeTurnMeta } from './store.js';
import { GIT_STATUS_GAP, TurnSnapshot, applyUndo, type GitOps } from './engine.js';

const execFileAsync = promisify(execFile);
const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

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

describe('TurnSnapshot git 层', () => {
  /** status 依次返回 calls 中的值(null = 非仓库);show 透传 showResult。 */
  const fakeGit = (calls: Array<string | null>, showResult: Buffer | null = null): GitOps => {
    let i = 0;
    return {
      status: async () => {
        const z = calls[Math.min(i++, calls.length - 1)] ?? null;
        return z === null ? null : { gitRoot: work, porcelain: z };
      },
      show: async () => showResult,
    };
  };

  test('非 git 目录:ensureGitBaseline 无操作,inGitRepo 为 false', async () => {
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 1, root: work, git: fakeGit([null]) });
    await snap.ensureGitBaseline();
    expect(snap.inGitRepo).toBe(false);
    await snap.seal();
    expect(existsSync(turnDir('g', 1))).toBe(false);
  });

  test('脏区基线:dirty + untracked 拷原内容,路径含空格/CJK(NUL 分隔)解析正确', async () => {
    writeFileSync(path.join(work, 'd.txt'), 'DIRTY');
    mkdirSync(path.join(work, 'a b'));
    writeFileSync(path.join(work, 'a b', '中 文.ts'), 'SPACED');
    writeFileSync(path.join(work, 'u.txt'), 'UNTRACKED');
    const z = ' M d.txt\0?? u.txt\0 M a b/中 文.ts\0';
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 2, root: work, git: fakeGit([z, z]) });
    await snap.ensureGitBaseline();
    expect(snap.inGitRepo).toBe(true);
    const meta = readTurnMeta('g', 2)!;
    expect(Object.values(meta.files).sort()).toEqual(['a b/中 文.ts', 'd.txt', 'u.txt']);
    expect(readFileSync(path.join(turnDir('g', 2), 'files', 'd.txt'), 'utf8')).toBe('DIRTY');
    expect(readFileSync(path.join(turnDir('g', 2), 'files', encodeRelPath('a b/中 文.ts')), 'utf8')).toBe('SPACED');
  });

  test('D/R 条目不崩溃:已删旧路径进 uncovered,重命名新路径拷贝', async () => {
    writeFileSync(path.join(work, 'r-new.ts'), 'NEW');
    const z = ' D gone.ts\0R  r-new.ts\0r-old.ts\0';
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 3, root: work, git: fakeGit([z, z]) });
    await snap.ensureGitBaseline();
    const meta = readTurnMeta('g', 3)!;
    expect(meta.uncovered.sort()).toEqual(['gone.ts', 'r-old.ts']);
    expect(Object.values(meta.files)).toEqual(['r-new.ts']);
  });

  test('ensureOriginal 先跑基线:未触碰的脏文件也进快照(次序裁定)', async () => {
    writeFileSync(path.join(work, 'dirty.txt'), 'D');
    writeFileSync(path.join(work, 'touched.txt'), 'T');
    const z = ' M dirty.txt\0';
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 4, root: work, git: fakeGit([z, z]) });
    await snap.ensureOriginal(path.join(work, 'touched.txt')); // 本轮首个声明式写
    const meta = readTurnMeta('g', 4)!;
    expect(Object.values(meta.files).sort()).toEqual(['dirty.txt', 'touched.txt']);
  });

  test('seal:轮内 bash 新建进 created;干净被删进 gitRestore;touchedAfter 全记', async () => {
    writeFileSync(path.join(work, 'd.txt'), 'D1');
    writeFileSync(path.join(work, 'u.txt'), 'U');
    writeFileSync(path.join(work, 'c.txt'), 'CLEAN'); // 基线时干净:不出现在 status
    const before = ' M d.txt\0?? u.txt\0';
    const after = ' M d.txt\0?? u.txt\0?? v.txt\0 D c.txt\0';
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 5, root: work, git: fakeGit([before, after]) });
    await snap.ensureGitBaseline();
    writeFileSync(path.join(work, 'v.txt'), 'V'); // bash 新建
    rmSync(path.join(work, 'c.txt')); // bash 删掉干净跟踪文件
    await snap.seal();
    const meta = readTurnMeta('g', 5)!;
    expect(meta.created).toEqual(['v.txt']);
    expect(meta.gitRestore).toEqual(['c.txt']);
    expect(meta.touchedAfter['d.txt']).toBe(sha256Hex('D1'));
    expect(meta.touchedAfter['v.txt']).toBe(sha256Hex('V'));
    expect(meta.touchedAfter['u.txt']).toBe(sha256Hex('U'));
  });

  test('seal 时 git 状态不可用(超时/超限):uncovered 记诚实标记,不静默(#53)', async () => {
    writeFileSync(path.join(work, 'd.txt'), 'D1');
    const before = ' M d.txt\0';
    // 基线拿到状态;seal 的 post-status 拿 null —— bash 新建/被删跟踪
    // 文件从此发现不了,过去整段静默跳过,/undo 报告残缺而无痕迹。
    const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 6, root: work, git: fakeGit([before, null]) });
    await snap.ensureGitBaseline();
    writeFileSync(path.join(work, 'v.txt'), 'V'); // bash 新建,post-status 盲区
    await snap.seal();
    const meta = readTurnMeta('g', 6)!;
    expect(meta.uncovered).toContain(GIT_STATUS_GAP);
  });

  test('#68 跨轮去重:与上轮 seal 哈希相同的脏文件硬链不重拷(同 inode)', async () => {
    writeFileSync(path.join(work, 'big.txt'), 'SAME-BYTES');
    const z = ' M big.txt\0';
    const t1 = new TurnSnapshot({ sessionId: 'dedup', turnNo: 1, root: work, git: fakeGit([z, z]) });
    await t1.ensureGitBaseline();
    await t1.seal();
    const t2 = new TurnSnapshot({ sessionId: 'dedup', turnNo: 2, root: work, git: fakeGit([z, z]) });
    await t2.ensureGitBaseline();
    const f1 = path.join(turnDir('dedup', 1), 'files', 'big.txt');
    const f2 = path.join(turnDir('dedup', 2), 'files', 'big.txt');
    expect(existsSync(f2)).toBe(true);
    expect(statSync(f2).ino).toBe(statSync(f1).ino); // 硬链:同一 inode
    expect(readFileSync(f2, 'utf8')).toBe('SAME-BYTES');
  });

  test('#68 生命周期:去重硬链在上轮目录被 /undo 消费(删目录)后仍持有数据', async () => {
    writeFileSync(path.join(work, 'keep.txt'), 'STABLE');
    const z = ' M keep.txt\0';
    const t1 = new TurnSnapshot({ sessionId: 'life', turnNo: 1, root: work, git: fakeGit([z, z]) });
    await t1.ensureGitBaseline();
    await t1.seal();
    const t2 = new TurnSnapshot({ sessionId: 'life', turnNo: 2, root: work, git: fakeGit([z, z]) });
    await t2.ensureGitBaseline();
    await t2.seal();
    const r1 = await applyUndo('life', work, { overwriteDiverged: false });
    expect(r1.turnNo).toBe(2); // 消费第 2 轮,目录被删
    const f1 = path.join(turnDir('life', 1), 'files', 'keep.txt');
    expect(existsSync(f1)).toBe(true); // 硬链同伴被删名,第 1 轮自己的名字仍在
    expect(readFileSync(f1, 'utf8')).toBe('STABLE');
    const r2 = await applyUndo('life', work, { overwriteDiverged: false });
    expect(r2.turnNo).toBe(1);
    expect(readFileSync(path.join(work, 'keep.txt'), 'utf8')).toBe('STABLE');
  });

  test('#68 上轮快照缺失/哈希不匹配时回退真拷贝(不同 inode)', async () => {
    writeFileSync(path.join(work, 'c1.txt'), 'V1');
    const z1 = ' M c1.txt\0';
    const t1 = new TurnSnapshot({ sessionId: 'fallback', turnNo: 1, root: work, git: fakeGit([z1, z1]) });
    await t1.ensureGitBaseline();
    await t1.seal();
    // 轮间内容变了:哈希不匹配 → 拷贝
    writeFileSync(path.join(work, 'c1.txt'), 'V2-CHANGED');
    writeFileSync(path.join(work, 'c2.txt'), 'NEW');
    const z2 = ' M c1.txt\0 M c2.txt\0';
    const t2 = new TurnSnapshot({ sessionId: 'fallback', turnNo: 2, root: work, git: fakeGit([z2, z2]) });
    await t2.ensureGitBaseline();
    expect(statSync(path.join(turnDir('fallback', 2), 'files', 'c1.txt')).ino).not.toBe(
      statSync(path.join(turnDir('fallback', 1), 'files', 'c1.txt')).ino,
    );
    expect(readFileSync(path.join(turnDir('fallback', 2), 'files', 'c1.txt'), 'utf8')).toBe('V2-CHANGED');
    expect(readFileSync(path.join(turnDir('fallback', 2), 'files', 'c2.txt'), 'utf8')).toBe('NEW');
  });

  test('#68 盲区标记单独保轮:干净基线 + seal 状态不可用,轮目录留下供 /undo 报出', async () => {
    const t = new TurnSnapshot({ sessionId: 'gap', turnNo: 1, root: work, git: fakeGit(['', null]) });
    await t.ensureGitBaseline();
    await t.seal();
    expect(existsSync(turnDir('gap', 1))).toBe(true);
    expect(readTurnMeta('gap', 1)!.uncovered).toContain(GIT_STATUS_GAP);
  });

  test('真仓库集成:基线→改→删→seal,快照是轮前字节', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'transcode-snapgit-test-'));
    try {
      await execFileAsync('git', ['init', '-q'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 't@t'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 't'], { cwd: repo });
      writeFileSync(path.join(repo, 'clean.txt'), 'CLEAN');
      writeFileSync(path.join(repo, 'dirty.txt'), 'BEFORE');
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: repo });
      writeFileSync(path.join(repo, 'dirty.txt'), 'AFTER'); // 制造脏区
      writeFileSync(path.join(repo, 'untracked.txt'), 'UN');

      const snap = new TurnSnapshot({ sessionId: 'g', turnNo: 6, root: repo }); // realGitOps 默认
      await snap.ensureGitBaseline();
      expect(snap.inGitRepo).toBe(true);
      writeFileSync(path.join(repo, 'dirty.txt'), 'MIDTURN');
      writeFileSync(path.join(repo, 'bashnew.txt'), 'BN');
      rmSync(path.join(repo, 'clean.txt'));
      await snap.seal();

      const meta = readTurnMeta('g', 6)!;
      // 快照存轮前(脏区)字节 'AFTER',此刻磁盘已是 'MIDTURN'
      expect(readFileSync(path.join(turnDir('g', 6), 'files', 'dirty.txt'), 'utf8')).toBe('AFTER');
      expect(readFileSync(path.join(turnDir('g', 6), 'files', 'untracked.txt'), 'utf8')).toBe('UN');
      expect(meta.created).toContain('bashnew.txt');
      expect(meta.gitRestore).toContain('clean.txt');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('applyUndo', () => {
  test('正常恢复+消费:连续 undo 逐轮回退,uncovered 透传', async () => {
    const a = path.join(work, 'a.txt');
    writeFileSync(a, 'ONE');
    const s1 = new TurnSnapshot({ sessionId: 'u', turnNo: 1, root: work, git: { status: async () => null, show: async () => null } });
    await s1.ensureOriginal(a);
    writeFileSync(a, 'TWO'); // 第 1 轮的写
    await s1.seal();
    const s2 = new TurnSnapshot({ sessionId: 'u', turnNo: 2, root: work, git: { status: async () => null, show: async () => null } });
    await s2.ensureOriginal(a);
    writeFileSync(a, 'THREE'); // 第 2 轮的写
    await s2.seal();
    expect(readFileSync(a, 'utf8')).toBe('THREE');

    const r1 = await applyUndo('u', work, { overwriteDiverged: false });
    expect(r1.applied).toBe(true);
    expect(r1.turnNo).toBe(2);
    expect(r1.restored).toEqual(['a.txt']);
    expect(readFileSync(a, 'utf8')).toBe('TWO');

    const r2 = await applyUndo('u', work, { overwriteDiverged: false });
    expect(r2.applied).toBe(true);
    expect(r2.turnNo).toBe(1);
    expect(readFileSync(a, 'utf8')).toBe('ONE');

    const r3 = await applyUndo('u', work, { overwriteDiverged: false });
    expect(r3.applied).toBe(false);
    expect(r3.turnNo).toBe(null);
  });

  test('分歧:轮后手工改动 → 不覆盖并报告;overwriteDiverged 才盖', async () => {
    const a = path.join(work, 'a.txt');
    writeFileSync(a, 'BASE');
    const s = new TurnSnapshot({ sessionId: 'u', turnNo: 1, root: work, git: { status: async () => null, show: async () => null } });
    await s.ensureOriginal(a);
    writeFileSync(a, 'TURN');
    await s.seal();
    writeFileSync(a, 'HACKED'); // 用户轮后手工改

    const dry = await applyUndo('u', work, { overwriteDiverged: false });
    expect(dry.applied).toBe(false);
    expect(dry.diverged).toEqual(['a.txt']);
    expect(readFileSync(a, 'utf8')).toBe('HACKED'); // 未动
    expect(readTurnMeta('u', 1)).not.toBeNull(); // 栈未消费

    const over = await applyUndo('u', work, { overwriteDiverged: true });
    expect(over.applied).toBe(true);
    expect(readFileSync(a, 'utf8')).toBe('BASE');
    expect(readTurnMeta('u', 1)).toBeNull();
  });

  test('created 删除:轮内新建文件被移除', async () => {
    const n = path.join(work, 'made', 'n.txt');
    const s = new TurnSnapshot({ sessionId: 'u', turnNo: 1, root: work, git: { status: async () => null, show: async () => null } });
    await s.ensureOriginal(n); // 不存在 → created
    mkdirSync(path.dirname(n), { recursive: true });
    writeFileSync(n, 'X');
    await s.seal();
    const r = await applyUndo('u', work, { overwriteDiverged: false });
    expect(r.deleted).toEqual(['made/n.txt']);
    expect(existsSync(n)).toBe(false);
  });

  test('gitRestore:从 HEAD 恢复;目标已存在算 diverged,overwrite 才写回', async () => {
    const showGit = (buf: Buffer | null): GitOps => ({ status: async () => null, show: async () => buf });
    const twoPhase = (before: string, after: string): GitOps => {
      let i = 0;
      return {
        status: async () => ({ gitRoot: work, porcelain: ++i === 1 ? before : after }),
        show: async () => Buffer.from('FROMHEAD'),
      };
    };
    // 轮:基线干净(c.txt 未列出)→ 轮内被删 → seal 的 post-status 报 ' D'
    const build = async (sessionId: string) => {
      writeFileSync(path.join(work, 'c.txt'), 'C');
      const snap = new TurnSnapshot({ sessionId, turnNo: 1, root: work, git: twoPhase('', ' D c.txt\0') });
      await snap.ensureGitBaseline();
      rmSync(path.join(work, 'c.txt'));
      await snap.seal();
      expect(readTurnMeta(sessionId, 1)!.gitRestore).toEqual(['c.txt']);
    };

    await build('u1');
    const r1 = await applyUndo('u1', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: false });
    expect(r1.applied).toBe(true);
    expect(r1.gitRestored).toEqual(['c.txt']);
    expect(readFileSync(path.join(work, 'c.txt'), 'utf8')).toBe('FROMHEAD');

    await build('u2');
    writeFileSync(path.join(work, 'c.txt'), 'RECREATED'); // 用户轮后重建
    const dry = await applyUndo('u2', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: false });
    expect(dry.applied).toBe(false);
    expect(dry.diverged).toEqual(['c.txt']);
    expect(readFileSync(path.join(work, 'c.txt'), 'utf8')).toBe('RECREATED');
    const over = await applyUndo('u2', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: true });
    expect(over.applied).toBe(true);
    expect(readFileSync(path.join(work, 'c.txt'), 'utf8')).toBe('FROMHEAD');
  });
});

describe('seal 补盲:bash 改动基线时干净的已跟踪文件', () => {
  test('记入 gitModified,轮不删,undo 从 HEAD 写回;轮后再手工改算分歧', async () => {
    const showGit = (buf: Buffer | null): GitOps => ({ status: async () => null, show: async () => buf });
    const twoPhase = (before: string, after: string): GitOps => {
      let i = 0;
      return {
        status: async () => ({ gitRoot: work, porcelain: ++i === 1 ? before : after }),
        show: async () => Buffer.from('FROMHEAD'),
      };
    };
    const build = async (sessionId: string) => {
      writeFileSync(path.join(work, 'c.txt'), 'CLEAN'); // 基线时干净
      const snap = new TurnSnapshot({ sessionId, turnNo: 1, root: work, git: twoPhase('', ' M c.txt\0') });
      await snap.ensureGitBaseline();
      writeFileSync(path.join(work, 'c.txt'), 'BASHED'); // bash 轮中改动
      await snap.seal();
    };

    await build('m1');
    const meta = readTurnMeta('m1', 1)!;
    expect(meta.gitModified).toEqual(['c.txt']);
    expect(meta.touchedAfter['c.txt']).toBe(sha256Hex('BASHED'));
    expect(existsSync(turnDir('m1', 1))).toBe(true); // 不再当空轮删除

    const r = await applyUndo('m1', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: false });
    expect(r.applied).toBe(true);
    expect(r.gitRestored).toEqual(['c.txt']);
    expect(readFileSync(path.join(work, 'c.txt'), 'utf8')).toBe('FROMHEAD');

    await build('m2');
    writeFileSync(path.join(work, 'c.txt'), 'HAND'); // 轮结束后手工改
    const dry = await applyUndo('m2', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: false });
    expect(dry.applied).toBe(false);
    expect(dry.diverged).toEqual(['c.txt']);
    const over = await applyUndo('m2', work, { git: showGit(Buffer.from('FROMHEAD')), overwriteDiverged: true });
    expect(over.applied).toBe(true);
    expect(readFileSync(path.join(work, 'c.txt'), 'utf8')).toBe('FROMHEAD');
  });
});

describe('/cd 跨目录撤销:meta 记录轮根', () => {
  test('meta 落盘轮根 root,快照构建后目录可追溯', async () => {
    writeFileSync(path.join(work, 'a.txt'), 'BASE');
    const snap = new TurnSnapshot({ sessionId: 'cdr', turnNo: 1, root: work });
    await snap.ensureOriginal(path.join(work, 'a.txt'));
    expect(readTurnMeta('cdr', 1)!.root).toBe(work);
  });

  test('applyUndo 优先 meta 里的轮根:恢复落回原目录,不吃当前传入的别的 root', async () => {
    const file = path.join(work, 'a.txt');
    writeFileSync(file, 'BASE');
    const snap = new TurnSnapshot({ sessionId: 'cdr', turnNo: 2, root: work });
    await snap.ensureOriginal(file);
    writeFileSync(file, 'TURN');
    await snap.seal();

    // /cd 之后的调用形态:REPL 传的是当前 cwd(别的目录)
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'transcode-snapengine-other-'));
    try {
      const report = await applyUndo('cdr', elsewhere, { overwriteDiverged: false });
      expect(report.applied).toBe(true);
      expect(report.root).toBe(work);
      expect(readFileSync(file, 'utf8')).toBe('BASE'); // 恢复在原轮根
      expect(existsSync(path.join(elsewhere, 'a.txt'))).toBe(false); // 没落去别处
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test('旧 meta(无 root 字段)回退调用方传入的 root', async () => {
    writeFileSync(path.join(work, 'old.txt'), 'NEW');
    const legacyMeta = {
      files: { 'old.txt': 'old.txt' },
      created: [],
      uncovered: [],
      gitRestore: [],
      gitModified: [],
      touchedAfter: { 'old.txt': sha256Hex('NEW') },
      toolsSeen: { bash: false, mcp: [] },
    };
    mkdirSync(path.join(turnDir('cdr', 3), 'files'), { recursive: true });
    writeFileSync(path.join(turnDir('cdr', 3), 'files', 'old.txt'), 'OLD');
    writeTurnMeta('cdr', 3, legacyMeta);

    const report = await applyUndo('cdr', work, { overwriteDiverged: false });
    expect(report.applied).toBe(true);
    expect(report.root).toBe(work);
    expect(readFileSync(path.join(work, 'old.txt'), 'utf8')).toBe('OLD');
  });
});
