import {
  AIMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { ToolCall, ToolCallChunk } from '@langchain/core/messages/tool';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AIMessageChunk } from '@langchain/core/messages';
import {
  AGENT_TOOLS,
  bindableTools,
  findAgentTool,
  invokeTool,
  createToolSession,
  type AgentTool,
  type ToolKind,
  type ToolSession,
} from './tools/index.js';
import { estimateTokens } from '../sessions/compact.js';
import { classifyToolObject, type SessionEvent } from '../sessions/stats.js';
import { askRole, getRouting } from '../provider/provider.js';
import {
  evaluatePermission,
  getSessionRules,
  loadPermissionRules,
  PLAN_DENIAL,
  type PermissionVerdict,
} from './permission-rules.js';
import type { PermissionMode } from './permission.js';
import { routeTool } from '../remote/tools.js';

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'max_turns_reached'; maxTurns: number }
  | {
      /** Live output tail of the currently running bash command (UI mirror only). */
      type: 'tool_progress';
      name: string;
      tail: string;
    }
  | {
      type: 'tool_call';
      toolCallId: string;
      name: string;
      title: string;
      kind: ToolKind;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_result';
      toolCallId: string;
      name: string;
      output: string;
      ok: boolean;
      /** Unified diff for UI rendering; not sent to the model. */
      diff?: string;
      /** True when a mutating tool ran without prompting (read-only input). */
      skippedPermission?: boolean;
      /** The rule that allowed a mutating call without asking. */
      allowedBy?: string;
    }
  | {
      /** Per-request token usage, emitted at stream completion so live consumers (ACP ping progress) can count. Else-if consumers ignore it. */
      type: 'usage';
      inputTokens?: number;
      outputTokens?: number;
    };

export interface PermissionRequest {
  toolCallId: string;
  name: string;
  title: string;
  kind: ToolKind;
  input: Record<string, unknown>;
  /** A mandatory, single-use decision. Never remember it. */
  danger?: string;
  /** Only ordinary mode prompts can offer a remembered rule. */
  alwaysRule?: string;
}

export type RequestPermission = (request: PermissionRequest) => Promise<boolean>;

export type StopReason =
  | 'end_turn'
  | 'cancelled'
  | 'max_turn_requests'
  | 'stalled'
  | 'refusal'
  /** The stream failed and transport retries are exhausted — the round is a failure, never a reply. */
  | 'stream_error';

export interface AgentLoopOptions {
  /** Context budget in tokens (CJK-calibrated estimate); undefined skips the in-turn gate. */
  contextTokens?: number;
  model?: BaseChatModel;
  cwd: string;
  messages: BaseMessage[];
  systemPrompt: string;
  tools?: AgentTool[];
  maxTurns?: number;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void | Promise<void>;
  requestPermission?: RequestPermission;
  /** Session state shared across tool calls (shell cwd, read files). Created when absent. */
  toolSession?: ToolSession;
  /** Spec of the run's model; stamped onto the tool session every run (REPL/ACP pass their current spec, so mid-session /models switches propagate; nested runs without a spec keep the session's value) so file-defined dispatch roles can default to it. */
  modelSpec?: string;
  /** Plan mode: read-only exploration; mutating tools are denied with guidance. */
  planMode?: boolean;
  /** This turn's file snapshot (REPL only); forwarded to every tool context. */
  snapshot?: import('../snapshots/engine.js').TurnSnapshot;
  /**
   * Embedded callers with a permission handler default to ask; without one,
   * they default to auto. Explicit ask without a handler refuses prompts.
   * `planMode: true` overrides the mode.
   */
  permissionMode?: PermissionMode;
  /** Vision proxy override (tests). Default: routing.vision → askRole('vision'). */
  describeImages?: (images: Array<{ data: string; mediaType: string }>) => Promise<string>;
  /**
   * Read-only tool calls allowed before the exploration-stall nudge fires
   * (default 30). Resolved by the CALLER from config (agent.exploreStallThreshold)
   * — the loop stays config-free, same contract as contextTokens.
   */
  exploreStallThreshold?: number;
}

export interface AgentLoopResult {
  stopReason: StopReason;
  messages: BaseMessage[];
  /** Observability events (usage / toolCall / compaction / roundEnd) for session stats. */
  events: SessionEvent[];
}

function modelIdOf(model: BaseChatModel | undefined): string {
  if (!model) return 'unknown';
  const candidate = model as unknown as { modelName?: string; model?: string };
  return candidate.modelName ?? candidate.model ?? 'unknown';
}

