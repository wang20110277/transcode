/**
 * SSH connection layer (V1: Remote SSH).
 *
 * One persistent SSH connection per remote server, built on ssh2. Provides:
 * - exec: run a command, capture stdout/stderr/exit code (with timeout)
 * - sftp: read/write/stat/readdir/unlink/mkdir for the file tools
 * - shell quoting helper for safe command composition
 *
 * The connection is lazy-reconnected: a dropped socket transparently
 * re-establishes on the next operation (best effort, one retry).
 */
import { readFile } from 'node:fs';
import { posix } from 'node:path';
import type { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import type { RemoteServerConfig } from './config.js';

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  /** True when the command was killed by the local timeout. */
  timedOut: boolean;
}

const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const CONNECT_TIMEOUT_MS = 15_000;

/** Single-quote a value for safe inclusion in a remote shell command line. */
export function sshQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class SshConnection {
  private client: Client | null = null;
  private sftp: SFTPWrapper | null = null;
  private connecting: Promise<void> | null = null;
  private cwd: string | undefined;
  /** Cached remote $HOME (resolved lazily once per connection). */
  private home: string | undefined;

  #password?: string;

  constructor(private readonly config: RemoteServerConfig, password?: string) {
    this.#password = password;
    this.cwd = config.cwd;
  }

  /** The server config id this connection belongs to. */
  get id(): string {
    return this.config.id;
  }

  get label(): string {
    return `${this.config.username}@${this.config.host}:${this.config.port}`;
  }

  get environment(): string | undefined {
    return this.config.environment;
  }

  get permission(): NonNullable<RemoteServerConfig['permission']> {
    return this.config.permission ?? 'confirm-write';
  }

  get workingDirectory(): string | undefined {
    return this.cwd;
  }

  setWorkingDirectory(dir: string): void {
    this.cwd = dir;
  }

  /** Resolves the remote home directory (cached after first call). */
  async homeDir(): Promise<string> {
    if (this.home) return this.home;
    const result = await this.exec('printf %s "$HOME"', { timeoutMs: 10_000, cwd: null });
    const home = result.stdout.trim();
    if (!home) throw new Error(`无法获取远程 HOME 目录 (${this.label})`);
    this.home = home;
    return home;
  }

  /** Resolve paths on the server, never against the local process cwd or HOME. */
  async resolvePath(raw: string): Promise<string> {
    if (posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return raw;
    if (raw === '~' || raw.startsWith('~/')) {
      return posix.join(await this.homeDir(), raw.slice(1));
    }
    return posix.join(this.cwd ?? '.', raw || '.');
  }

  /** Check traversal (not just stat) and return the physical path without changing the session. */
  async checkDirectory(raw: string): Promise<string> {
    const dir = await this.resolvePath(raw);
    if (/[\x00-\x1f\x7f]/.test(dir)) throw new Error('目录名不能包含控制字符');
    // exec quotes the cwd separately. Keep the command constant so it cannot
    // trigger the shell tool's cd tracking or execute user-supplied text.
    const result = await this.exec('pwd -P', {
      cwd: posix.isAbsolute(dir) ? dir : `./${dir}`,
      timeoutMs: 10_000,
    });
    if (result.timedOut) throw new Error(`检查远程目录超时: ${dir}`);
    const canonical = result.stdout.replace(/\r?\n$/, '');
    if (result.code !== 0 || !posix.isAbsolute(canonical) || /[\x00-\x1f\x7f]/.test(canonical)) {
      throw new Error(`目录不存在、不是目录或无权进入: ${dir}`);
    }
    return canonical;
  }

  /** Ensures the connection is up; concurrent callers share one handshake. */
  async ensureConnected(): Promise<void> {
    if (this.client && this.isConnected()) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private isConnected(): boolean {
    // ssh2 Client exposes _sock; read it defensively (public API has no state getter).
    const sock = (this.client as unknown as { _sock?: { destroyed?: boolean; readyState?: string } })
      ?._sock;
    return !!sock && !sock.destroyed && sock.readyState === 'open';
  }

  private async connect(): Promise<void> {
    const { Client } = await import('ssh2');
    const connConfig: ConnectConfig = {
      host: this.config.host,
      port: this.config.port,
      username: this.config.username,
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      ...(this.config.sshOptions ?? {}),
    };

    switch (this.config.auth.type) {
      case 'password': {
        const password = this.#password ?? process.env.TRANSCODE_SSH_PASSWORD;
        if (!password) {
          throw new Error(
            '密码认证需要 TRANSCODE_SSH_PASSWORD 环境变量(会话内临时提供,不落盘)。' +
              '推荐改用 SSH Key 认证。',
          );
        }
        connConfig.password = password;
        // Some servers require keyboard-interactive even for plain passwords.
        connConfig.tryKeyboard = true;
        break;
      }
      case 'key': {
        const keyPath = this.config.auth.keyPath;
        if (!keyPath) throw new Error('key 认证需要 auth.keyPath');
        const key = await new Promise<string>((resolve, reject) => {
          readFile(keyPath, 'utf8', (error, data) => {
            if (error) reject(new Error(`无法读取私钥 ${keyPath}: ${error.message}`));
            else resolve(data);
          });
        });
        connConfig.privateKey = key;
        const passphraseEnv = this.config.auth.keyPassphraseEnv;
        if (passphraseEnv && process.env[passphraseEnv]) {
          connConfig.passphrase = process.env[passphraseEnv];
        }
        break;
      }
      case 'agent': {
        const agentSock =
          process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
        if (!agentSock) {
          throw new Error(
            'SSH Agent 不可用(SSH_AUTH_SOCK 未设置)。' +
              '可运行 ssh-add 加载密钥,或把 auth.type 改为 "key" 并指定 keyPath。',
          );
        }
        connConfig.agent = agentSock;
        break;
      }
      case 'ssh-config': {
        // V1: ssh-config auth means "let the local ssh binary handle it" is
        // not supported yet; treat as agent with a clear error.
        throw new Error('auth.type "ssh-config" 将在后续版本支持;当前请使用 key 或 agent。');
      }
    }

    const client = new Client();
    this.client = client;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.end();
        reject(new Error(`SSH 连接超时(${CONNECT_TIMEOUT_MS / 1000}s): ${this.label}`));
      }, CONNECT_TIMEOUT_MS + 1_000);

      client
        .on('ready', () => {
          clearTimeout(timer);
          resolve();
        })
        .on('error', (error) => {
          clearTimeout(timer);
          reject(new Error(`SSH 连接失败: ${this.label} — ${error.message}`));
        })
        .connect(connConfig);

      // keyboard-interactive: ssh2's TS event map omits it, but the runtime
      // emitter delivers it (needed for password auth on hardened servers).
      client.on(
        'keyboard-interactive' as never,
        (...handlerArgs: unknown[]) => {
          const finish = handlerArgs[handlerArgs.length - 1] as (responses: string[]) => void;
          const prompts = handlerArgs[handlerArgs.length - 2] as Array<{ prompt: string; echo: boolean }>;
          finish(prompts.map(() => connConfig.password ?? ''));
        },
      );
    });

    // Reset the cached sftp: it belongs to the old socket.
    this.sftp = null;
  }

  /** Runs a command on the remote server. Defaults to the session's tracked
   * working directory (cd persists across calls, mirroring the local bash
   * tool); an explicit options.cwd overrides it for this one call. */
  async exec(
    command: string,
    options?: { timeoutMs?: number; cwd?: string | null },
  ): Promise<ExecResult> {
    await this.ensureConnected();
    const client = this.client!;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    // Explicit null = run in the login default dir; undefined = tracked cwd.
    const baseCwd =
      options?.cwd === null ? undefined : (options?.cwd ?? (this.cwd && this.cwd !== '.' ? this.cwd : undefined));
    const fullCommand = baseCwd
      ? `cd ${sshQuote(baseCwd)} && { ${command}\n}`
      : command;

    const result = await new Promise<ExecResult>((resolve, reject) => {
      client.exec(fullCommand, (error, stream: ClientChannel) => {
        if (error) {
          reject(new Error(`远程命令启动失败: ${error.message}`));
          return;
        }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          stream.signal('KILL');
          stream.close();
        }, timeoutMs);

        stream.on('data', (chunk: Buffer) => {
          if (stdout.length < 200_000) stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 100_000) stderr += chunk.toString('utf8');
        });
        stream.on('close', (code: number | null, signal: string | null) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, code, signal, timedOut });
        });
        stream.on('error', (streamError: Error) => {
          clearTimeout(timer);
          reject(new Error(`远程命令执行失败: ${streamError.message}`));
        });
      });
    });

    // Persist a `cd` across calls: each exec is a fresh shell, so the cwd
    // only survives if we track it here (same UX as the local bash tool).
    if (/(^|[;&|(]\s*)cd\s|\bcd\s+[\w~/.-]/.test(command)) {
      const probeCommand = `${command}\n__rc=$?; [ $__rc -eq 0 ] && pwd -P || true`;
      const probe = await new Promise<ExecResult>((resolve, reject) => {
        client.exec(probeCommand, (error, stream: ClientChannel) => {
          if (error) {
            reject(new Error(`远程命令启动失败: ${error.message}`));
            return;
          }
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => {
            stream.signal('KILL');
            stream.close();
          }, 10_000);
          stream.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          stream.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          stream.on('close', (code: number | null, signal: string | null) => {
            clearTimeout(timer);
            resolve({ stdout, stderr, code, signal, timedOut: false });
          });
          stream.on('error', (streamError: Error) => {
            clearTimeout(timer);
            reject(new Error(`远程命令执行失败: ${streamError.message}`));
          });
        });
      }).catch(() => null);

      const lines = probe?.stdout.trim().split('\n') ?? [];
      const last = lines[lines.length - 1]?.trim();
      if (last && last.startsWith('/')) {
        this.cwd = last;
      }
    }

    return result;
  }

  /** Ensures an SFTP channel is available (re-created after reconnect). */
  private async ensureSftp(): Promise<SFTPWrapper> {
    await this.ensureConnected();
    if (this.sftp) return this.sftp;
    const client = this.client!;
    this.sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, sftp) => {
        if (error) reject(new Error(`SFTP 通道建立失败: ${error.message}`));
        else resolve(sftp);
      });
    });
    return this.sftp;
  }

  async readFile(remotePath: string): Promise<string> {
    const sftp = await this.ensureSftp();
    return new Promise<string>((resolve, reject) => {
      sftp.readFile(remotePath, 'utf8', (error, data) => {
        if (error) reject(new Error(`远程读取失败 ${remotePath}: ${error.message}`));
        else resolve(data.toString());
      });
    });
  }

  async writeFile(remotePath: string, content: string): Promise<void> {
    const sftp = await this.ensureSftp();
    return new Promise<void>((resolve, reject) => {
      sftp.writeFile(remotePath, content, 'utf8', (error) => {
        if (error) reject(new Error(`远程写入失败 ${remotePath}: ${error.message}`));
        else resolve();
      });
    });
  }

  async stat(remotePath: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number; mtime: number } | null> {
    const sftp = await this.ensureSftp();
    return new Promise((resolve, reject) => {
      sftp.stat(remotePath, (error, stats) => {
        if (error) {
          // ENOENT and friends → null (caller decides whether to throw).
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /no such/i.test(error.message)) {
            resolve(null);
            return;
          }
          reject(new Error(`远程 stat 失败 ${remotePath}: ${error.message}`));
          return;
        }
        resolve({
          isFile: stats.isFile(),
          isDirectory: stats.isDirectory(),
          size: stats.size,
          mtime: stats.mtime as unknown as number,
        });
      });
    });
  }

  async readdir(remotePath: string): Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>> {
    const sftp = await this.ensureSftp();
    return new Promise((resolve, reject) => {
      sftp.readdir(remotePath, (error, list) => {
        if (error) reject(new Error(`远程 readdir 失败 ${remotePath}: ${error.message}`));
        else {
          resolve(
            list.map((entry) => {
              const attrs = entry.attrs as unknown as {
                isDirectory?: () => boolean;
                isFile?: () => boolean;
                isSymbolicLink?: () => boolean;
              };
              const isDirectory = attrs.isDirectory?.() === true;
              const isSymbolicLink = attrs.isSymbolicLink?.() === true;
              return {
                name: entry.filename,
                isDirectory,
                isFile: attrs.isFile?.() === true || (!isDirectory && !isSymbolicLink),
              };
            }),
          );
        }
      });
    });
  }

  async mkdir(remotePath: string, recursive: boolean): Promise<void> {
    const sftp = await this.ensureSftp();
    if (!recursive) {
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(remotePath, (error) => {
          if (error) reject(new Error(`远程 mkdir 失败 ${remotePath}: ${error.message}`));
          else resolve();
        });
      });
      return;
    }
    // Recursive: walk each missing segment (SFTP has no mkdir -p).
    const segments = remotePath.split('/').filter(Boolean);
    let current = remotePath.startsWith('/') ? '' : '.';
    for (const segment of segments) {
      current = current === '.' ? segment : `${current}/${segment}`;
      const existing = await this.stat(current).catch(() => null);
      if (existing?.isDirectory) continue;
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(current, (error) => {
          // EEXIST races are fine.
          if (error && !/exist/i.test((error as Error).message)) {
            reject(new Error(`远程 mkdir 失败 ${current}: ${(error as Error).message}`));
          } else resolve();
        });
      });
    }
  }

  async unlink(remotePath: string): Promise<void> {
    const sftp = await this.ensureSftp();
    return new Promise<void>((resolve, reject) => {
      sftp.unlink(remotePath, (error) => {
        if (error) reject(new Error(`远程删除失败 ${remotePath}: ${error.message}`));
        else resolve();
      });
    });
  }

  async rename(from: string, to: string): Promise<void> {
    const sftp = await this.ensureSftp();
    return new Promise<void>((resolve, reject) => {
      sftp.rename(from, to, (error) => {
        if (error) reject(new Error(`远程重命名失败 ${from} → ${to}: ${error.message}`));
        else resolve();
      });
    });
  }

  /** Graceful shutdown: closes sftp and the socket. */
  disconnect(): void {
    this.#password = undefined;
    try {
      this.sftp?.end();
    } catch {
      // best effort
    }
    this.sftp = null;
    try {
      this.client?.end();
    } catch {
      // best effort
    }
    this.client = null;
  }
}
