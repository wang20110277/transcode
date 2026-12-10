import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gitRootOf } from '../agent/context-files.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TURN_BYTES,
  deleteTurn,
  encodeRelPath,
  latestTurnNo,
  readTurnMeta,
  turnDir,
  writeTurnMeta,
  type TurnMeta,
} from './store.js';

/** #53: seal 的 post-status 失败(超时/超限)时记入 uncovered 的非路径标记。 */
export const GIT_STATUS_GAP = '(git 状态不可用)';

/** Read-only git access for the snapshot engine. Never writes to the repo. */
export interface GitOps {
  /** `git status --porcelain -z -uall` at its repo root, or null outside a repo. */
  status(root: string): Promise<{ gitRoot: string; porcelain: string } | null>;
  /** `git show HEAD:<rel>` bytes (repo-root-relative), or null when absent. */
  show(root: string, rel: string): Promise<Buffer | null>;
}

export const realGitOps: GitOps = {
  async status(root) {
    const gitRoot = await gitRootOf(root);
    if (!gitRoot) return null;
    try {
      return {
        gitRoot,
        porcelain: await new Promise<string>((resolve, reject) => {
          execFile(
            'git',
            ['status', '--porcelain', '-z', '-uall'],
            { cwd: root, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
          );
        }),
      };
    } catch {
      return null;
    }
  },
  async show(root, rel) {
    const gitRoot = await gitRootOf(root);
    if (!gitRoot) return null;
    const repoRel = path.relative(gitRoot, path.join(root, rel)).split(path.sep).join('/');
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        execFile(
          'git',
          ['show', `HEAD:${repoRel}`],
          { cwd: root, encoding: 'buffer', timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout) => (error ? reject(error) : resolve(stdout as Buffer)),
        );
      });
    } catch {
      return null;
    }
  },
};

/** One porcelain -z entry. `oldPath` is present for rename/copy records. */
interface PorcelainEntry {
  xy: string;
  path: string;
  oldPath?: string;
}

/** Parse `git status --porcelain -z -uall`: NUL-separated, no quoting;
 * rename/copy records carry the old path as the next NUL field. */