interface PartialToolCall {
  id?: string;
  name?: string;
  args: string;
}

/** Appends a <system-reminder> block to a tool result: string content gets
 * a suffix; array content gets the first text part extended (or a trailing
 * text part added). The reminder rides the ToolMessage the model already
 * sees — no fabricated assistant turn in the transcript. */
function withSystemReminder(
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>,
  reminder: string,
): string | Array<{ type: string; text?: string; image_url?: { url: string } }> {
  const block = `\n\n<system-reminder>${reminder}</system-reminder>`;
  if (typeof content === 'string') return content + block;
  for (let index = 0; index < content.length; index++) {
    const part = content[index]!;
    if (part.type === 'text' && typeof part.text === 'string') {
      return content.map((item, i) => (i === index ? { ...item, text: `${part.text}${block}` } : item));
    }
  }
  return [...content, { type: 'text', text: `<system-reminder>${reminder}</system-reminder>` }];
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object') {
        const value = block as Record<string, unknown>;
        if (typeof value.text === 'string') return value.text;
      }
      return '';
    })
    .join('');
}

function mergeToolCallChunk(map: Map<number, PartialToolCall>, chunk: ToolCallChunk): void {
  const index = typeof chunk.index === 'number' ? chunk.index : 0;
  const current = map.get(index) ?? { args: '' };
  if (chunk.id) current.id = chunk.id;
  if (chunk.name) current.name = chunk.name;
  if (typeof chunk.args === 'string') current.args += chunk.args;
  map.set(index, current);
}

function parseToolCalls(
  partials: Map<number, PartialToolCall>,
  finalChunk: AIMessageChunk | undefined,
  turn: number,
): ToolCall[] {
  const calls: ToolCall[] = [];

  if (partials.size === 0 && finalChunk?.tool_calls?.length) {
    return finalChunk.tool_calls;
  }

  for (const [index, partial] of [...partials.entries()].sort((a, b) => a[0] - b[0])) {
    if (!partial.name) continue;
    let args: Record<string, unknown> = {};
    if (partial.args.trim()) {
      try {
        const parsed = JSON.parse(partial.args);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          args = { value: parsed };
        }
      } catch {
        args = { _raw: partial.args };
      }
    }
    calls.push({
      id: partial.id ?? `call_${turn}_${index}`,
      name: partial.name,
      args,
    });
  }

  return calls;
}

const REPEAT_GUIDANCE =
  'This exact command was already executed twice in a row with the same arguments; repeating it ' +
  'will not produce new information. Change your approach: use read_file to view file contents, ' +
  'narrow the search pattern, or answer from the results you already have.';

function stableKey(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return JSON.stringify(Object.keys(record).sort().map((key) => [key, record[key]]));
  }
  return JSON.stringify(value) ?? '';
}

function lastHumanText(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].getType() === 'human') {
      return textFromContent(messages[index].content);
    }
  }
  return '';
}

async function confirmCall(
  options: AgentLoopOptions,
  verdict: Extract<PermissionVerdict, { action: 'ask' }>,
  request: PermissionRequest,
  cwd: string,
): Promise<boolean> {
  if (!options.requestPermission || options.signal?.aborted) return false;
  const { danger, alwaysRule } = verdict;
  // Never use the truncated tool title for a mandatory decision.
  const { name, input } = request;
  const target = name === 'write_file' || name === 'edit_file' ? { path: input.path } : input;
  const approved = await options.requestPermission({
    ...request,
    ...(danger ? { danger, title: `⚠ 危险操作：${danger}\n${JSON.stringify(cwd)} · ${name} ${JSON.stringify(target)}` } : {}),
    ...(alwaysRule ? { alwaysRule } : {}),
  });
  return approved === true && !options.signal?.aborted;
}

