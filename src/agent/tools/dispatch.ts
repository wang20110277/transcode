import { z } from 'zod';
import { HumanMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentLoopOptions, AgentLoopResult } from '../loop.js';
import type { AgentTool } from './types.js';
import { createToolSession } from './session.js';
import { createModel, getRouting } from '../../provider/provider.js';
import { resolveContextTokens } from '../../sessions/compact.js';
import { resolveExploreStallThreshold } from '../../config.js';
import { discoverAgentFiles, type AgentFileEntry } from '../../custom/agents.js';
import { parseSkillFile } from '../../skills/frontmatter.js';
import { BODY_MAX_CHARS } from '../../custom/template.js';

/**
 * A file-defined role's system prompt: the file body (read fresh, capped)
 * carries the author's instructions; the report-contract tail keeps the
 * dispatch context contract (task in → self-contained report out) intact
 * whatever the custom prompt says.
 */
export function fileRolePrompt(entry: AgentFileEntry): string {
  let raw: string;
  try {
    raw = require('node:fs').readFileSync(entry.filePath, 'utf8');
  } catch {
    // #42: discovered-then-deleted — the old silent empty body degraded the
    // role to the bare report contract with no trace. Name the vanished
    // file; the dispatcher gets an actionable error instead of a
    // mysteriously useless report.
    throw new Error(
      `Agent file for role "${entry.name}" vanished between discovery and dispatch: ${entry.filePath}`,
    );
  }
  const content = parseSkillFile(raw)?.body ?? raw;
  const capped =
    content.length > BODY_MAX_CHARS
      ? `${content.slice(0, BODY_MAX_CHARS)}\n... (body truncated)`
      : content;
  return `${capped}\n\n${SUBAGENT_REPORT_CONTRACT}`;
}

export interface DispatchDeps {
  runLoop?: (options: AgentLoopOptions) => Promise<AgentLoopResult>;
  /** Tool pool the whitelist selects from; MUST NOT include dispatch itself. */
  tools?: AgentTool[];
  /** Injected model factory (tests). Default: createModel(profile). */
  model?: BaseChatModel | ((profile: string) => BaseChatModel);
}

const DEFAULT_WHITELIST = ['read_file', 'glob', 'grep'];
const MAX_REPORT_CHARS = 30_000;

/** The dispatch context contract: task text in → final report out. /route roles use it alone; file-defined roles append it after their custom prompt body. */
const SUBAGENT_REPORT_CONTRACT =
  'You are a sub-agent. Complete the assigned task using the tools provided, then reply ' +
  'with a final, self-contained report in the same language as the task. The report is the ' +
  'only thing the dispatcher sees — include findings, evidence (file:line) and conclusions; ' +
  'do not ask questions back.';

/**
 * dispatch_agent: the main model delegates an investigation-style sub-task to
 * a routed role's model running its own agent loop with a tool whitelist.
 * Context contract: task text in → final report out (the sub-agent sees
 * nothing of the parent conversation). Dispatch itself is a mutating tool,
 * so the user authorizes each dispatch (y/n) in ask mode.
 */
