import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AGENT_TOOLS, createToolSession } from './agent/tools/index.js';
import { runAgentLoop } from './agent/loop.js';
import { buildSystemPrompt, loadProjectContext, withPlanMode } from './agent/system-prompt.js';
import { resolveContextTokens } from './sessions/compact.js';
import { resolveExploreStallThreshold } from './config.js';
import { newSessionId, buildSessionRecord, saveSession } from './sessions/store.js';
import { foldRecord, usageTotals, writeStatsFile, type SessionEvent } from './sessions/stats.js';
import { createModel, preferredModelId } from './provider/provider.js';
import type { PermissionMode } from './agent/permission.js';

export interface RunUsage { input: number; output: number; cacheRead: number; unknownCalls: number }
export interface RunToolCall { name: string; object?: string; error: boolean; durationMs: number }
export interface RunOutcome {
  exitCode: number;               // 0 | 1
  stopReason: string;
  reply: string;                  // 最终 AI 回复全文(可空)
  permissionBlocked: boolean;     // 非交互确认被拒,或非 auto 模式的工具错误
  stderrHint?: string;            // 权限引导行 / 错误原文
}
export interface RunResult extends RunOutcome {
  sessionId: string; model: string; mode: string; cwd: string;
  usage: RunUsage; toolCalls: RunToolCall[];
}

const DEFAULT_RUN_MODEL = () => preferredModelId() ?? 'opus';

function replyText(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.getType() !== 'ai') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content))
      return content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('');
  }
  return '';
}

/**
 * Loop failure stop reasons → exit 1 + a per-cause stderr hint. `end_turn`
 * (and unknown values) stay a success. This failure family is triplicated:
 * notify.ts runStopKind (bell triage) and acp/session.ts ACP_STOP_REASON
 * (host enum) mirror these keys — a stop reason added or renamed in the loop
 * must be updated in all three.
 */
const FAILURE_HINTS: Readonly<Record<string, string>> = {
  stalled: '错误:轮次停滞(模型重复无效调用),任务未完成',
  max_turn_requests: '错误:达到轮次上限,任务未完成;可用 TRANSCODE_MAX_TURNS 提高',
  stream_error: '错误:模型连接失败(重试后仍失败),任务未完成',
  cancelled: '错误:运行被中断,任务未完成',
  refusal: '错误:运行被中断,任务未完成',
};

export function deriveRunOutcome(args: {
  stopReason: string; reply: string; events: SessionEvent[]; mode: string;
}): RunOutcome {
  const permissionBlocked = args.mode !== 'auto' && args.events.some((e) => e.type === 'toolCall' && e.error);
  const outcome: RunOutcome = { exitCode: 0, stopReason: args.stopReason, reply: args.reply, permissionBlocked };
  const modeHint = `提示:任务需要变更类操作,加 --mode auto 放开(当前 ${args.mode})`;
  // A failure stop reason is never exit 0 (scripts judge by exit code first);
  // the reply stays as evidence, but json reports ok:false. A failed run's
  // reply is the loop's warning text (streamedText fallback), not a model
  // answer — when tool calls were denied, keep the --mode auto guidance too:
  // the denials are often why the model gave up.
  const failureHint = FAILURE_HINTS[args.stopReason];
  if (failureHint) {
    outcome.exitCode = 1;
    outcome.stderrHint = permissionBlocked ? `${failureHint}\n${modeHint}` : failureHint;
    return outcome;
  }
  if (permissionBlocked && !args.reply.trim()) {
    outcome.exitCode = 1;
    outcome.stderrHint = modeHint;
  }
  return outcome;
}

export async function executeRun(options: {
  prompt: string; cwd: string; mode?: PermissionMode; modelSpec?: string;
  model?: BaseChatModel;   // 测试注入
}): Promise<RunResult> {
  const mode = options.mode ?? 'plan';
  const spec = options.modelSpec ?? DEFAULT_RUN_MODEL();
  const provider = options.model ? undefined : (process.env.TRANSCODE_MOCK === '1' ? undefined : createModel(spec));
  // Plan mode appends the same instruction the REPL/ACP turns use; other
  // modes take the base prompt verbatim.
  const basePrompt = buildSystemPrompt(await loadProjectContext(options.cwd));
  const systemPrompt = mode === 'plan' ? withPlanMode(basePrompt) : basePrompt;
  const budget = resolveContextTokens(spec);
  const messages: BaseMessage[] = [new HumanMessage(options.prompt)];
  // The mock turn answers through text events only (no AIMessage lands in
  // the history), so the streamed text is the reply's fallback source —
  // exactly how the REPL accumulates turnAssistantText.
  let streamedText = '';
  let needsConfirmation = false;
  const result = await runAgentLoop({
    model: options.model ?? provider?.model,
    modelSpec: spec,
    cwd: options.cwd,
    messages,
    systemPrompt,
    tools: AGENT_TOOLS,
    permissionMode: mode,
    ...(budget.enabled && budget.tokens > 0 ? { contextTokens: budget.tokens } : {}),
    exploreStallThreshold: resolveExploreStallThreshold(),
    toolSession: createToolSession(options.cwd),
    // Non-interactive: nobody can answer a permission question, so every
    // `ask` verdict (mode default or configured ask rule) denies — the call
    // fails into the permissionBlocked path instead of being silently allowed.
    requestPermission: async () => {
      needsConfirmation = true;
      return false;
    },
    onEvent: (event) => {
      if (event.type === 'text') streamedText += event.text;
    },
  });
  const events = result.events;
  // A stream_error round records no final assistant message (a contentless one
  // would be refused by gateways on every later turn), so "the last AI
  // message" can be an earlier tool round's preamble. The streamed text —
  // partial output plus the ⚠ warning — is the honest evidence there.
  const reply =
    result.stopReason === 'stream_error'
      ? streamedText || replyText(result.messages)
      : replyText(result.messages) || streamedText;
  const outcome = deriveRunOutcome({ stopReason: result.stopReason, reply, events, mode });
  if (needsConfirmation && mode === 'auto') {
    outcome.permissionBlocked = true;
    outcome.exitCode = 1;
    outcome.stderrHint = [outcome.stderrHint, '操作需要人工确认，非交互 run 已拒绝。请在交互终端中确认。'].filter(Boolean).join('\n');
  }
  const sessionId = newSessionId();
  const record = buildSessionRecord({
    id: sessionId,
    title: options.prompt.replace(/\s+/g, ' ').trim().slice(0, 24) || 'run',
    createdAt: Date.now(),
    cwd: options.cwd,
    model: spec,
    messages: result.messages,
    summary: null,
    events,
  });
  saveSession(record);
  writeStatsFile(foldRecord(record), options.cwd);
  return {
    ...outcome,
    sessionId, model: spec, mode, cwd: options.cwd,
    usage: usageTotals(events),
    toolCalls: events.flatMap((e) => (e.type === 'toolCall'
      ? [{ name: e.name, ...(e.object ? { object: e.object } : {}), error: e.error, durationMs: e.durationMs }]
      : [])),
  };
}

export function renderRunText(result: RunResult): string {
  return result.reply;
}

export function renderRunJson(result: RunResult): string {
  return JSON.stringify({
    ok: result.exitCode === 0,
    stopReason: result.stopReason,
    ...(result.stderrHint ? { error: result.stderrHint } : {}),
    reply: result.reply,
    sessionId: result.sessionId,
    model: result.model,
    mode: result.mode,
    cwd: result.cwd,
    usage: result.usage,
    toolCalls: result.toolCalls,
  });
}
