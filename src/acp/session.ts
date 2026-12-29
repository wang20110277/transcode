import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { createModel, getSelectableModels, modelLabel, resolveModel, validateModelSpec } from '../provider/provider.js';
import { runAgentLoop, type AgentEvent, type PermissionRequest, type StopReason } from '../agent/loop.js';
import { AGENT_TOOLS, createToolSession, type ToolSession } from '../agent/tools/index.js';
import { bgTaskEventFor } from '../agent/tools/monitor.js';
import type { McpServerSpec } from '../mcp/config.js';
import { McpManager, type McpConnectOptions } from '../mcp/manager.js';
import { getPermissionMode } from '../agent/permission.js';
import { rememberAlways } from '../agent/permission-rules.js';
import { buildSystemPrompt, loadProjectContext, withPlanMode } from '../agent/system-prompt.js';
import { resolveContextTokens } from '../sessions/compact.js';
import { resolveExploreStallThreshold } from '../config.js';
import { buildSessionRecord, generateTitle, saveSession, type SessionRecord } from '../sessions/store.js';
import { foldRecord, permissionObject, writeStatsFile, type SessionEvent } from '../sessions/stats.js';
import {
  RPC_ERRORS,
  RpcError,
} from './transport.js';
import { acpPermissionOptions, permissionChoice } from './permissions.js';
import {
  repairHumanMessage,
  schemaSystemSection,
  stripJsonFences,
  validateStructuredOutput,
} from './structured-output.js';
import type {
  AcpModelInfo,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptBlock,
  AcpPromptParams,
  AcpPromptResult,
  AcpSessionModelState,
  AcpSessionNewResult,
  AcpSessionUpdate,
  AcpStopReason,
} from './protocol.js';

export interface AcpSessionHost {
  sendUpdate(sessionId: string, update: AcpSessionUpdate): void;
  requestPermission(
    request: AcpPermissionRequest,
    signal?: AbortSignal,
  ): Promise<AcpPermissionResponse>;
  /** Whether the host advertised `session.notices` in initialize — gates the
   * idle-time bg-exit notice (the spec's agent-side MUST NOT). */
  noticesSupported(): boolean;
}

const MAX_TOOL_OUTPUT_IN_UPDATE = 20_000;

/**
 * Loop stop reasons → the ACP enum. Exhaustive over `StopReason`, so adding a
 * loop reason fails to compile here instead of leaking to a host unchecked.
 * `stalled` (no ACP counterpart) reads as the turn rail; `stream_error` is an
 * error outcome, which ACP expresses as `refusal`. The failure family is
 * triplicated: run.ts FAILURE_HINTS (exit code + stderr hint) and notify.ts
 * runStopKind (bell triage) mirror these keys — a stop reason added or
 * renamed in the loop must be updated in all three.
 */
const ACP_STOP_REASON: Record<StopReason, AcpStopReason> = {
  end_turn: 'end_turn',
  cancelled: 'cancelled',
  refusal: 'refusal',
  max_turn_requests: 'max_turn_requests',
  stalled: 'max_turn_requests',
  stream_error: 'refusal',
};

function modelCatalog(currentId: string): AcpModelInfo[] {
  const models: AcpModelInfo[] = getSelectableModels().map((model) => ({
    modelId: model.modelId,
    name: model.name,
  }));
  if (!models.some((model) => model.modelId === currentId)) {
    models.unshift({ modelId: currentId, name: modelLabel(currentId) });
  }
  return models;
}

