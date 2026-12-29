import path from 'node:path';

/** One step of the model-maintained task list (todo_write tool). */
export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** A background shell task started via bash run_in_background. */
export interface BackgroundTask {
  id: string;
  pid: number;
  logPath: string;
  command: string;
  startedAt: number;
}

/**
 * State that persists across tool calls within one conversation/session:
 * the shell's current working directory (so `cd` survives between bash
 * calls), the lazily-created login-shell environment snapshot, and the set
 * of files the model has read this session (read-before-edit/write guard).
 */
export interface ToolSession {
  /** Live working directory; updated by the bash tool after every command. */
  cwd: string;
  /** Workspace root the session started in; cwd-recovery fallback. */
  rootCwd: string;
  /** Lazily-created shell environment snapshot file path (bash/zsh script). */
  shellSnapshot?: Promise<string | undefined>;
  /** Absolute paths of files the model has read (or written) this session. */
  readFileState: Set<string>;
  /** Directories whose context note read_file already injected this session. */
  injectedSubdirs: Set<string>;
  /** Directories probed note-less this session (negative cache, #12). */
  checkedSubdirs: Set<string>;
  /** Skills whose body the skill tool already loaded this session. */
  loadedSkills: Set<string>;
  /** Current task list, owned by the todo_write tool. */
  todos: TodoItem[];
  /** Background shell tasks (bash run_in_background), keyed by id. */
  bgTasks: Map<string, BackgroundTask>;
  /** Observed bg-task exits, keyed by id: the dedup record (one fire per
   * task) and the exit-code source for stats/notifications. */
  bgExits: Map<string, { code: number | null; ts: number }>;
  /** Registered idle monitors (bg-N → poll cadence). The backstop timer
   * inside each entry is owned and cleared by the monitor tool's tick. */
  bgMonitors: Map<string, { intervalMs: number; timer?: NodeJS.Timeout }>;
  /** Display-only notices deferred until the REPL is idle. Kept separate from
   * registrations: the poll timer may already have cleaned up after exit. */
  pendingMonitorNotices: Map<string, string>;
  /** Host-installed: fired by recordBgExit on the FIRST observed exit of
   * each task (REPL notice/bell, ACP notice — see createReplBgExitHandler
   * and the AcpSession constructor). */
  onBgExit?: (id: string, code: number | null) => void;
  /** The session's current model spec (registry id / provider:model / gw:model); the default model for file-defined dispatch roles without their own `model`. */
  modelSpec?: string;
}

export function createToolSession(rootCwd: string): ToolSession {
  const absolute = path.resolve(rootCwd);
  return {
    cwd: absolute,
    rootCwd: absolute,
    readFileState: new Set<string>(),
    injectedSubdirs: new Set<string>(),
    checkedSubdirs: new Set<string>(),
    loadedSkills: new Set<string>(),
    todos: [],
    bgTasks: new Map(),
    bgExits: new Map(),
    bgMonitors: new Map(),
    pendingMonitorNotices: new Map(),
  };
}

/** Records a bg-task exit exactly once per task. A duplicate detection
 * (close hook + poll backstop both firing) returns false and neither
 * records nor re-fires; a fresh record writes bgExits and fires the
 * host's onBgExit. */
export function recordBgExit(session: ToolSession, id: string, code: number | null): boolean {
  if (session.bgExits.has(id)) return false;
  session.bgExits.set(id, { code, ts: Date.now() });
  session.onBgExit?.(id, code);
  return true;
}

/** A cancellation or in-turn result also supersedes a deferred exit notice. */
export function consumeMonitor(session: ToolSession, id: string): void {
  const entry = session.bgMonitors.get(id);
  if (entry?.timer) clearInterval(entry.timer);
  session.bgMonitors.delete(id);
  session.pendingMonitorNotices.delete(id);
}

export function markFileRead(session: ToolSession, absolutePath: string): void {
  session.readFileState.add(path.resolve(absolutePath));
}

export function hasFileBeenRead(session: ToolSession, absolutePath: string): boolean {
  return session.readFileState.has(path.resolve(absolutePath));
}
