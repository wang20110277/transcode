/**
 * Remote session manager (V1.5: multi-server Remote SSH).
 *
 * A process-wide singleton holding ANY number of concurrent SSH sessions.
 * Exactly one is the PRIMARY target: when the core tools (bash / read_file /
 * write_file / edit_file / glob / grep) are called without an explicit
 * `target`, they execute there. A tool call may address any connected session
 * by id via `target` — that is how cross-server workflows work ("把本地的
 * 构建产物部署到 aliyun,再对比 staging 的配置").
 *
 * Permission policy per server (enforced at the tool layer):
 * - read-only:     mutating remote tools are refused outright
 * - confirm-write: mutating remote tools go through the normal permission gate
 *                  (the existing ask/auto modes apply on top)
 * - auto:          mutating remote tools skip the extra remote gate (the
 *                  session's own permission mode still applies)
 */
import { SshConnection } from './ssh.js';
import { findRemote, normalizeRemote, type RemotePermission, type RemoteServerConfig } from './config.js';

export interface RemoteStatus {
  active: boolean;
  /** Ids of every connected session, primary first. */
  ids?: string[];
  /** The primary session's id (undefined when none). */
  id?: string;
  label?: string;
  environment?: string;
  permission?: RemotePermission;
  cwd?: string;
  connected?: boolean;
}

class RemoteManager {
  /** Connected sessions by server id. */
  private sessions = new Map<string, { connection: SshConnection; config: RemoteServerConfig }>();
  /** The primary target: tool calls without `target` land here. */
  private primaryId: string | null = null;
  /** Monotonic version bumped on every session change (connect/disconnect/
   * switch/cd): the REPL subscribes via useSyncExternalStore and re-renders
   * the remote indicator from it. */
  private version = 0;
  private listeners = new Set<() => void>();