function promptText(prompt: AcpPromptBlock[]): string {
  return prompt
    .map((block) => {
      if (block.type === 'text') return block.text ?? '';
      if (block.type === 'resource_link') {
        return `[resource: ${String(block.uri ?? block.name ?? 'unknown')}]`;
      }
      if (block.type === 'resource') {
        return `[embedded resource${block.uri ? `: ${String(block.uri)}` : ''}]`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** Text content of the last AI message ('' when none or tool-call-only) —
 * the structured-output final answer, if there is one. */
function lastAiText(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.getType() !== 'ai') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(
          (block): block is { type: 'text'; text: string } =>
            typeof block === 'object' && block !== null && (block as { type?: string }).type === 'text',
        )
        .map(block => block.text)
        .join('');
    }
    return '';
  }
  return '';
}

export class AcpSession {
  /** Fresh sessions get ses_<uuid>; fromRecord keeps the disk id. */
  id = `ses_${randomUUID()}`;
  readonly messages: BaseMessage[] = [];
  private busy = false;
  private abortController?: AbortController;
  /** The active turn's outputSchema — set for schema turns only. Gates text forwarding and end-of-turn validation. */
  private turnSchema?: object;
  /** Wall-clock start of the current turn (ping progress). */
  private turnStartedAt?: number;
  /** In-turn progress counters (ping) — reset at every prompt(). */
  private turnToolCalls = 0;
  private turnLastTool?: string;
  private turnTokens?: { in: number; out: number };
  private modelSpec: string;
  /** Shared across prompts: shell cwd persistence and read-file tracking. */
  private readonly toolSession: ToolSession;
  /** Conversation metadata persisted alongside the messages. */
  private createdAt: number = Date.now();
  private title = '新对话';
  private titleGenerated = false;
  private lastProviderModel?: { invoke: (input: string) => Promise<{ content: unknown }> };
  /** Compaction digest carried across rounds (REPL /compact invariant). */
  private summary?: string;
  /** Observability events (usage/toolCall/permission/roundEnd/…) folded into stats on close. */
  private events: SessionEvent[] = [];
  /**
   * Birth project (#83): stats stay pinned to the origin directory across
   * cross-project loads, so one session never double-counts in two projects'
   * reports. New sessions are born here; loaded ones inherit from the record
   * (falling back to its cwd — the self-heal REPL applyResume uses).
   */
  private originCwd: string;
  /** Set by close(): a late finally must not clobber the disk record. */
  private closed = false;
  /** In-flight background title upgrade (test seam + dedupe). */
  private titleUpgradeDone?: Promise<void>;
  /** This session's MCP servers (per-session isolation; never global). */
  private mcp?: McpManager;

  /** Connects this session's MCP servers; failures land in status, not throws.
   * A prior manager is closed first, so reconnecting never leaks children. */
  async connectMcp(servers: McpServerSpec[], opts?: McpConnectOptions): Promise<void> {
    if (servers.length === 0) return;
    if (this.mcp) await this.mcp.close().catch(() => undefined);
    this.mcp = await McpManager.connect(servers, opts);
  }

  /** stderr-level problem lines from the current MCP manager. */
  mcpProblems(): string[] {
    return this.mcp?.problems() ?? [];
  }

  constructor(
    private readonly host: AcpSessionHost,
    readonly cwd: string,
    modelSpec?: string,
  ) {
    this.modelSpec = modelSpec?.trim() || process.env.TRANSCODE_MODEL || '';
    this.toolSession = createToolSession(cwd);
    this.originCwd = cwd;
    // bg-task exits observed between turns: the stats event always lands;
    // a notice goes out only when idle and the host advertised notices
    // (ACP has no agent-initiated turn — the idle channel IS the notice;
    // the agent's own follow-up happens through monitor wait:true inside
    // its turn, or the next host prompt).
    this.toolSession.onBgExit = (id, code) => {
      if (this.closed) return;
      const task = this.toolSession.bgTasks.get(id);
      if (!task) return;
      this.events.push(bgTaskEventFor(task, code, Date.now()));
      if (this.busy || !this.host.noticesSupported()) return;
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'notice',
        severity: code === 0 ? 'info' : 'error',
        title: `后台任务 ${id} 已退出`,
        description: `exit ${code ?? 'null'} · bash_output 可读取输出`,
      });
    };
  }

  /** Rebuilds a session from its disk record (session/load after restart). */
  static fromRecord(host: AcpSessionHost, record: SessionRecord): AcpSession {
    const session = new AcpSession(host, record.cwd, record.model);
    // #19: pin the record's model verbatim — the constructor's
    // TRANSCODE_MODEL fallback would silently switch models across a
    // restart when the record was saved with an empty spec.
    session.modelSpec = record.model;
    // #83:出生项目随记录继承;老记录无此字段则钉在其 cwd(自愈)。
    session.originCwd = record.originCwd ?? record.cwd;
    session.id = record.id;
    session.messages.push(...record.messages);
    session.title = record.title;
    session.createdAt = record.createdAt;
    session.summary = record.summary;
    // The loaded session's event log continues where the record left it
    // (pre-stats records carry none; rounds before them count as partial).
    session.events = record.events ?? [];
    session.titleGenerated = true;
    return session;
  }

  /** Persists the conversation to ~/.transcode/sessions (atomic write). */
  persist(): void {
    if (this.closed) return;
    this.fillDanglingToolCalls();
    saveSession(
      buildSessionRecord({
        id: this.id,
        title: this.title,
        createdAt: this.createdAt,
        cwd: this.cwd,
        model: this.modelSpec,
        messages: this.messages,
        summary: this.summary,
        events: this.events,
        originCwd: this.originCwd,
      }),
    );
  }

  /** Closes the live session: folds stats, cancels and blocks any late persist. */
  close(): void {
    // Stats land before `closed` flips: a session that only ever asked
    // nothing (empty events) writes nothing. Best-effort — closing must
    // never fail because a stats write did.
    if (this.events.length > 0) {
      try {
        // #83: stats 归属钉在出生项目(与 REPL flushSessionStats 同律);
        // 会话记录本身仍随当前 cwd 走(persist 侧,跨项目恢复可见性)。
        writeStatsFile(
          {
            ...foldRecord(
              buildSessionRecord({
                id: this.id,
                title: this.title,
                createdAt: this.createdAt,
                cwd: this.cwd,
                model: this.modelSpec,
                messages: this.messages,
                summary: this.summary,
                events: this.events,
                originCwd: this.originCwd,
              }),
            ),
            cwd: this.originCwd,
          },
          this.originCwd,
        );
      } catch (error) {
        process.stderr.write(
          `error: stats write failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    this.closed = true;
    this.cancel();
    // bg monitors must not outlive the session (their timers are unref'd,
    // but a closed session clears them explicitly — see also the onBgExit
    // early return above).
    for (const entry of this.toolSession.bgMonitors.values()) {
      if (entry.timer) clearInterval(entry.timer);
    }
    this.toolSession.bgMonitors.clear();
    // MCP stdio children must not outlive the session in a long-lived host.
    void this.mcp?.close().catch(() => undefined);
    this.mcp = undefined;
  }

  /**
   * Round finalization, called from prompt()'s finally on every outcome.
   * Sync: truncation-fallback title + persist (the host's response must not
   * wait on a model call). The model-generated title upgrade then runs in
   * the background and re-persists on completion — mirroring the REPL.
   */
  private finalizeRound(): void {
    // #18: a round that failed before any human message landed (e.g.
    // createModel threw on a missing key) is debris, not a conversation.
    if (!this.firstHumanText()) return;
    if (!this.titleGenerated) {
      const humanText = this.firstHumanText();
      if (humanText && !this.lastProviderModel) {
        this.title = humanText.replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话';
        this.titleGenerated = true;
      }
    }
    try {
      this.persist();
    } catch (error) {
      // #17: a persist failure (disk full, permissions) must surface as an
      // error: line, never wedge busy — the finally below still clears it.
      process.stderr.write(`error: persist failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    if (!this.titleGenerated && this.lastProviderModel) {
      const model = this.lastProviderModel;
      const humanText = this.firstHumanText() ?? '';
      const aiText = this.firstAiText() ?? '';
      this.titleUpgradeDone = (async () => {
        try {
          const { title, usage } = await generateTitle(model, humanText, aiText);
          // Title generation is an aux model call — best-effort accounting:
          // a flush that already ran folds this in on the next one.
          if (usage) {
            this.events.push({
              type: 'usage',
              model: this.modelSpec,
              ...(usage.input !== undefined ? { inputTokens: usage.input } : {}),
              ...(usage.output !== undefined ? { outputTokens: usage.output } : {}),
              ts: Date.now(),
            });
          }
          if (!this.closed && title) {
            this.title = title;
            this.titleGenerated = true;
            try {
              this.persist();
            } catch {
              // The fallback-titled record already stands on disk.
            }
          }
        } catch {
          // Keep the truncation fallback already on disk.
        }
      })();
    }
  }

  private firstHumanText(): string | undefined {
    const human = this.messages.find((message) => message.getType() === 'human');
    return typeof human?.content === 'string' ? human.content : undefined;
  }

  private firstAiText(): string | undefined {
    const ai = this.messages.find((message) => message.getType() === 'ai');
    return typeof ai?.content === 'string' ? ai.content : undefined;
  }

  /**
   * A cancelled multi-tool round can leave assistant tool_calls without
   * matching tool results; providers reject such history on EVERY later
   * prompt, and persistence makes that durable. Append a placeholder
   * result for each unanswered call before the record leaves memory.
   */
  private fillDanglingToolCalls(): void {
    const answered = new Set(
      this.messages
        .filter((message) => message.getType() === 'tool')
        .map((message) => (message as ToolMessage).tool_call_id),
    );
    for (const message of this.messages) {
      if (message.getType() !== 'ai') continue;
      for (const call of (message as AIMessage).tool_calls ?? []) {
        if (!call.id || answered.has(call.id)) continue;
        this.messages.push(
          new ToolMessage({
            content: '(cancelled before execution)',
            tool_call_id: call.id,
            name: call.name,
          }),
        );
        answered.add(call.id);
      }
    }
  }

  get modelState(): AcpSessionModelState {
    const resolved = resolveModel(this.modelSpec);
    return {
      availableModels: modelCatalog(resolved.id),
      currentModelId: resolved.id,
    };
  }

  setModel(modelId: string): AcpSessionModelState {
    const trimmed = modelId.trim();
    if (!trimmed) throw new RpcError(RPC_ERRORS.invalidParams, 'modelId is required');
    // Same contract as session/new: reject unknown specs instead of
    // silently running (and picker-displaying) the default model.
    const problem = validateModelSpec(trimmed);
    if (problem) throw new RpcError(RPC_ERRORS.invalidParams, problem);
    this.modelSpec = trimmed;
    return this.modelState;
  }

  cancel(): void {
    this.abortController?.abort();
  }

  async prompt(params: AcpPromptParams): Promise<AcpPromptResult> {
    if (this.busy) {
      throw new RpcError(-32000, 'Session is already processing a prompt');
    }

    const text = promptText(params.prompt ?? []);
    if (!text) return { stopReason: 'end_turn' };

    this.busy = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const outputSchema =
      typeof params.outputSchema === 'object' && params.outputSchema !== null && !Array.isArray(params.outputSchema)
        ? (params.outputSchema as Record<string, unknown>)
        : undefined;
    this.turnSchema = outputSchema;
    this.turnStartedAt = Date.now();
    this.turnToolCalls = 0;
    this.turnLastTool = undefined;
    this.turnTokens = undefined;

    try {
      const provider =
        process.env.TRANSCODE_MOCK === '1' ? undefined : createModel(this.modelSpec);
      if (provider) this.lastProviderModel = provider.model;
      // Fixed for the turn: the mode could change while the agent runs.
      const planMode = getPermissionMode() === 'plan';
      const basePrompt = buildSystemPrompt(await loadProjectContext(this.cwd), {
        modelName: provider?.config.name,
      });
      // The loop keeps whatever system message leads the history, so the
      // turn's variant (plan mode appends its instruction) is the one placed
      // here. It is rebuilt every prompt, so it follows mode changes.
      const systemPrompt =
        (planMode ? withPlanMode(basePrompt) : basePrompt) +
        (outputSchema ? `\n\n${schemaSystemSection(outputSchema)}` : '');
      if (this.messages[0]?.getType() === 'system') {
        this.messages[0] = new SystemMessage(systemPrompt);
      } else {
        this.messages.unshift(new SystemMessage(systemPrompt));
      }

      this.messages.push(new HumanMessage(text));
      // This turn's own span: everything pushed after its prompt. The
      // structured-output paths read "the turn's last AI message" from
      // here — a cancelled turn that produced no reply must NOT re-deliver
      // a previous turn's answer.
      const turnMessageStart = this.messages.length;

      const budget = resolveContextTokens(this.modelSpec);
      const loopOptions = {
        model: provider?.model,
        modelSpec: this.modelSpec,
        cwd: this.cwd,
        messages: this.messages,
        systemPrompt,
        tools: [...AGENT_TOOLS, ...(this.mcp?.tools() ?? [])],
        planMode,
        permissionMode: getPermissionMode(),
        ...(budget.enabled && budget.tokens > 0 ? { contextTokens: budget.tokens } : {}),
        exploreStallThreshold: resolveExploreStallThreshold(),
        signal,
        toolSession: this.toolSession,
        onEvent: (event: AgentEvent) => {
          this.tapTurnProgress(event);
          this.forwardEvent(event);
        },
        requestPermission: (request: PermissionRequest) => this.askPermission(request, signal),
      };
      const result = await runAgentLoop(loopOptions);
      // The finished round's events join the session log before the finally
      // persists, so the record on disk carries them for session/load.
      this.events.push(...result.events);

      if (this.turnSchema !== undefined) {
        if (result.stopReason === 'end_turn') {
          let finalText = lastAiText(this.messages.slice(turnMessageStart));
          let check = validateStructuredOutput(finalText, this.turnSchema);
          if (!check.ok) {
            // One repair round: same history, tools off — the ask is
            // terminal ("only reply the corrected JSON").
            this.messages.push(new HumanMessage(repairHumanMessage(check.error, this.turnSchema)));
            const repair = await runAgentLoop({ ...loopOptions, tools: [] });
            this.events.push(...repair.events);
            // A repair round that did not finish (cancel, stream error) is
            // that outcome — never a schema-validation failure.
            if (repair.stopReason !== 'end_turn') {
              const flushText = lastAiText(this.messages.slice(turnMessageStart));
              if (flushText.trim() !== '') {
                this.host.sendUpdate(this.id, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: flushText },
                });
              }
              return { stopReason: ACP_STOP_REASON[repair.stopReason] };
            }
            finalText = lastAiText(this.messages.slice(turnMessageStart));
            check = validateStructuredOutput(finalText, this.turnSchema);
          }
          if (!check.ok) {
            process.stderr.write('error: model output failed schema validation\n');
            const errorText = '[transcode error] model output failed schema validation';
            this.messages.push(new AIMessage({ content: errorText }));
            this.host.sendUpdate(this.id, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n${errorText}\n` },
            });
            return { stopReason: 'refusal' };
          }
          // The single delivered chunk is the fence-stripped JSON — the
          // same normalization validation applied, so a host can
          // JSON.parse it verbatim.
          this.host.sendUpdate(this.id, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: stripJsonFences(finalText) },
          });
        } else {
          // Non-end_turn outcomes are not answers: flush the turn's last
          // AI text as-is (one chunk, none if the turn produced no reply)
          // and let the failure stopReason speak.
          const finalText = lastAiText(this.messages.slice(turnMessageStart));
          if (finalText.trim() !== '') {
            this.host.sendUpdate(this.id, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: finalText },
            });
          }
        }
      }

      this.trimHistory();
      return { stopReason: ACP_STOP_REASON[result.stopReason] };
    } catch (error) {
      if (signal.aborted) return { stopReason: 'cancelled' };

      const message = error instanceof Error ? error.message : String(error);
      // Operational failure (missing key, gateway error…): the host-facing
      // `error: ` stderr convention — protocol outcomes never reach here.
      process.stderr.write(`error: ${message}\n`);
      const errorText = `[transcode error] ${message}`;
      this.messages.push(new AIMessage({ content: errorText }));
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `\n${errorText}\n` },
      });
      return { stopReason: 'refusal' };
    } finally {
      // Cancel/error rounds persist too (REPL cadence): the record on disk
      // always mirrors the in-memory history of the last finished round.
      // finalizeRound never awaits the model (title upgrade is background).
      this.finalizeRound();
      this.busy = false;
      this.abortController = undefined;
      this.turnSchema = undefined;
    }
  }

  private trimHistory(): void {
    const MAX_MESSAGES = 80;
    const KEEP_RECENT = 60;
    if (this.messages.length <= MAX_MESSAGES) return;

    const system =
      this.messages[0]?.getType() === 'system' ? this.messages[0] : undefined;
    const recent = this.messages.slice(-KEEP_RECENT);
    while (recent.length > 0 && recent[0].getType() === 'tool') recent.shift();

    this.messages.length = 0;
    if (system) this.messages.push(system);
    this.messages.push(...recent);
  }

  /** In-turn progress from the live event stream (ping). */
  private tapTurnProgress(event: AgentEvent): void {
    if (event.type === 'tool_call') {
      this.turnToolCalls += 1;
      this.turnLastTool = event.name;
    } else if (event.type === 'usage') {
      const tokens = this.turnTokens ?? { in: 0, out: 0 };
      tokens.in += event.inputTokens ?? 0;
      tokens.out += event.outputTokens ?? 0;
      this.turnTokens = tokens;
    }
  }

  /** Liveness + progress snapshot for the ping extension method. Progress
   * fields exist only while a turn is running; tokens appear only when
   * usage events have been seen (some calls report none — honest absence). */
  liveProgress(): {
    busy: boolean;
    elapsedMs?: number;
    toolCalls?: number;
    lastTool?: string;
    tokens?: { in: number; out: number };
  } {
    if (!this.busy) return { busy: false };
    return {
      busy: true,
      elapsedMs: this.turnStartedAt !== undefined ? Date.now() - this.turnStartedAt : 0,
      toolCalls: this.turnToolCalls,
      ...(this.turnLastTool !== undefined ? { lastTool: this.turnLastTool } : {}),
      ...(this.turnTokens !== undefined ? { tokens: this.turnTokens } : {}),
    };
  }

  private forwardEvent(event: AgentEvent): void {
    // Live bash output has no protocol counterpart (yet) — UI-local only.
    if (event.type === 'tool_progress') return;

    // Schema turns hold ALL streamed text (and the max-turns notice) back:
    // the host receives exactly one agent_message_chunk — the validated
    // final JSON, delivered by prompt() after the turn settles. Thoughts,
    // tool, and permission updates keep flowing.
    if (this.turnSchema !== undefined && (event.type === 'text' || event.type === 'max_turns_reached')) {
      return;
    }

    if (event.type === 'text') {
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: event.text },
      });
      return;
    }

    if (event.type === 'thought') {
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: event.text },
      });
      return;
    }

    if (event.type === 'max_turns_reached') {
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `\n⚠ Reached maximum number of turns (${event.maxTurns}). The task is incomplete — say "continue" or raise TRANSCODE_MAX_TURNS.\n`,
        },
      });
      return;
    }

    if (event.type === 'tool_call') {
      this.host.sendUpdate(this.id, {
        sessionUpdate: 'tool_call',
        toolCallId: event.toolCallId,
        name: event.name,
        title: event.title,
        kind: event.kind,
        status: 'pending',
        rawInput: event.input,
      });
      return;
    }

    // Guarded fall-through: ONLY tool_result reaches here — an unknown future
    // event type must not be misread as one (event.output would be undefined).
    if (event.type !== 'tool_result') return;

    const output =
      event.output.length > MAX_TOOL_OUTPUT_IN_UPDATE
        ? `${event.output.slice(0, MAX_TOOL_OUTPUT_IN_UPDATE)}\n... (truncated)`
        : event.output;

    this.host.sendUpdate(this.id, {
      sessionUpdate: 'tool_call_update',
      toolCallId: event.toolCallId,
      status: event.ok ? 'completed' : 'failed',
      name: event.name,
      content: [{ type: 'content', content: { type: 'text', text: output } }],
    });
  }

  private async askPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<boolean> {
    const mode = getPermissionMode();

    if (mode === 'plan' || signal.aborted) return false;

    try {
      // A static auto-reply of `allow_once` is not approval of a dangerous
      // operation. Bind the offered approval to this specific request.
      const approvalId = request.danger ? `confirm-${randomUUID()}` : undefined;
      const offerAlways = !request.danger && request.alwaysRule !== undefined;
      const response = await this.host.requestPermission(
        {
          sessionId: this.id,
          toolCall: {
            toolCallId: request.toolCallId,
            title: request.title,
            kind: request.kind,
            status: 'pending',
            rawInput: request.input,
          },
          options: approvalId ? [
            { optionId: 'reject_once', kind: 'reject_once', name: '拒绝' },
            { optionId: approvalId, kind: 'allow_once', name: '确认危险操作，仅允许这一次' },
          ] : acpPermissionOptions(offerAlways),
        },
        signal,
      );

      const selected = response.outcome.outcome === 'selected' ? response.outcome.optionId : undefined;
      const choice = signal.aborted ? 'reject'
        : approvalId ? (selected === approvalId ? 'once' : 'reject')
        : !offerAlways && selected !== 'allow_once' ? 'reject' : permissionChoice(selected);
      const call = { name: request.name, input: request.input };
      if (choice === 'always') rememberAlways(call, this.cwd, 'allow');
      if (choice === 'reject_always') rememberAlways(call, this.cwd, 'deny');
      // A human-facing answer only: the plan mode early return
      // and the host-failure deny above are mechanical, not a decision.
      this.events.push({
        type: 'permission',
        name: request.name,
        decision:
          choice === 'always'
            ? 'alwaysAllowed'
            : choice === 'reject_always'
              ? 'alwaysDenied'
              : choice === 'once'
                ? 'allowed'
                : 'denied',
        ...permissionObject(request.name, request.input),
        ts: Date.now(),
      });
      return choice === 'once' || choice === 'always';
    } catch (error) {
      process.stderr.write(
        `[transcode] permission request failed, denying ${request.name}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return false;
    }
  }
}

export function sessionCwd(input: unknown): string {
  if (typeof input === 'string' && input.trim()) return path.resolve(input);
  return process.cwd();
}

export function sessionNewResult(session: AcpSession): AcpSessionNewResult {
  return { sessionId: session.id, models: session.modelState };
}
