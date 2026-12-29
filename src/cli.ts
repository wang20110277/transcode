import { quietLibraryNoise } from './provider/library-noise.js';
import { VERSION } from './version.js';
import { parsePermissionMode, PERMISSION_MODES } from './agent/permission.js';

const USAGE = `transcode v${VERSION}

Usage:
  transcode                 Start the interactive REPL
  transcode models          Print the model catalog as one-line JSON
  transcode stats [--days N] Efficiency report over session stats (default 7 days)
  transcode run "prompt"    Non-interactive agent run (usage: transcode run --help)
  transcode acp             Start the ACP stdio server (for transonce, multica and other ACP clients)
  transcode mcp add|remove|list  Manage MCP servers (transcode mcp --help for details)
  transcode config list|get|set|unset  View or edit ~/.transcode.json fields (transcode config --help)
  transcode upgrade [version] Upgrade the npm global install to the latest or a specific version
  transcode --version       Print the version
  transcode --help          Show this help

Environment:
  TRANSCODE_MODEL           Default model (registry id or provider:model)
  TRANSCODE_DEFAULT_PROVIDER Provider for bare model names (default: openai)
  TRANSCODE_PERMISSION_MODE  ${PERMISSION_MODES.join(' | ')} (default: auto in REPL and
                            ACP; run defaults to plan; switch at
                            runtime in the REPL with /mode or shift+tab)
  TRANSCODE_MAX_TURNS        Agent tool-call turn cap (default: 200)
  TRANSCODE_SHELL            Override the shell used by the bash tool
                            (Windows: Git Bash is auto-detected)
  ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY / ... provider keys

Examples:
  TRANSCODE_MODEL=deepseek transcode acp
  TRANSCODE_MODEL=openai:gpt-4o transcode acp
`;