  private bump(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** React useSyncExternalStore seam: subscribe to session changes. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** React useSyncExternalStore seam: the snapshot is the version number —
   * cheap, stable while nothing changes, and forces re-render on any change. */
  getVersion = (): number => this.version;

  get active(): boolean {
    return this.sessions.size > 0;
  }

  /** The primary connection, or null when no session is active. */
  get current(): SshConnection | null {
    return this.primaryId ? this.sessions.get(this.primaryId)?.connection ?? null : null;
  }

  get currentConfig(): RemoteServerConfig | null {
    return this.primaryId ? this.sessions.get(this.primaryId)?.config ?? null : null;
  }

  /** All connected session ids, primary first. */
  get sessionIds(): string[] {
    const ids = [...this.sessions.keys()];
    if (this.primaryId) {
      return [this.primaryId, ...ids.filter((id) => id !== this.primaryId)];
    }
    return ids;
  }

  /** Resolves a session by id; null when not connected. */
  session(id: string): SshConnection | null {
    return this.sessions.get(id)?.connection ?? null;
  }

  configOf(id: string): RemoteServerConfig | null {
    return this.sessions.get(id)?.config ?? null;
  }

  /**
   * Resolves the connection a tool call should execute on: the named target
   * when given (must be connected), otherwise the primary session.
   */
  resolveTarget(target?: string | null): { connection: SshConnection; config: RemoteServerConfig } | null {
    if (target) {
      const entry = this.sessions.get(target);
      if (!entry) {
        const known = this.sessionIds.join(', ') || '(none)';
        throw new Error(`未连接的远程目标 "${target}"。已连接: ${known}。先 /remote connect ${target}。`);
      }
      return entry;
    }
    const primary = this.current;
    const config = this.currentConfig;
    return primary && config ? { connection: primary, config } : null;
  }

  /** Connects to a stored server config by id (adds a session; becomes primary). */
  async connectById(id: string, overrides?: Partial<RemoteServerConfig>,
    promptPassword?: (label: string) => Promise<string | null>): Promise<SshConnection> {
    const stored = findRemote(id);
    if (!stored) {
      throw new Error(`未找到远程服务器配置: ${id} — 先用 /remote add 添加。`);
    }
    const config = { ...stored, ...overrides };
    if (config.auth.type === 'password' && promptPassword) {
      const password = await promptPassword(`${config.username}@${config.host}:${config.port}`);
      if (!password) throw new Error('已取消 SSH 连接');
      return this.connect(config, password);
    }
    return this.connect(config);
  }

  /** Connects with a full (normalized) config; adds a session and makes it primary. */
  async connect(raw: Partial<RemoteServerConfig> & { id: string; host: string; username: string }, password?: string): Promise<SshConnection> {
    const config = normalizeRemote(raw);
    const connection = new SshConnection(config, password);
    await connection.ensureConnected();
    // Keep an existing session alive if the replacement fails authentication.
    const existing = this.sessions.get(config.id);
    if (existing) {
      existing.connection.disconnect();
      this.sessions.delete(config.id);
    }
    // Resolve the default cwd eagerly so the status bar and tools have it.
    if (!connection.workingDirectory) {
      try {
        connection.setWorkingDirectory(await connection.homeDir());
      } catch {
        // Fall back to a relative-path session; tools will resolve against ".".
        connection.setWorkingDirectory('.');
      }
    }
    this.sessions.set(config.id, { connection, config });
    this.primaryId = config.id;
    this.bump();
    return connection;
  }

  /** Only update the live primary, never the saved default or another session. */
  async changeDirectory(raw: string, signal?: AbortSignal): Promise<string> {
    const connection = this.current;
    if (!connection) throw new Error('没有活跃的远程会话。');
    const version = this.version;
    const from = connection.workingDirectory;
    // The probe is read-only. Esc can stop waiting without closing the SSH
    // connection; a late result cannot change the directory on its own.
    const cancelled = new Error('已取消切换目录。');
    if (signal?.aborted) throw cancelled;
    const check = connection.checkDirectory(raw);
    const dir = signal ? await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(cancelled);
      signal.addEventListener('abort', cancel, { once: true });
      check.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    }) : await check;
    if (signal?.aborted) throw cancelled;
    if (version !== this.version || connection !== this.current || from !== connection.workingDirectory) {
      throw new Error('远程会话或工作目录已变化，请重新执行 /cd。');
    }
    if (dir !== from) {
      connection.setWorkingDirectory(dir);
      this.bump();
    }
    return dir;
  }

  /** Makes an already-connected session the primary target. */
  switchTo(id: string): void {
    if (!this.sessions.has(id)) {
      throw new Error(`未连接的远程目标 "${id}"。已连接: ${this.sessionIds.join(', ') || '(none)'}`);
    }
    if (this.primaryId === id) return;
    this.primaryId = id;
    this.bump();
  }

  /** Disconnects one session (or the primary when id is omitted). */
  disconnect(id?: string): void {
    const targetId = id ?? this.primaryId ?? undefined;
    if (!targetId) return;
    const entry = this.sessions.get(targetId);
    if (!entry) return;
    entry.connection.disconnect();
    this.sessions.delete(targetId);
    if (this.primaryId === targetId) {
      // Promote the next remaining session (insertion order) to primary.
      this.primaryId = this.sessions.keys().next().value ?? null;
    }
    this.bump();
  }

  /** Disconnects everything. */
  disconnectAll(): void {
    if (this.sessions.size === 0) return;
    for (const entry of this.sessions.values()) entry.connection.disconnect();
    this.sessions.clear();
    this.primaryId = null;
    this.bump();
  }

  status(): RemoteStatus {
    if (this.sessions.size === 0) return { active: false };
    const primary = this.current;
    const config = this.currentConfig;
    return {
      active: true,
      ids: this.sessionIds,
      id: this.primaryId ?? undefined,
      label: primary?.label,
      environment: config?.environment,
      permission: primary?.permission,
      cwd: primary?.workingDirectory,
      connected: true,
    };
  }
}

const manager = new RemoteManager();

/** The process-wide remote manager. */
export function getRemoteManager(): RemoteManager {
  return manager;
}

/** Test helper: force-clears every session. */
export function resetRemoteManager(): void {
  manager.disconnectAll();
}