async function runMockTurn(
  options: AgentLoopOptions,
  prompt: string,
  events: SessionEvent[],
): Promise<StopReason> {
  const toolSession = options.toolSession ?? createToolSession(options.cwd);
  if (prompt.includes('MOCK_TOOL_BASH')) {
    const tool = findAgentTool('bash');
    const input = { command: 'echo mock-tool-ok' };
    const toolCallId = 'mock_call_1';

    if (!tool) {
      await options.onEvent({ type: 'text', text: '[mock] bash tool is unavailable' });
      return 'end_turn';
    }

    await options.onEvent({
      type: 'tool_call',
      toolCallId,
      name: tool.name,
      title: tool.title(input),
      kind: tool.kind,
      input,
    });

    // The mock invokes a real shell. Its fixed echo still respects configured rules.
    const verdict = evaluatePermission({
      name: tool.name, input, cwd: options.cwd, shellCwd: toolSession.cwd,
      isMutating: tool.isMutating, readOnly: tool.isReadOnly?.(input) === true,
    }, options.planMode ? 'plan' : (options.permissionMode ?? 'ask'),
    loadPermissionRules(AGENT_TOOLS.map(item => item.name)), getSessionRules());
    const allowed = verdict.action === 'allow' || (verdict.action === 'ask' &&
      await confirmCall(options, verdict, {
        toolCallId, name: tool.name, title: tool.title(input), kind: tool.kind, input,
      }, toolSession.cwd));

    const result = allowed
      ? await invokeTool(tool, input, {
          cwd: toolSession.cwd,
          signal: options.signal,
          session: toolSession,
          snapshot: options.snapshot,
          requestPermission: options.requestPermission,
        })
      : { ok: false, output: 'Permission denied.' };

    await options.onEvent({
      type: 'tool_result',
      toolCallId,
      name: tool.name,
      output: result.output,
      ok: result.ok,
      diff: result.diff,
    });

    const object = classifyToolObject('bash', input);
    events.push({
      type: 'toolCall',
      name: 'bash',
      ...(object ? { object } : {}),
      error: !result.ok,
      durationMs: 0,
      ts: Date.now(),
    });

    options.messages.push(
      new AIMessage({
        content: '',
        tool_calls: [{ id: toolCallId, name: 'bash', args: input }],
      }),
      new ToolMessage({
        content: result.output,
        tool_call_id: toolCallId,
        name: 'bash',
      }),
    );

    await options.onEvent({
      type: 'text',
      text: `[mock] tool completed: ${result.output.split('\n')[0] ?? ''}`,
    });
    return 'end_turn';
  }

  if (prompt.includes('MOCK_SCHEMA') || prompt.includes('未通过输出 schema 校验')) {
    // Mirrors the real path's pre-model abort check so cancel semantics
    // stay testable through the fixture.
    if (options.signal?.aborted) return 'cancelled';
    // Structured-output fixtures (2026-12-05-transonce-structured-ping):
    // the marker rides the prompt; a repair round is recognized by the
    // pinned copy in its human message, and BAD_TWICE by the marker still
    // present in the history. The reply is pushed as a real AIMessage so
    // the session's final-message validation has one to read.
    const badTwice = options.messages.some(
      m => m.getType() === 'human' && textFromContent(m.content).includes('MOCK_SCHEMA_BAD_TWICE'),
    );
    const slowRepair = options.messages.some(
      m => m.getType() === 'human' && textFromContent(m.content).includes('MOCK_SLOW_REPAIR'),
    );
    const isRepair = prompt.includes('未通过输出 schema 校验');
    if (isRepair && slowRepair) {
      // Deterministic window for cancel-during-repair tests: the abort is
      // checked after the pause, mirroring a real in-flight model call.
      await new Promise(resolve => setTimeout(resolve, 80));
      if (options.signal?.aborted) return 'cancelled';
    }
    const reply = badTwice
      ? '```json\n{"answer": 42}\n```'
      : isRepair
        ? '{"answer": "repaired"}'
        : prompt.includes('MOCK_SCHEMA_FENCE_FIRST')
          ? '```json\n{"answer": 42}\n```'
          : '```json\n{"answer": "ok"}\n```';
    await options.onEvent({ type: 'text', text: reply });
    options.messages.push(new AIMessage({ content: reply }));
    return 'end_turn';
  }

  await options.onEvent({ type: 'text', text: `[mock] ${prompt}` });
  return 'end_turn';
}

/** True when parseToolCalls fell back to {_raw}: the args were not valid JSON. */
export function isMalformedToolArgs(args: Record<string, unknown>): boolean {
  return Object.keys(args).length === 1 && '_raw' in args;
}

/** Consecutive all-malformed turns tolerated before the breaker stops the loop. */
const MALFORMED_TOOL_CALL_BREAKER = 3;

/** Auto-retries for provider empty responses (thinking-model silent stops). */
const EMPTY_RESPONSE_RETRIES = 2;

