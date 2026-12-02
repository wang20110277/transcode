import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TURN_BYTES,
  deleteTurn,
  encodeRelPath,
  turnDir,
  writeTurnMeta,
  type TurnMeta,
} from './store.js';

/**
 * Per-turn file snapshot. The declarative write tools call ensureOriginal()
 * before their first touch of a path each turn; the snapshot copies the
 * original bytes into ~/.transcode/snapshots (never the user's repo) so
 * /undo can restore them. Meta is persisted after every mutation, not only
 * at seal: a crash mid-turn leaves a restorable turn on disk.
 */
export class TurnSnapshot {
  private readonly sessionId: string;
  private readonly turnNo: number;
  private readonly root: string;
  private readonly maxFileBytes: number;
  private readonly maxTurnBytes: number;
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
  private copiedBytes = 0;
  private sealed = false;

  constructor(options: {
    sessionId: string;
    turnNo: number;
    root: string;
    maxFileBytes?: number;
    maxTurnBytes?: number;
  }) {
    this.sessionId = options.sessionId;
    this.turnNo = options.turnNo;
    this.root = path.resolve(options.root);
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTurnBytes = options.maxTurnBytes ?? DEFAULT_MAX_TURN_BYTES;
  }

  /** First touch this turn: copy the original (or record a creation). */
  async ensureOriginal(absPath: string): Promise<void> {
    if (this.sealed) return;
    const abs = path.resolve(absPath);
    const rel = this.relOf(abs);
    if (this.seen.has(rel)) return;
    this.seen.add(rel);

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

  /** Record a mutation channel that the declarative hooks cannot see. */
  noteExternal(tool: string): void {
    if (tool === 'bash') {
      this.meta.toolsSeen.bash = true;
    } else if (tool.startsWith('mcp__') && !this.meta.toolsSeen.mcp.includes(tool)) {
      this.meta.toolsSeen.mcp.push(tool);
    }
  }

  /** End of turn. Task 3 extends this with the git post-pass; the base
   * contract: a turn with nothing restorable is deleted (empty-turn skip). */
  async seal(): Promise<void> {
    if (this.sealed) return;
    this.sealed = true;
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

  private persist(): void {
    writeTurnMeta(this.sessionId, this.turnNo, this.meta);
  }

  private relOf(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }
}