export async function runCli(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (command === '--version' || command === '-v' || command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  if (command === 'models') {
    // One-line JSON for hosts and scripts (catalog call, as mainstream
    // terminal Agent CLIs expose):
    // no banner, no session semantics, exit 0. Live per-channel listing,
    // same rules as the ACP agent/models method.
    const { fetchSelectableModelsLive } = await import('./provider/provider.js');
    process.stdout.write(`${JSON.stringify(await fetchSelectableModelsLive())}\n`);
    return;
  }

  if (command === 'stats') {
    // Efficiency report over the folded per-session stats files. Read-only;
    // default window 7 days, `--days N` to widen. An invalid value is
    // refused loudly rather than silently falling back.
    if (rest.includes('--help') || rest.includes('-h')) {
      // Same convention as the acp branch: subcommand help goes to stdout
      // with exit 0 — an unknown flag must not fall through to a report run.
      process.stdout.write(
        'Usage: transcode stats [--days N]\n\nEfficiency report over session stats (default 7 days).\n',
      );
      return;
    }
    const { parseDaysFlag, renderStatsReport } = await import('./stats-report.js');
    const daysIndex = rest.indexOf('--days');
    // A present flag with no value is a user error, not "use the default"
    // (#77) — undefined is indistinguishable from absent otherwise.
    const daysRaw = daysIndex >= 0 ? rest[daysIndex + 1] ?? null : undefined;
    const days = parseDaysFlag(daysRaw === null ? undefined : daysRaw);
    if (daysRaw === null) {
      process.stderr.write('[transcode] --days 需为 ≥1 的整数天(缺值)\n');
      process.exitCode = 1;
      return;
    }
    if (days === null) {
      process.stderr.write('[transcode] --days 需为 ≥1 的整数天\n');
      process.exitCode = 1;
      return;
    }
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const path = await import('node:path');
    const root = process.env.TRANSCODE_STATS_DIR ?? path.join(homedir(), '.transcode', 'stats');
    const files: Array<{ path: string; raw: unknown }> = [];
    if (existsSync(root)) {
      for (const project of readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const projectDir = path.join(root, project.name);
        for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const file = path.join(projectDir, entry.name);
          try {
            files.push({ path: file, raw: JSON.parse(readFileSync(file, 'utf8')) });
          } catch {
            // A corrupt stats file must not sink the report.
          }
        }
      }
    }
    process.stdout.write(renderStatsReport(files, Date.now(), days) + '\n');
    return;
  }

  if (command === 'run') {
    // No Ink here either: keep LangChain's per-chunk merge warnings out of a
    // piped run's stderr (same as the acp branch).
    quietLibraryNoise();
    // v1 has no MCP in the one-shot run (spec §二): configured servers are
    // silently ignored, but the user gets one stderr line saying so.
    const { loadConfig } = await import('./config.js');
    const mcpServers = loadConfig().mcpServers;
    if (mcpServers && Object.keys(mcpServers).length > 0)
      process.stderr.write('[transcode] MCP servers are not available in run (v1); ignoring\n');
    const positional = rest.filter((arg, index) => {
      if (index > 0 && ['--format', '--mode', '--model'].includes(rest[index - 1])) return false; // flag value, not a prompt word
      return !arg.startsWith('--');
    });
    const flag = (name: string): string | undefined => {
      const index = rest.indexOf(`--${name}`);
      return index >= 0 ? rest[index + 1] : undefined;
    };
    const prompt = positional.join(' ').trim();
    if (!prompt || rest.includes('--help') || rest.includes('-h')) {
      process.stderr.write('Usage: transcode run "提示词" [--format text|json] [--mode plan|auto] [--model <spec>]\n');
      process.exitCode = 1;
      return;
    }
    const format = flag('format') ?? 'text';
    const modeArg = flag('mode') ?? 'plan';
    const mode = parsePermissionMode(modeArg);
    const modelSpec = flag('model');
    if (!['text', 'json'].includes(format) || (mode !== 'plan' && mode !== 'auto')) {
      process.stderr.write(`无效参数:--format ${format} / --mode ${modeArg}\n`);
      process.exitCode = 1;
      return;
    }
    const { executeRun, renderRunText, renderRunJson } = await import('./run.js');
    const { normalizeNotifications } = await import('./config.js');
    const { notifyTurnEnd, runStopKind } = await import('./notify.js');
    const { speakTurnDone, speakTurnError } = await import('./speech.js');
    const runStartedAt = Date.now();
    const notifications = normalizeNotifications(loadConfig().notifications);
    try {
      const result = await executeRun({ prompt, cwd: process.cwd(), mode, modelSpec });
      // Completion bell before the printed output: cancelled/refusal mean a
      // human/host interruption (runStopKind skip) — no ring for those.
      const bellKind = runStopKind(result.stopReason);
      let voiceSummary = false;
      if (bellKind !== 'skip') {
        const rang = notifyTurnEnd(
          bellKind,
          Math.floor((Date.now() - runStartedAt) / 1000),
          notifications,
          'run',
        );
        // Voice rides the bell (same gates). The done-summary waits until
        // after the output is printed so it never delays stdout.
        if (rang && notifications.voice.enabled) {
          if (bellKind === 'error') speakTurnError(notifications);
          else voiceSummary = true;
        }
      }
      for (const call of result.toolCalls)
        process.stderr.write(`⚙ ${call.name}${call.object ? ` ${call.object}` : ''} ${call.error ? '✗' : '✓'}\n`);
      if (result.stderrHint) process.stderr.write(`${result.stderrHint}\n`);
      if (format === 'json') process.stdout.write(`${renderRunJson(result)}\n`);
      else {
        process.stdout.write(renderRunText(result));
        if (!renderRunText(result).endsWith('\n')) process.stdout.write('\n');
      }
      if (voiceSummary) {
        // Aux model call (generateTitle pattern) for the spoken summary
        // (prompt keeps it short); awaited only when voice is on — costs the walking-away
        // human 1-2s of process lifetime, never output latency. Best-effort
        // in its own right: a throw here (e.g. createModel on an unconfigured
        // gateway) must never retroactively fail the run that already
        // succeeded — no error bell, no exit flip, no second JSON line.
        try {
          const { generateTurnSummary } = await import('./sessions/store.js');
          const { createModel } = await import('./provider/provider.js');
          const { summary } = await generateTurnSummary(createModel(result.model).model, prompt, result.reply);
          speakTurnDone(summary, notifications);
        } catch {
          // summary failed → stay silent, the run stands
        }
      }
      process.exitCode = result.exitCode;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Mirror the success-path bell for a late failure (e.g. saveSession
      // throwing after the round finished): the human who walked away still
      // gets the run 失败 ring, gated the same way (enabled + minSeconds).
      const rang = notifyTurnEnd(
        'error',
        Math.floor((Date.now() - runStartedAt) / 1000),
        notifications,
        'run',
      );
      if (rang && notifications.voice.enabled) speakTurnError(notifications);
      process.stderr.write(`error: ${message}\n`);
      if (format === 'json') process.stdout.write(`${JSON.stringify({ ok: false, stopReason: 'refusal', error: message })}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'acp') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write('Usage: transcode acp\n\nStarts an ACP v1 server over stdin/stdout.\n');
      return;
    }
    const { runAcpServer } = await import('./acp/server.js');
    // No Ink here to own the console: keep LangChain's per-chunk merge
    // warnings out of the host's stderr ourselves.
    quietLibraryNoise();
    await runAcpServer();
    return;
  }

  if (command === 'mcp') {
    const { runMcpCli } = await import('./mcp/cli.js');
    await runMcpCli(rest);
    return;
  }

  if (command === 'config') {
    const { runConfigCli } = await import('./config-cli.js');
    await runConfigCli(rest);
    return;
  }

  if (command === 'upgrade' || command === 'update') {
    const target = rest.find(arg => !arg.startsWith('-'));
    const { runUpgrade } = await import('./upgrade.js');
    await runUpgrade(target);
    return;
  }

  if (command && !command.startsWith('-')) {
    process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  // Default: interactive Ink REPL. The auto-update runs in the background;
  // its progress reaches the REPL through onAutoUpdateMessage() as it
  // happens (installing / installed / failed), not only once settled.
  const { startAutoUpdate } = await import('./upgrade.js');
  startAutoUpdate();
  await import('./main.js');
}
