import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { gitRootOf } from '../agent/context-files.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TURN_BYTES,
  deleteTurn,
  encodeRelPath,
  turnDir,
  writeTurnMeta,
  type TurnMeta,
} from './store.js';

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
    touchedAfter: {},
    toolsSeen: { bash: false, mcp: [] },
  };
  /** Paths already handled this turn (copied, created, or uncovered). */
  private readonly seen = new Set<string>();
  /** Untracked paths at baseline: the diff base for bash-created files. */
  private readonly baselineUntracked = new Set<string>();
  private gitRoot: string | null = null;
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
          }
        }
      }
    }
    for (const rel of [...Object.values(this.meta.files), ...this.meta.created]) {
      try {
        this.meta.touchedAfter[rel] = sha256Hex(readFileSync(path.join(this.root, rel)));
      } catch {
        this.meta.touchedAfter[rel] = '';
      }
    }
    const restorable =
      Object.keys(this.meta.files).length > 0 ||
      this.meta.created.length > 0 ||
      this.meta.gitRestore.length > 0;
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
    if (!exists) {
      this.meta.created.push(rel);
      this.persist();
      return;
    }
    const dest = path.join(turnDir(this.sessionId, this.turnNo), 'files', encodeRelPath(rel));
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(abs, dest); // preserves mode, binary-safe
    this.copiedBytes += size;
    this.meta.files[encodeRelPath(rel)] = rel;
    this.persist();
  }

  private async markUncovered(rel: string): Promise<void> {
    if (this.seen.has(rel)) return;
    this.seen.add(rel);
    this.meta.uncovered.push(rel);
  }

  /** Repo-root-relative porcelain path -> workspace-relative, null outside.
   * Both sides are canonicalized: git reports physical paths
   * (/private/var/… on macOS) while the workspace root may be symlinked. */
  private wsRel(repoRel: string): string | null {
    const abs = path.resolve(realpathSync(this.gitRoot!), repoRel);
    const rel = path.relative(realpathSync(this.root), abs);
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
