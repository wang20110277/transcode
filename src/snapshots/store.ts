import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** One turn's snapshot metadata, persisted as meta.json under the turn directory. */
export interface TurnMeta {
  /** encodedName -> workspace-relative path (forward slashes). */
  files: Record<string, string>;
  /** Workspace-relative paths first created this turn (deleted on undo). */
  created: string[];
  /** Honestly-reported not-restorable entries: baseline D/R paths, oversize,
   *  and the non-path marker "(git 状态不可用)" when seal's post-status
   *  failed after a successful baseline (#53). */
  uncovered: string[];
  /** Clean tracked paths deleted this turn; undo restores them from HEAD. */
  gitRestore: string[];
  /** Clean tracked paths MODIFIED this turn (bash/MCP); pre-turn content is HEAD. */
  gitModified: string[];
  /** sha256 hex of the BASELINE bytes at copy time (#68 dedup key; absent in older metas). */
  touchedBefore?: Record<string, string>;
  /** sha256 hex recorded at seal; '' means the path was missing at seal. */
  touchedAfter: Record<string, string>;
  /** Mutation channels seen this turn, for the /undo blind-spot report. */
  toolsSeen: { bash: boolean; mcp: string[] };
  /**
   * Absolute workspace root the turn ran in. /cd can move the REPL to
   * another directory mid-session; undo must restore into the directory
   * the turn actually edited, not wherever the caller sits now. Absent in
   * metas written before the field existed — callers fall back to their
   * own root then.
   */
  root?: string;
}

export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_TURN_BYTES = 100 * 1024 * 1024;

/** Snapshots live outside the user's repo, overridable like sessions/stats dirs. */
export function snapshotsRoot(): string {
  return process.env.TRANSCODE_SNAPSHOTS_DIR ?? path.join(homedir(), '.transcode', 'snapshots');
}

/** Workspace-relative path -> single filename: separators and specials percent-encoded. */
export function encodeRelPath(rel: string): string {
  return encodeURIComponent(rel.split(path.sep).join('/'));
}

export function decodeRelPath(encoded: string): string {
  return decodeURIComponent(encoded);
}

export function turnDir(sessionId: string, turnNo: number): string {
  return path.join(snapshotsRoot(), sessionId, String(turnNo));
}

const META_FILE = 'meta.json';

const EMPTY_META: TurnMeta = {
  files: {},
  created: [],
  uncovered: [],
  gitRestore: [],
  gitModified: [],
  touchedAfter: {},
  toolsSeen: { bash: false, mcp: [] },
};

export function readTurnMeta(sessionId: string, turnNo: number): TurnMeta | null {
  const file = path.join(turnDir(sessionId, turnNo), META_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TurnMeta>;
    return {
      ...EMPTY_META,
      ...parsed,
      files: parsed.files ?? {},
      touchedAfter: parsed.touchedAfter ?? {},
      toolsSeen: { ...EMPTY_META.toolsSeen, ...parsed.toolsSeen },
    };
  } catch {
    return null;
  }
}

/** Atomic (tmp + rename) so a crash mid-write never leaves a half meta.json. */
export function writeTurnMeta(sessionId: string, turnNo: number, meta: TurnMeta): void {
  const dir = turnDir(sessionId, turnNo);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, META_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta));
  renameSync(tmp, file);
}

export function deleteTurn(sessionId: string, turnNo: number): void {
  rmSync(turnDir(sessionId, turnNo), { recursive: true, force: true });
}

/** Highest numeric turn directory for the session; 0 when none exist. */
export function latestTurnNo(sessionId: string): number {
  const dir = path.join(snapshotsRoot(), sessionId);
  if (!existsSync(dir)) return 0;
  let max = 0;
  for (const name of readdirSync(dir)) {
    if (/^\d+$/.test(name)) max = Math.max(max, Number(name));
  }
  return max;
}

export function sessionIds(): string[] {
  const root = snapshotsRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * Retention (spec ruling): delete turn directories older than maxAgeDays
 * (mtime ≈ turn time) and keep only the highest-numbered keepPerSession
 * turns per session. Sessions left empty are removed. Never throws.
 */
export async function gcSnapshots(opts?: { maxAgeDays?: number; keepPerSession?: number }): Promise<void> {
  const maxAgeDays = opts?.maxAgeDays ?? 30;
  const keepPerSession = opts?.keepPerSession ?? 50;
  const root = snapshotsRoot();
  if (!existsSync(root)) return;
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  for (const sessionId of sessionIds()) {
    const dir = path.join(root, sessionId);
    const turns = readdirSync(dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
    const keep = new Set(turns.slice(-keepPerSession));
    for (const turnNo of turns) {
      if (!keep.has(turnNo)) rmSync(path.join(dir, String(turnNo)), { recursive: true, force: true });
    }
    for (const turnNo of keep) {
      const turnPath = path.join(dir, String(turnNo));
      try {
        if (statSync(turnPath).mtimeMs < cutoff) rmSync(turnPath, { recursive: true, force: true });
      } catch {
        // vanished mid-GC — nothing to do
      }
    }
    try {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    } catch {
      // session dir vanished — nothing to do
    }
  }
}
