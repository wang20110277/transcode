/**
 * McpManager: owns one SDK Client per configured server, connects them in
 * parallel (never rejects — failures become status), exposes the wrapped
 * tools for the session tool table, and tracks status for /mcp. Tools stay
 * registered after a disconnect so the model gets a clear error instead of
 * "Unknown tool" (spec §一 failure matrix).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { VERSION } from '../version.js';
import type { AgentTool } from '../agent/tools/types.js';
import type { McpServerSpec } from './config.js';
import { mcpToolName, wrapMcpTool, type McpToolDef } from './tools.js';

export type McpServerState = 'connecting' | 'connected' | 'failed' | 'disconnected';

export interface McpStatus {
  name: string;
  transport: 'stdio' | 'http';
  source: 'user' | 'project' | 'acp';
  state: McpServerState;
  tools: string[];
  error?: string;
}

export interface McpConnectOptions {
  connectTimeoutMs?: number;
  /** Test hook: supply the transport instead of building stdio/http. */
  transportFor?: (spec: McpServerSpec) => Transport;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

interface ServerEntry {
  spec: McpServerSpec;
  state: McpServerState;
  client?: Client;
  toolNames: string[];
  error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class McpManager {
  readonly #entries: ServerEntry[] = [];
  readonly #problems: string[] = [];
  readonly #tools: AgentTool[] = [];
  readonly #claimed = new Set<string>();
  #closed = false;

  /** Parallel connect; never rejects — each failure lands in status/problems. */
  static async connect(servers: McpServerSpec[], opts: McpConnectOptions = {}): Promise<McpManager> {
    const manager = new McpManager();
    await Promise.all(servers.map((spec) => manager.connectOne(spec, opts)));
    return manager;
  }

  private async connectOne(spec: McpServerSpec, opts: McpConnectOptions): Promise<void> {
    const entry: ServerEntry = { spec, state: 'connecting', toolNames: [] };
    this.#entries.push(entry);
    const timeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    try {
      const client = new Client({ name: 'transcode', version: VERSION });
      const transport = opts.transportFor ? opts.transportFor(spec) : this.transportFor(spec);
      // The SDK pipes child stderr into an unread PassThrough: consume it so a
      // chatty server cannot grow memory without bound (spec: 挂死防护).
      (transport as { stderr?: { resume(): void } }).stderr?.resume();
      await withTimeout(client.connect(transport), timeoutMs, `connect ${spec.name}`);
      entry.client = client;
      client.onclose = () => {
        if (entry.state === 'connected') entry.state = 'disconnected';
      };
      // Follow the pagination cursor: a server that pages silently hides
      // every page after the first from the model otherwise.
      let cursor: string | undefined;
      do {
        const listed = await withTimeout(
          client.listTools(cursor ? { cursor } : {}),
          timeoutMs,
          `list tools ${spec.name}`,
        );
        for (const raw of listed.tools) {
        const def = raw as McpToolDef;
        const exposed = mcpToolName(spec.name, String(def.name ?? ''));
        if (!exposed) {
          this.#problems.push(`mcp server "${spec.name}": 非法工具名 "${String(def.name)}",已跳过`);
          continue;
        }
        if (this.#claimed.has(exposed)) {
          this.#problems.push(`mcp server "${spec.name}": 工具 ${exposed} 与其他服务器冲突,已跳过`);
          continue;
        }
        this.#claimed.add(exposed);
        this.#tools.push(wrapMcpTool(client, spec, def, { isConnected: () => entry.state === 'connected' && !this.#closed }));
        entry.toolNames.push(exposed);
        }
        cursor = listed.nextCursor;
      } while (cursor);
      entry.state = 'connected';
    } catch (error) {
      entry.state = 'failed';
      entry.error = (error as Error).message;
      this.#problems.push(`mcp server "${spec.name}": 连接失败 (${entry.error})`);
    }
  }

  private transportFor(spec: McpServerSpec): Transport {
    if (spec.transport === 'http') {
      return new StreamableHTTPClientTransport(
        new URL(spec.url),
        spec.headers ? { requestInit: { headers: spec.headers } } : undefined,
      );
    }
    // env: inherit this process, overlay the configured vars (README documents this).
    return new StdioClientTransport({
      command: spec.command,
      args: spec.args,
      env: { ...(process.env as Record<string, string>), ...(spec.env ?? {}) },
      stderr: 'pipe',
    });
  }

  tools(): AgentTool[] {
    return [...this.#tools];
  }

  statuses(): McpStatus[] {
    return this.#entries.map((entry) => ({
      name: entry.spec.name,
      transport: entry.spec.transport,
      source: entry.spec.source,
      state: entry.state,
      tools: [...entry.toolNames],
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    }));
  }

  problems(): string[] {
    return [...this.#problems];
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const entry of this.#entries) {
      if (!entry.client) continue;
      if (entry.state === 'connected') entry.state = 'disconnected';
      await entry.client.close().catch(() => undefined);
    }
  }
}

let active: McpManager | undefined;

/** REPL registers its manager for the /mcp command; ACP sessions stay per-session. */
export function setMcpManager(manager: McpManager | undefined): void {
  active = manager;
}

export function getMcpManager(): McpManager | undefined {
  return active;
}
