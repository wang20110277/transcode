import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** One turn's snapshot metadata, persisted as meta.json under the turn directory. */
export interface TurnMeta {
  /** encodedName -> workspace-relative path (forward slashes). */
  files: Record<string, string>;
  /** Workspace-relative paths first created this turn (deleted on undo). */
  created: string[];
  /** Paths honestly reported as not restorable (baseline D/R entries, oversize). */
  uncovered: string[];
  /** Clean tracked paths deleted this turn; undo restores them from HEAD. */
  gitRestore: string[];
  /** sha256 hex recorded at seal; '' means the path was missing at seal. */
  touchedAfter: Record<string, string>;
  /** Mutation channels seen this turn, for the /undo blind-spot report. */
  toolsSeen: { bash: boolean; mcp: string[] };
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