export function createDispatchAgentTool(deps: DispatchDeps = {}): AgentTool {
  const runLoop = deps.runLoop;
  const pool = deps.tools;
  return {
    name: 'dispatch_agent',
    description:
      'Dispatch a self-contained sub-task to a sub-agent running a routed role model ' +
      '(roles come from /route or agent files: ~/.transcode/agents, .transcode/agents). ' +
      'The sub-agent explores with the whitelisted tools in its ' +
      'own loop and returns one final report; it does NOT see this conversation, so the ' +
      'task must carry all needed context (files, constraints, expected output). ' +
      'tools defaults to the read-only set (read_file, glob, grep); roles defined in agent ' +
      'files may pin a fixed whitelist that cannot be overridden. Use for multi-step ' +
      'research/investigation; use ask_model for single-shot expert questions.',
    kind: 'execute',
    isMutating: true,
    schema: z.object({
      role: z
        .string()
        .describe('Role configured via /route or agent files (e.g. research, analysis)'),
      task: z.string().describe('Fully self-contained sub-task description'),
      tools: z
        .array(z.string())
        .nullable()
        .optional()
        .describe('Tool whitelist for the sub-agent (default: read_file, glob, grep)'),
    }),
    title: (input) =>
      `dispatch ${String(input.role ?? '')}: ${String(input.task ?? '').slice(0, 60)}`,
    async execute(input, ctx) {
      const role = String(input.role ?? '').trim();
      const task = String(input.task ?? '').trim();
      if (!role || !task) throw new Error('Both role and task are required.');

      // Role resolution: /route config first (explicit runtime config beats
      // static files), then file-defined agents (lazy discovery per call —
      // dispatches are rare and user-authorized).
      const routing = getRouting();
      const profile = routing[role];
      let agentFile: AgentFileEntry | undefined;
      if (!profile) {
        const files = await discoverAgentFiles(ctx.session.cwd);
        agentFile = files.find((file) => file.name === role && !file.shadowedBy);
        if (!profile && !agentFile) {
          const names = Object.keys(routing).join(', ');
          const fileNames = files
            .filter((file) => !file.shadowedBy)
            .map((file) => file.name)
            .join(', ');
          throw new Error(
            `Unknown role "${role}". Configured roles (/route): ${names || '(none — set one with /route)'}; ` +
              `agent files: ${fileNames || '(none — create .transcode/agents/<name>.md or ~/.transcode/agents/<name>.md)'}`,
          );
        }
      }

      const poolTools = pool;
      if (!poolTools) throw new Error('dispatch_agent is not wired with a tool pool.');

      const explicit = Array.isArray(input.tools) && input.tools.length > 0
        ? (input.tools as string[]).map((name) => String(name))
        : undefined;
      let requested: string[];
      if (agentFile?.tools && agentFile.tools.length > 0) {
        // A pinned whitelist is the author's contract: the caller cannot
        // widen (or narrow) it — an explicit tools argument is an error, not
        // a silent override.
        if (explicit) {
          throw new Error(
            `Role "${role}" has a fixed tool whitelist (${agentFile.tools.join(', ')}); omit the tools argument.`,
          );
        }
        const missing = agentFile.tools.filter(
          (name) => !poolTools.some((item) => item.name === name),
        );
        if (missing.length > 0) {
          throw new Error(
            `Unknown or forbidden tools: ${missing.join(', ')}. ` +
              `Available: ${poolTools.map((item) => item.name).join(', ')}`,
          );
        }
        requested = agentFile.tools;
      } else if (explicit) {
        const missing = explicit.filter((name) => !poolTools.some((item) => item.name === name));
        if (missing.length > 0) {
          throw new Error(
            `Unknown or forbidden tools: ${missing.join(', ')}. ` +
              `Available: ${poolTools.map((item) => item.name).join(', ')}`,
          );
        }
        requested = explicit;
      } else {
        // Default: the read-only set intersected with the wired pool.
        requested = DEFAULT_WHITELIST.filter((name) =>
          poolTools.some((item) => item.name === name),
        );
      }
      const selected = poolTools.filter((item) => requested.includes(item.name));

      // Model: the routed profile, or for file roles the frontmatter model
      // with the session's current model as the default.
      const spec = profile ?? agentFile!.modelSpec ?? ctx.session.modelSpec;
      if (!spec) {
        throw new Error(
          `Role "${role}" has no model: add frontmatter \`model\` to its agent file, or run with a session model.`,
        );
      }

      const systemPrompt = agentFile ? fileRolePrompt(agentFile) : SUBAGENT_REPORT_CONTRACT;

      let model: BaseChatModel;
      try {
        model =
          typeof deps.model === 'function'
            ? deps.model(spec)
            : deps.model
              ? deps.model
              : createModel(spec).model;
      } catch (error) {
        if (!agentFile) throw error;
        // A file role's spec error must name the role and the file to fix
        // (spec acceptance: model 写错 → 报错含角色名); a bare provider
        // error gives the model nothing to correct.
        throw new Error(
          `Role "${role}" (agent file ${agentFile.filePath}): ${(error as Error).message}`,
        );
      }

      const envTurns = Number(process.env.TRANSCODE_SUBAGENT_MAX_TURNS);
      const maxTurns = Number.isFinite(envTurns) && envTurns > 0 ? envTurns : 25;

      // The sub-agent may run a DIFFERENT model (routed profile or the file
      // role's own spec) with its own window — resolve its budget, not the
      // parent's (spec ruling #2). `spec` is what the model actually runs.
      const budget = resolveContextTokens(spec);
      const result = await runLoop!({
        model,
        cwd: ctx.session.rootCwd,
        signal: ctx.signal,
        messages: [new HumanMessage(task)],
        systemPrompt,
        tools: selected,
        // The nested session learns THIS sub-agent's spec, so a dispatch
        // inside it defaults correctly too.
        modelSpec: spec,
        maxTurns,
        ...(budget.enabled && budget.tokens > 0 ? { contextTokens: budget.tokens } : {}),
        exploreStallThreshold: resolveExploreStallThreshold(),
        toolSession: { ...createToolSession(ctx.session.rootCwd), cwd: ctx.session.cwd },
        // Sub-agent writes join the PARENT turn's snapshot (same loop-turn).
        snapshot: ctx.snapshot,
        onEvent: (event) => {
          // Forward sub-agent tool calls (prefixed) so the parent UI shows
          // live progress; sub-agent text and results stay private.
          if (ctx.emit && event.type === 'tool_call') {
            ctx.emit({
              ...event,
              toolCallId: `sub-${event.toolCallId}`,
              title: `[${role}] ${event.title}`,
            });
          }
        },
        requestPermission: ctx.requestPermission,
        permissionMode: ctx.permissionMode,
      });

      // Sub roundEnd is the sub-agent's own round accounting; the parent's
      // roundEnd (pushed by the runAgentLoop shell) already covers this turn.
      ctx.collectEvents?.(result.events?.filter((event) => event.type !== 'roundEnd') ?? []);

      // Only a FINISHED round delivers a report. A round that failed (stream
      // error, repeated empty response, turn cap, stall) records nothing for
      // its last attempt, so "the last AI message" would be an EARLIER round's
      // text — passing a preamble off as the sub-agent's findings.
      const lastAi =
        result.stopReason === 'end_turn'
          ? [...result.messages].reverse().find((message) => message.getType() === 'ai')
          : undefined;
      const content = lastAi?.content;
      const report =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .map((block) =>
                  block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
                    ? (block as { text: string }).text
                    : '',
                )
                .join('')
            : '';

      if (!report.trim()) {
        throw new Error(`子代理未产出报告（stopReason: ${result.stopReason}）。`);
      }
      return report.length > MAX_REPORT_CHARS
        ? `${report.slice(0, MAX_REPORT_CHARS)}\n… (truncated)`
        : report;
    },
  };
}