/** Auto-retries for dropped streams (connection reset / gateway cut). */
const STREAM_ERROR_RETRIES = 2;

const MALFORMED_GUIDANCE =
  'Your last tool calls had malformed JSON arguments and were never executed. ' +
  'Do NOT retry the same payload. Write the file in smaller sections, or use a ' +
  'bash heredoc for large content, or reply describing what you are stuck on.';

/**
 * Auto-compaction: when the estimated
 * conversation size exceeds the char budget, summarize the history with the
 * same model and keep the summary plus a short recent tail. Tool messages
 * at the tail head are dropped so providers never see orphaned tool calls.
 */
export async function compactMessages(
  model: BaseChatModel,
  messages: BaseMessage[],
  systemPrompt: string,
): Promise<{ messages: BaseMessage[]; usage?: { input?: number; output?: number; ms: number } }> {
  const nonSystem = messages.filter((message) => message.getType() !== 'system');
  const transcript = nonSystem
    .map((message) => `${message.getType()}: ${textFromContent(message.content)}`)
    .join('\n')
    .slice(0, 150_000);
  const startMs = Date.now();
  const response = await model.invoke(
    'Summarize this agent conversation so work can continue after compaction. ' +
      'Include: the user task, key decisions, files read/modified, current state, next steps. ' +
      'Be concise and factual.\n\n' +
      transcript,
  );
  const meta = (response as { content: unknown; usage_metadata?: { input_tokens?: number; output_tokens?: number } }).usage_metadata;
  const usage =
    meta && (typeof meta.input_tokens === 'number' || typeof meta.output_tokens === 'number')
      ? {
          ...(typeof meta.input_tokens === 'number' ? { input: meta.input_tokens } : {}),
          ...(typeof meta.output_tokens === 'number' ? { output: meta.output_tokens } : {}),
          ms: Date.now() - startMs,
        }
      : undefined;
  const summary = textFromContent((response as { content: unknown }).content);

  const system = messages.find((message) => message.getType() === 'system') ??
    new SystemMessage(systemPrompt);
  const tail = nonSystem.slice(-4);
  while (tail.length > 0 && tail[0]!.getType() === 'tool') tail.shift();

  return {
    messages: [
      system,
      new (await import('@langchain/core/messages')).HumanMessage(
        `[conversation summary]\n${summary}`,
      ),
      new (await import('@langchain/core/messages')).AIMessage(
        'Continuing with the summarized context.',
      ),
      ...tail,
    ],
    ...(usage ? { usage } : {}),
  };
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const result = await runAgentLoopInner(options, events);
  events.push({ type: 'roundEnd', durationMs: Date.now() - startedAt, ts: Date.now() });
  return { ...result, events };
}