export function parsePorcelainZ(z: string): PorcelainEntry[] {
  const tokens = z.split('\0');
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '') continue;
    const xy = token.slice(0, 2);
    const entry: PorcelainEntry = { xy, path: token.slice(3) };
    if (xy.startsWith('R') || xy.startsWith('C')) {
      entry.oldPath = tokens[++i] ?? undefined;
      if (entry.oldPath === '') entry.oldPath = undefined;
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Per-turn file snapshot. The declarative write tools call ensureOriginal()
 * before their first touch of a path each turn; the git baseline (dirty area
 * pre-copy) runs lazily at the turn's FIRST mutating action — which a
 * declared write also counts as, so ensureOriginal awaits it first. Bytes
 * land under ~/.transcode/snapshots, never in the user's repo. Meta is
 * persisted after every mutation: a crash mid-turn leaves a restorable turn.
 */
export class TurnSnapshot {
  private readonly sessionId: string;
  private readonly turnNo: number;
  private readonly root: string;
  private readonly maxFileBytes: number;
  private readonly maxTurnBytes: number;
  private readonly git: GitOps;
  private readonly meta: TurnMeta = {
    files: {},
    created: [],
    uncovered: [],
    gitRestore: [],
    gitModified: [],
    touchedAfter: {},
    toolsSeen: { bash: false, mcp: [] },
  };
  /** Paths already handled this turn (copied, created, or uncovered). */
  private readonly seen = new Set<string>();
  /** Untracked paths at baseline: the diff base for bash-created files. */
  private readonly baselineUntracked = new Set<string>();
  private gitRoot: string | null = null;
  /** #68 评审:上轮 meta.files 的值集合,懒建一次,免每文件 O(M) 线扫。 */
  private prevFiles?: Set<string>;
  /** realpath of root/gitRoot, resolved ONCE — porcelain rows used to
   * realpathSync both per entry (#53); neither path changes mid-turn. */
  private rootReal: string | null = null;
  private gitRootReal: string | null = null;
  private baselineRan = false;
  private copiedBytes = 0;
  private sealed = false;

  constructor(options: {
    sessionId: string;
    turnNo: number;
    root: string;
    git?: GitOps;
    maxFileBytes?: number;
    maxTurnBytes?: number;
  }) {
    this.sessionId = options.sessionId;
    this.turnNo = options.turnNo;
    this.root = path.resolve(options.root);
    // /cd can move the workspace mid-session; every persisted meta carries
    // the root its turn actually ran in so undo restores into it.
    this.meta.root = this.root;
    this.git = options.git ?? realGitOps;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTurnBytes = options.maxTurnBytes ?? DEFAULT_MAX_TURN_BYTES;
  }

  /** True after a successful baseline inside a git repository. */
  get inGitRepo(): boolean {
    return this.gitRoot !== null;
  }

  /** Copy the pre-turn content of every dirty/untracked file. Idempotent. */
  async ensureGitBaseline(): Promise<void> {
    if (this.baselineRan) return;
    this.baselineRan = true;
    const status = await this.git.status(this.root).catch(() => null);
    if (!status) return;
    this.gitRoot = status.gitRoot;
    this.gitRootReal = safeRealpath(status.gitRoot);
    for (const entry of parsePorcelainZ(status.porcelain)) {
      const rel = this.wsRel(entry.path);
      if (rel === null) continue;
      if (entry.xy === '??') {
        this.baselineUntracked.add(rel);
        await this.copyOriginal(rel);
      } else if (entry.oldPath !== undefined) {
        await this.copyOriginal(rel); // rename target keeps its content
        const oldRel = this.wsRel(entry.oldPath);
        if (oldRel !== null) await this.markUncovered(oldRel);
      } else {
        await this.copyOriginal(rel);
      }
    }
    this.persist();
  }

  /** First touch this turn: baseline first (ordering ruling), then copy the
   * original (or record a creation). */
  async ensureOriginal(absPath: string): Promise<void> {
    if (this.sealed) return;
    await this.ensureGitBaseline();
    const abs = path.resolve(absPath);
    const rel = this.relOf(abs);
    if (this.seen.has(rel)) return;
    this.seen.add(rel);
    await this.copyRel(rel, abs);
  }

  /** Record a mutation channel that the declarative hooks cannot see. */
  noteExternal(tool: string): void {
    if (tool === 'bash') {
      this.meta.toolsSeen.bash = true;
    } else if (tool.startsWith('mcp__') && !this.meta.toolsSeen.mcp.includes(tool)) {
      this.meta.toolsSeen.mcp.push(tool);
    }
  }

  /** End of turn: post-status diff (bash-created, HEAD-restorable deletions),
   * seal-time hashes, then keep-or-delete the turn directory. */
  async seal(): Promise<void> {
    if (this.sealed) return;
    this.sealed = true;
    if (this.gitRoot !== null) {
      const post = await this.git.status(this.root).catch(() => null);
      if (post) {
        for (const entry of parsePorcelainZ(post.porcelain)) {
          const rel = this.wsRel(entry.path);
          if (rel === null || this.seen.has(rel)) continue;
          if (entry.xy === '??') {
            if (!this.baselineUntracked.has(rel)) {
              this.seen.add(rel);
              this.meta.created.push(rel);
            }
          } else if (entry.xy.includes('D')) {
            // Tracked file deleted this turn with no local copy: restorable
            // from HEAD (read-only git access).
            this.seen.add(rel);
            this.meta.gitRestore.push(rel);
          } else {
            // Clean at baseline, changed this turn (bash/MCP write, staged
            // add, …) with no local copy: pre-turn content is HEAD.
            this.seen.add(rel);
            this.meta.gitModified.push(rel);
          }
        }
      } else {
        // #53: baseline ran inside a repo, so a null post-status means the
        // status call itself failed (timeout/64MB buffer overflow) — the
        // post-diff is silently missable: bash-created files and deletions
        // of clean tracked files would vanish from the undo report. Record
        // the blind spot in uncovered instead: it is not a path, but the
        // /undo report prints the list and the user sees the gap.
        this.meta.uncovered.push(GIT_STATUS_GAP);
      }
    }
    for (const rel of [
      ...Object.values(this.meta.files),
      ...this.meta.created,
      ...this.meta.gitModified,
    ]) {
      try {
        this.meta.touchedAfter[rel] = sha256Hex(readFileSync(path.join(this.root, rel)));
      } catch {
        this.meta.touchedAfter[rel] = '';
      }
    }
    // #68: 盲区标记单独保轮——否则干净基线 + seal 状态不可用会删掉轮目录,
    // /undo 无从报出"(git 状态不可用)"(评审 Minor2 与去重同轮裁定)。
    const restorable =
      Object.keys(this.meta.files).length > 0 ||
      this.meta.created.length > 0 ||
      this.meta.gitRestore.length > 0 ||
      this.meta.gitModified.length > 0 ||
      this.meta.uncovered.includes(GIT_STATUS_GAP);
    if (!restorable) {
      deleteTurn(this.sessionId, this.turnNo);
      return;
    }
    this.persist();
  }

  /** Copy the file's current (pre-turn) content into the snapshot. A
   * baseline entry that no longer exists on disk was deleted BEFORE this
   * turn (D): nothing to copy, report as uncovered — never as created. */
  private async copyOriginal(rel: string): Promise<void> {
    if (this.seen.has(rel)) return;
    this.seen.add(rel);
    try {
      statSync(path.join(this.root, rel));
    } catch {
      this.meta.uncovered.push(rel);
      this.persist();
      return;
    }
    await this.copyRel(rel, path.join(this.root, rel));
  }

  private async copyRel(rel: string, abs: string): Promise<void> {
    let exists = true;
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      exists = false;
    }
    if (exists && (size > this.maxFileBytes || this.copiedBytes + size > this.maxTurnBytes)) {
      this.meta.uncovered.push(rel);
      this.persist();
      return;
    }
    if (exists) {
      // #68: hash once, try the hardlink path first, else copy (mode-preserving).
      let currentHash = '';
      try {
        currentHash = sha256Hex(readFileSync(abs));
      } catch {
        currentHash = '';
      }
      if (currentHash && this.linkFromPreviousTurn(rel, abs, currentHash, size)) return;
      const dest = path.join(turnDir(this.sessionId, this.turnNo), 'files', encodeRelPath(rel));
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(abs, dest); // preserves mode, binary-safe
      this.copiedBytes += size;
      this.meta.files[encodeRelPath(rel)] = rel;
      // #68 评审:记录目标侧哈希——基线窗口内外部改写会让快照持有中间态
      // 字节,按源侧哈希记账会把错字节传播给后续轮的去重;按实际落盘字节
      // 记,不匹配的下一轮自然回退真拷贝。
      try {
        this.recordBaselineHash(rel, sha256Hex(readFileSync(dest)));
      } catch {
        /* hash 失败只是失去去重资格 */
      }
      this.persist();
      return;
    }
    this.meta.created.push(rel);
    this.persist();
  }

  /**
   * #68 cross-turn content-addressed dedup: when this turn's baseline
   * bytes for `rel` hash-match the PREVIOUS turn's BASELINE hash
   * (touchedBefore — the bytes its snapshot copy actually holds), hardlink
   * its copy instead of re-copying. NOT touchedAfter: that is the seal-time
   * hash (post-edit bytes), equal to the snapshot file only when the
   * previous turn never touched the file — conflating them restores WRONG
   * bytes across a turn that edited the file (caught by the undo-chain
   * test). Hardlinks share the inode: consuming the previous turn's
   * directory only removes one NAME — this turn's link keeps the data
   * alive, no reference-lifecycle surface. Budget still counts the size
   * (conservative). Any mismatch/absence falls back to a real copy.
   */
  private linkFromPreviousTurn(rel: string, abs: string, currentHash: string, size: number): boolean {
    const prevNo = this.turnNo - 1;
    if (prevNo < 1) return false;
    let prevMeta: TurnMeta | null = null;
    try {
      prevMeta = readTurnMeta(this.sessionId, prevNo);
    } catch {
      return false;
    }
    if (!prevMeta?.touchedBefore) return false; // older meta: no baseline hashes
    this.prevFiles ??= new Set(Object.values(prevMeta.files));
    if (!this.prevFiles.has(rel)) return false;
    if (prevMeta.touchedBefore[rel] !== currentHash) return false;
    const encoded = encodeRelPath(rel);
    // #68 评审:内容同但 chmod 过的文件不能链——旧链带旧权限位,/undo 会把
    // 权限位漂移静默回滚(copyFileSync 每轮拍当前权限位)。
    const prevFile = path.join(turnDir(this.sessionId, prevNo), 'files', encoded);
    try {
      if (statSync(prevFile).mode !== statSync(abs).mode) return false;
    } catch {
      return false;
    }
    const dest = path.join(turnDir(this.sessionId, this.turnNo), 'files', encoded);
    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      linkSync(prevFile, dest);
    } catch {
      return false; // prev gone / cross-device / FS without links → copy
    }
    this.copiedBytes += size;
    this.meta.files[encoded] = rel;
    this.recordBaselineHash(rel, currentHash);
    this.persist();
    return true;
  }

  private recordBaselineHash(rel: string, hash: string): void {
    (this.meta.touchedBefore ??= {})[rel] = hash;
  }

  private async markUncovered(rel: string): Promise<void> {
    if (this.seen.has(rel)) return;
    this.seen.add(rel);
    this.meta.uncovered.push(rel);
  }

  /** Repo-root-relative porcelain path -> workspace-relative, null outside.
   * Both sides are canonicalized: git reports physical paths
   * (/private/var/… on macOS) while the workspace root may be symlinked.
   * Cached realpaths (#53): per-entry realpathSync of two fixed paths was
   * pure overhead on large dirty areas. */
  private wsRel(repoRel: string): string | null {
    this.rootReal ??= safeRealpath(this.root);
    const abs = path.resolve(this.gitRootReal ?? this.gitRoot!, repoRel);
    const rel = path.relative(this.rootReal, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  }

  private persist(): void {
    writeTurnMeta(this.sessionId, this.turnNo, this.meta);
  }

  private relOf(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** realpath that never throws (a vanished dir canonicalizes to itself). */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** What one /undo did (or, when not applied, would do). */
export interface UndoReport {
  /** The turn consumed (or examined); null when the stack is empty. */
  turnNo: number | null;
  /** The workspace root the restore ran against (the turn's own root when known). */
  root: string;
  restored: string[];
  deleted: string[];
  gitRestored: string[];
  uncovered: string[];
  /** Paths whose current content no longer matches the turn-end record. */
  diverged: string[];
  /** Mutation channels seen in the consumed turn (blind-spot report). */
  toolsSeen: { bash: boolean; mcp: string[] };
}

/**
 * Multi-level undo: consume the latest turn with a snapshot, restoring its
 * originals, deleting its creations, and writing back HEAD content for its
 * gitRestore list. Divergent paths (changed after the turn ended) block the
 * undo unless overwriteDiverged — restoring would destroy those changes,
 * and that decision stays with the user.
 */
export async function applyUndo(
  sessionId: string,
  root: string,
  opts: { git?: GitOps; overwriteDiverged: boolean },
): Promise<UndoReport & { applied: boolean }> {
  const git = opts.git ?? realGitOps;

  let turnNo = latestTurnNo(sessionId);
  let meta = turnNo > 0 ? readTurnMeta(sessionId, turnNo) : null;
  while (turnNo > 0 && meta === null) {
    turnNo -= 1;
    meta = readTurnMeta(sessionId, turnNo);
  }
  if (meta === null || turnNo <= 0) {
    return {
      turnNo: null,
      root: path.resolve(root),
      restored: [],
      deleted: [],
      gitRestored: [],
      uncovered: [],
      diverged: [],
      toolsSeen: { bash: false, mcp: [] },
      applied: false,
    };
  }

  // The turn's own root wins: after a mid-session /cd the caller's cwd is a
  // different directory than the one the snapshotted turn edited.
  const rootAbs = path.resolve(meta.root ?? root);

  const report: UndoReport = {
    turnNo,
    root: rootAbs,
    restored: [],
    deleted: [],
    gitRestored: [],
    uncovered: [...meta.uncovered],
    diverged: [],
    toolsSeen: meta.toolsSeen,
  };

  for (const rel of [...Object.values(meta.files), ...meta.created, ...meta.gitModified]) {
    const recorded = meta.touchedAfter[rel] ?? '';
    let current: string | null = null;
    try {
      current = sha256Hex(readFileSync(path.join(rootAbs, rel)));
    } catch {
      current = null;
    }
    // '' sentinel: missing at seal; matching only if still missing now.
    const matches = current === null ? recorded === '' : recorded === current;
    if (!matches) report.diverged.push(rel);
  }
  for (const rel of meta.gitRestore) {
    if (existsSync(path.join(rootAbs, rel))) report.diverged.push(rel);
  }

  if (report.diverged.length > 0 && !opts.overwriteDiverged) {
    return { ...report, applied: false };
  }

  for (const [encoded, rel] of Object.entries(meta.files)) {
    const dest = path.join(rootAbs, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(turnDir(sessionId, turnNo), 'files', encoded), dest);
    report.restored.push(rel);
  }
  for (const rel of meta.created) {
    rmSync(path.join(rootAbs, rel), { force: true });
    report.deleted.push(rel);
  }
  for (const rel of [...meta.gitRestore, ...meta.gitModified]) {
    const content = await git.show(rootAbs, rel);
    if (content === null) {
      report.uncovered.push(rel);
      continue;
    }
    const dest = path.join(rootAbs, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    report.gitRestored.push(rel);
  }

  deleteTurn(sessionId, turnNo);
  return { ...report, applied: true };
}
