import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AGENT_TOOLS, createToolSession } from './agent/tools/index.js';
import { runAgentLoop } from './agent/loop.js';
import { buildSystemPrompt, loadProjectContext } from './agent/system-prompt.js';
import { resolveContextTokens } from './sessions/compact.js';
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
  permissionBlocked: boolean;     // mode≠auto 且存在 error 工具调用(宽松信号,见 spec §二)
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

export function deriveRunOutcome(args: {
  stopReason: string; reply: string; events: SessionEvent[]; mode: string;
}): RunOutcome {
  const permissionBlocked = args.mode !== 'auto' && args.events.some((e) => e.type === 'toolCall' && e.error);
  const outcome: RunOutcome = { exitCode: 0, stopReason: args.stopReason, reply: args.reply, permissionBlocked };
  if (permissionBlocked && !args.reply.trim()) {
    outcome.exitCode = 1;
    outcome.stderrHint = `提示:任务需要变更类操作,加 --mode auto 放开(当前 ${args.mode})`;
  }
  return outcome;
}

export async function executeRun(options: {
  prompt: string; cwd: string; mode?: PermissionMode; modelSpec?: string;
  model?: BaseChatModel;   // 测试注入
}): Promise<RunResult> {
  const mode = options.mode ?? 'readonly';
  const spec = options.modelSpec ?? DEFAULT_RUN_MODEL();
  const provider = options.model ? undefined : (process.env.TRANSCODE_MOCK === '1' ? undefined : createModel(spec));
  const systemPrompt = buildSystemPrompt(await loadProjectContext(options.cwd));
  const budget = resolveContextTokens(spec);
  const messages: BaseMessage[] = [new HumanMessage(options.prompt)];
  // The mock turn answers through text events only (no AIMessage lands in
  // the history), so the streamed text is the reply's fallback source —
  // exactly how the REPL accumulates turnAssistantText.
  let streamedText = '';
  const result = await runAgentLoop({
    model: options.model ?? provider?.model,
    modelSpec: spec,
    cwd: options.cwd,
    messages,
    systemPrompt,
    tools: AGENT_TOOLS,
    permissionMode: mode,
    ...(budget.enabled && budget.tokens > 0 ? { contextTokens: budget.tokens } : {}),
    toolSession: createToolSession(options.cwd),
    onEvent: (event) => {
      if (event.type === 'text') streamedText += event.text;
    },
  });
  const events = result.events;
  const reply = replyText(result.messages) || streamedText;
  const outcome = deriveRunOutcome({ stopReason: result.stopReason, reply, events, mode });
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