/** Inner loop: emits observability events into `events`; the shell adds roundEnd. */
async function runAgentLoopInner(
  options: AgentLoopOptions,
  events: SessionEvent[],
): Promise<Omit<AgentLoopResult, 'events'>> {
  const messages = options.messages;
  if (!messages.some((message) => message.getType() === 'system')) {
    messages.unshift(new SystemMessage(options.systemPrompt));
  }

  if (process.env.TRANSCODE_MOCK === '1') {
    return {
      stopReason: await runMockTurn(options, lastHumanText(messages), events),
      messages,
    };
  }

  // Per-turn gating: disabled tools (e.g. unconfigured web_search) never
  // reach the model, so it cannot waste turns calling them.
  const baseTools = (options.tools ?? AGENT_TOOLS).filter(
    (tool) => !tool.isEnabled || tool.isEnabled(),
  );
  // Remote routing: when a remote session is active, core tools swap to their
  // remote variants (same names, remote execution, extra `target` field).
  // The EFFECTIVE list is what gets bound to the model — otherwise it could
  // not see the multi-server target parameter.
  const tools = baseTools.map((tool) => routeTool(tool.name, baseTools) ?? tool);
  // Generous default cap (mainstream agent CLIs use 200 for subagents),
  // overridable via TRANSCODE_MAX_TURNS. Hitting it is loud, never silent.
  const envTurns = Number(process.env.TRANSCODE_MAX_TURNS);
  const maxTurns = options.maxTurns ?? (Number.isFinite(envTurns) && envTurns > 0 ? envTurns : 200);
  const toolSession = options.toolSession ?? createToolSession(options.cwd);
  // The session's current model spec: REPL/ACP pass theirs every run, so a
  // mid-session /models switch propagates to later dispatch defaults. A run
  // without a spec (nested loops manage their own sessions) keeps the value.
  if (options.modelSpec) toolSession.modelSpec = options.modelSpec;
  // A rule may only name tools this run can call.
  const ruleToolNames = (options.tools ?? AGENT_TOOLS).map((item) => item.name);
  if (!options.model) throw new Error('No model configured for the agent loop');

  const runnable =
    tools.length > 0 && options.model.bindTools
      ? options.model.bindTools(bindableTools(tools))
      : options.model;

  // Windowed repetition tracking: the same call (name + args) occurring
  // >= 3 times within the last 6 calls is refused, which catches both
  // straight repeats (A,A,A) and alternating loops (A,B,A,B,A).
  const recentKeys: string[] = [];

  // Exploration stall detection: too many calls with zero mutations means
  // the model is drilling instead of delivering (observed with DeepSeek:
  // 272 read-only calls to "update a README"). Nudge it once mid-run.
  const EXPLORE_STALL_THRESHOLD = Math.max(1, options.exploreStallThreshold ?? 30);
  // Hard rail: when the stall nudge is ignored, stop burning turns.
  const STALL_GRACE_CALLS = 15;
  // Wrap-up detection: the deliverable was already written, but the model
  // keeps exploring instead of summarizing and ending its turn.
  const WRAP_UP_GAP = 20;
  let totalToolCalls = 0;
  let callsSinceAction = 0;
  let hasActed = false;
  let hasDelivered = false; // a real file write happened (write_file/edit_file)
  let stallNudged = false;
  let callsAtStallNudge = 0;
  let wrapUpNudged = false;
  // A nudge belongs only to the next model request, never to UI events or history.
  let pendingReminder: string | undefined;
  let malformedStrikes = 0;
  // Empty-response retry state (thinking-model silent stops).
  let sawToolRound = false;
  let emptyResponseRetries = 0;

  for (let turn = 0; turn < maxTurns; turn++) {
    if (options.signal?.aborted) return { stopReason: 'cancelled', messages };

    // Auto-compaction before the request when over the token budget. The
    // budget is resolved by the CALLER (REPL/ACP/dispatch, layered config)
    // and passed here — the loop no longer reads env itself.
    if (
      options.contextTokens !== undefined &&
      options.contextTokens > 0 &&
      estimateTokens(messages) >= options.contextTokens
    ) {
      await options.onEvent({ type: 'text', text: '\n⚠ 上下文接近上限，自动压缩历史…\n' });
      try {
        const compacted = await compactMessages(options.model, messages, options.systemPrompt);
        messages.length = 0;
        messages.push(...compacted.messages);
        events.push({ type: 'compaction', ts: Date.now() });
        // Auto-compaction is an aux model call — its tokens count.
        if (compacted.usage) {
          events.push({
            type: 'usage',
            model: options.modelSpec ?? modelIdOf(options.model),
            ...(compacted.usage.input !== undefined ? { inputTokens: compacted.usage.input } : {}),
            ...(compacted.usage.output !== undefined ? { outputTokens: compacted.usage.output } : {}),
            streamMs: compacted.usage.ms,
            ts: Date.now(),
          });
        }
      } catch {
        // Compaction failed (e.g. provider error) — continue un-compacted.
      }
    }

    // Use a copy so retries see the same reminder, but later requests,
    // compaction and saved sessions see only the actual tool output.
    let requestMessages = messages;
    const last = messages.at(-1);
    if (pendingReminder && last instanceof ToolMessage) {
      requestMessages = [...messages.slice(0, -1), new ToolMessage({
        content: withSystemReminder(last.content, pendingReminder),
        tool_call_id: last.tool_call_id,
        name: last.name,
      })];
    }
    pendingReminder = undefined;

    const partials = new Map<number, PartialToolCall>();
    let text = '';
    let finalChunk: AIMessageChunk | undefined;

    // Stream acquisition + consumption with transport retry: a dropped
    // connection mid-stream (reset, gateway cut, 5xx after SDK retries)
    // restarts the WHOLE round on the same messages. Partial text from the
    // dead attempt is discarded (already streamed to the UI, but the loop's
    // authoritative text/tool state resets — the REPL replaces the live
    // region with the retried round's output as it lands).
    let streamErrors = 0;
    let consumed = false;
    while (!consumed) {
      partials.clear();
      finalChunk = undefined;
      text = '';
      // Per-attempt timer (reset every retry): only the consumed attempt's
      // duration reaches the usage event — a dead attempt's time is discarded
      // together with its tokens, keeping the tok/s basis symmetric.
      const attemptStartMs = Date.now();
      try {
        const stream = await runnable.stream(requestMessages, {
          signal: options.signal,
        });

        for await (const chunk of stream) {
          if (options.signal?.aborted) return { stopReason: 'cancelled', messages };
          finalChunk = chunk;

          const delta = textFromContent(chunk.content);
          if (delta) {
            text += delta;
            await options.onEvent({ type: 'text', text: delta });
          }

          for (const toolCallChunk of chunk.tool_call_chunks ?? []) {
            mergeToolCallChunk(partials, toolCallChunk);
          }
        }
        consumed = true;

        const usage = finalChunk?.usage_metadata;
        events.push({
          type: 'usage',
          model: options.modelSpec ?? modelIdOf(options.model),
          ...(usage && typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
          ...(usage && typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
          ...(usage && typeof usage.input_token_details?.cache_read === 'number'
            ? { cacheReadTokens: usage.input_token_details.cache_read }
            : {}),
          streamMs: Date.now() - attemptStartMs,
          ts: Date.now(),
        });
        // onEvent carries live progress (ping): only emit when the gateway
        // actually reported numbers — tokenless calls stay honestly absent
        // (#72). The events-array push above is NOT gated (unknownCalls
        // accounting counts every call).
        if (
          usage &&
          (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number')
        ) {
          await options.onEvent({
            type: 'usage',
            ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
            ...(typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
          });
        }
      } catch (error) {
        if (options.signal?.aborted) return { stopReason: 'cancelled', messages };
        streamErrors++;
        if (streamErrors > STREAM_ERROR_RETRIES) {
          await options.onEvent({
            type: 'text',
            text: `\n⚠ 模型连接失败(已重试 ${STREAM_ERROR_RETRIES} 轮):${error instanceof Error ? error.message : String(error)}`,
          });
          // Only text that actually streamed may enter the history. A
          // contentless assistant message is rejected by gateways (Moonshot:
          // 400 "the message at position N with role 'assistant' must not be
          // empty") and, once persisted, breaks EVERY later turn of the
          // session — the round failed, so it must leave no trace.
          if (text.trim()) messages.push(new AIMessage({ content: text }));
          return { stopReason: 'stream_error', messages };
        }
        await options.onEvent({
          type: 'text',
          text: `\n⟳ 连接中断,自动重试(第 ${streamErrors}/${STREAM_ERROR_RETRIES} 轮)…`,
        });
      }
    }

    if (options.signal?.aborted) return { stopReason: 'cancelled', messages };

    const toolCalls = parseToolCalls(partials, finalChunk, turn);

    // Empty-response recovery: thinking models occasionally finish a round
    // with everything in the reasoning channel — no content, no tool calls
    // (observed on glm-5.3). Retry the same messages once instead of
    // silently losing the reply; if it repeats, end loudly.
    if (toolCalls.length === 0 && !text) {
      if (sawToolRound && emptyResponseRetries < EMPTY_RESPONSE_RETRIES) {
        emptyResponseRetries++;
        await options.onEvent({
          type: 'text',
          text: `\n⟳ 模型空响应,自动重试(第 ${emptyResponseRetries}/${EMPTY_RESPONSE_RETRIES} 轮)…`,
        });
        continue; // re-request the same messages; push nothing
      }
      // Nothing was produced, so nothing is recorded: an empty assistant
      // message says nothing to the model and is refused by gateways
      // (see the stream_error path above). The turn's stop reason and the
      // ⚠ event carry the outcome instead.
      if (sawToolRound) {
        await options.onEvent({
          type: 'text',
          text: `\n⚠ 模型连续 ${EMPTY_RESPONSE_RETRIES + 1} 次返回空响应(重试后仍为空)——请重发本轮或换个问法。`,
        });
        return { stopReason: 'stream_error', messages };
      }
      return { stopReason: 'end_turn', messages };
    }

    messages.push(new AIMessage({ content: text, tool_calls: toolCalls }));

    if (toolCalls.length === 0) {
      return { stopReason: 'end_turn', messages };
    }
    sawToolRound = true;

    // Malformed-args breaker: every call this turn unparsable → strike;
    // a clean turn resets. The 3rd consecutive strike is refused (never
    // executed) and stops the loop — retrying the same giant broken
    // payload only balloons the context.
    const allMalformed = toolCalls.every((call) => isMalformedToolArgs(call.args));
    malformedStrikes = allMalformed ? malformedStrikes + 1 : 0;
    if (malformedStrikes >= MALFORMED_TOOL_CALL_BREAKER) {
      await options.onEvent({ type: 'text', text: `\n⚠ ${MALFORMED_GUIDANCE}\n` });
      return { stopReason: 'stalled', messages };
    }

    for (const call of toolCalls) {
      if (options.signal?.aborted) return { stopReason: 'cancelled', messages };

      const input = (call.args ?? {}) as Record<string, unknown>;
      const callStartedAt = Date.now();
      // `tools` already holds the effective (remote-routed) variants — the
      // swap happened once at loop setup, so lookup stays a plain find.
      const tool = tools.find((item) => item.name === call.name);
      const toolCallId = call.id ?? `call_${turn}_${call.name}`;
      const title = tool ? tool.title(input) : call.name;

      await options.onEvent({
        type: 'tool_call',
        toolCallId,
        name: call.name,
        title,
        kind: tool?.kind ?? 'other',
        input,
      });

      let result: { ok: boolean; output: string; diff?: string; images?: Array<{ data: string; mediaType: string }> };
      let skippedPermission = false;
      let allowedBy: string | undefined;

      // Circuit breaker (windowed): see recentKeys declaration.
      const key = `${call.name}:${stableKey(input)}`;
      const occurrences = recentKeys.filter((recent) => recent === key).length + 1;
      recentKeys.push(key);
      if (recentKeys.length > 6) recentKeys.shift();

      if (!tool) {
        result = { ok: false, output: `Unknown tool: ${call.name}` };
      } else if (occurrences >= 3) {
        result = { ok: false, output: `Error: ${REPEAT_GUIDANCE}` };
      } else {
        // One gate for both surfaces. `planMode: true` keeps meaning plan mode.
        const permissionMode: PermissionMode = options.planMode ? 'plan'
          : (options.permissionMode ?? (options.requestPermission ? 'ask' : 'auto'));
        const readOnly = tool.isReadOnly?.(input) === true;
        const verdict = evaluatePermission(
          {
            name: tool.name,
            input,
            cwd: options.cwd,
            shellCwd: toolSession.cwd,
            isMutating: tool.isMutating,
            readOnly,
          },
          permissionMode,
          loadPermissionRules(ruleToolNames),
          getSessionRules(),
        );

        if (verdict.action === 'deny') {
          result = { ok: false, output: verdict.message };
        } else {
          skippedPermission = verdict.action === 'allow' && tool.isMutating && readOnly;
          allowedBy = verdict.action === 'allow' ? verdict.allowedBy?.text : undefined;
          const allowed = verdict.action === 'allow' || await confirmCall(options, verdict, {
            toolCallId, name: tool.name, title, kind: tool.kind, input,
          }, toolSession.cwd);

          // MCP tools execute out-of-process (no local fs write layer), so
          // their mutations are bash-class: only the turn's git baseline can
          // cover them. A mutating MCP call IS a mutating action — the
          // baseline must run BEFORE it, or the snapshot would store the
          // post-MCP content as the "original". Record the channel for the
          // /undo blind-spot report.
          if (allowed && tool.isMutating && tool.name.startsWith('mcp__')) {
            await options.snapshot?.ensureGitBaseline();
            options.snapshot?.noteExternal(tool.name);
          }
          result = allowed
            ? await invokeTool(tool, input, {
                cwd: toolSession.cwd,
                signal: options.signal,
                session: toolSession,
                snapshot: options.snapshot,
                requestPermission: options.requestPermission,
                permissionMode,
                emit: options.onEvent as (event: {
                  type: 'tool_call' | 'tool_progress';
                  [key: string]: unknown;
                }) => void,
                collectEvents: (subEvents) => {
                  // 子 agent 的 usage/toolCall 并入本回合;roundEnd 已由外壳按父轮计,丢弃。
                  events.push(...subEvents.filter((event) => event.type !== 'roundEnd'));
                },
              })
            : { ok: false, output: verdict.action === 'ask' && verdict.danger
                ? 'Permission denied: explicit one-time approval required. Do not retry or attempt another way to perform this operation.'
                : 'Permission denied by the client.' };

          if (allowed && tool.isMutating && tool.isReadOnly?.(input) !== true) {
            hasActed = true;
            callsSinceAction = 0;
            // "Delivered" means a file write; mutating bash is not a deliverable
            // and must not trigger the wrap-up message.
            if (tool.name === 'write_file' || tool.name === 'edit_file') {
              hasDelivered = true;
            }
          }
        }
      }
      const object = classifyToolObject(call.name, input);
      events.push({
        type: 'toolCall',
        name: call.name,
        ...(object ? { object } : {}),
        error: !result.ok,
        durationMs: Date.now() - callStartedAt,
        ts: Date.now(),
      });

      totalToolCalls++;
      callsSinceAction++;

      await options.onEvent({
        type: 'tool_result',
        toolCallId,
        name: call.name,
        output: result.output,
        ok: result.ok,
        diff: result.diff,
        skippedPermission,
        allowedBy,
      });

      // Image auto-proxy: when a vision role is routed (or a test describer
      // is injected), images are converted to a text description so the
      // primary model does not need multimodal support.
      let toolContent:
        | string
        | Array<{ type: string; text?: string; image_url?: { url: string } }> = result.output;
      if (result.images?.length) {
        const describer =
          options.describeImages ??
          (getRouting().vision
            ? (images: Array<{ data: string; mediaType: string }>) =>
                askRole(
                  'vision',
                  '简要描述图片的关键信息；如果是报错/截图，逐字给出其中文本。',
                  images,
                  {
                    onUsage: usage => {
                      // Vision transcription is an aux model call — its tokens count.
                      events.push({
                        type: 'usage',
                        model: usage.model,
                        ...(usage.input !== undefined ? { inputTokens: usage.input } : {}),
                        ...(usage.output !== undefined ? { outputTokens: usage.output } : {}),
                        streamMs: usage.ms,
                        ts: Date.now(),
                      });
                    },
                  },
                )
            : undefined);
        if (describer) {
          try {
            const description = await describer(result.images);
            toolContent = `${result.output}\n\n[vision] ${description}`;
          } catch {
            toolContent = [
              { type: 'text', text: `${result.output}\n[vision 转述失败，原图已直接传入]` },
              ...result.images.map((image) => ({
                type: 'image_url',
                image_url: { url: `data:${image.mediaType};base64,${image.data}` },
              })),
            ];
          }
        } else {
          toolContent = [
            { type: 'text', text: result.output },
            ...result.images.map((image) => ({
              type: 'image_url',
              image_url: { url: `data:${image.mediaType};base64,${image.data}` },
            })),
          ];
        }
      }

      messages.push(
        new ToolMessage({
          content: toolContent,
          tool_call_id: toolCallId,
          name: call.name,
        }),
      );
    }

    if (!hasActed && !stallNudged && totalToolCalls >= EXPLORE_STALL_THRESHOLD) {
      stallNudged = true;
      callsAtStallNudge = totalToolCalls;
      pendingReminder =
        `You have made ${totalToolCalls} tool calls without producing any edits or output. ` +
        'Stop exploring: synthesize what you already have and complete the task now ' +
        '(edit or write the deliverable, or answer directly). If you need file contents, ' +
        'read_file returns up to 2000 lines in one call — do not paginate with grep/sed windows.';
    } else if (
      !hasActed &&
      stallNudged &&
      totalToolCalls - callsAtStallNudge >= STALL_GRACE_CALLS
    ) {
      // A stall is control flow, not an assistant reply. Keep the completed
      // tool batch intact for resumption and report only the stop reason.
      return { stopReason: 'stalled', messages };
    } else if (
      hasDelivered &&
      !wrapUpNudged &&
      callsSinceAction >= WRAP_UP_GAP
    ) {
      wrapUpNudged = true;
      pendingReminder =
        `The deliverable has already been written, but you have made ${callsSinceAction} ` +
        'more tool calls since. Run any final verification now if truly needed, then ' +
        'reply with a summary of what changed and stop — further exploration is not needed.';
    }
  }

  // Record the cap in the conversation (a max_turns_reached-style
  // attachment) and surface it as an event so no surface stays silent.
  const notice = new AIMessage({
    content: `Reached maximum number of turns (${maxTurns}). The task is incomplete — ask the user to say "continue" or raise TRANSCODE_MAX_TURNS.`,
  });
  messages.push(notice);
  await options.onEvent({ type: 'max_turns_reached', maxTurns });
  return { stopReason: 'max_turn_requests', messages };
}
