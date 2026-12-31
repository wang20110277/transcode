/**
 * End-to-end test: remote tool routing through the real agent loop.
 *
 * Verifies that when a remote session is active, the loop's tool calls
 * (bash / read_file / write_file / glob / grep) execute on the remote
 * server. Uses a scripted mock model — no API key needed.
 *
 * TRANSCODE_SSH_PASSWORD=... bun scripts/remote-e2e.ts <host> <user> [port]
 */
import { HumanMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { getRemoteManager } from '../src/remote/manager.js';
import { runAgentLoop } from '../src/agent/loop.js';
import { createToolSession } from '../src/agent/tools/index.js';

const host = process.argv[2];
const user = process.argv[3];
const port = Number(process.argv[4] ?? 22);
if (!host || !user || !process.env.TRANSCODE_SSH_PASSWORD) {
  console.error('Usage: TRANSCODE_SSH_PASSWORD=... bun scripts/remote-e2e.ts <host> <user> [port]');
  process.exit(1);
}

/** A scripted model: each round emits one tool call from the queue, then ends. */
function scriptedModel(calls: Array<{ name: string; args: Record<string, unknown> }>): BaseChatModel {
  let round = 0;
  const inner = {
    modelName: 'scripted-mock',
    // LangChain BaseChatModel surface used by the loop:
    // stream → yields AIMessageChunks with tool_call_chunks.
    // We implement the minimal shape the loop actually calls.
  };
  const model: BaseChatModel = {
    ...inner,
    bindTools: () => model,
    // The loop calls .stream(messages, options) and consumes chunks.
    stream: async () => {
      const call = calls[round];
      round++;
      const { AIMessageChunk } = await import('@langchain/core/messages');
      if (call) {
        return (async function* () {
          yield new AIMessageChunk({
            content: '',
            tool_call_chunks: [{
              name: call.name,
              args: JSON.stringify(call.args),
              id: `call_${round}`,
              index: 0,
              type: 'tool_call_chunk',
            }],
          });
        })();
      }
      return (async function* () {
        yield new AIMessageChunk({ content: 'DONE' });
      })();
    },
  } as unknown as BaseChatModel;
  return model;
}

const marker = `transcode-e2e-${Date.now()}`;
const manager = getRemoteManager();
const toolSession = createToolSession('/tmp');

try {
  console.log(`[connect] ${user}@${host}:${port}`);
  const conn = await manager.connect({
    id: 'e2e',
    host,
    port,
    username: user,
    auth: { type: 'password' },
    permission: 'auto',
  });
  console.log(`[connected] cwd=${conn.workingDirectory}`);

  // Second session to the SAME server under a different id: proves the
  // multi-server routing (target field) without needing a second machine.
  console.log('[connect] second session "e2e-b" (same server, different id)');
  await manager.connect({
    id: 'e2e-b',
    host,
    port,
    username: user,
    auth: { type: 'password' },
    permission: 'auto',
  });
  console.log(`[connected] sessions=${manager.sessionIds.join(', ')} primary=${manager.sessionIds[0]}`);

  const calls = [
    // 1. write a file on the remote server (primary, no target)
    { name: 'write_file', args: { path: `/tmp/${marker}.txt`, content: 'remote e2e line 1\nremote e2e line 2\n' } },
    // 2. read it back via the EXPLICIT second target
    { name: 'read_file', args: { path: `/tmp/${marker}.txt`, target: 'e2e-b' } },
    // 3. edit it on the primary (no target)
    { name: 'edit_file', args: { path: `/tmp/${marker}.txt`, old_string: 'line 1', new_string: 'LINE ONE EDITED' } },
    // 4. grep it via the second target
    { name: 'grep', args: { pattern: 'EDITED', path: '/tmp', target: 'e2e-b' } },
    // 5. bash: verify from the shell side
    { name: 'bash', args: { command: `cat /tmp/${marker}.txt && ls -la /tmp/${marker}.txt` } },
    // 6. glob via second target
    { name: 'glob', args: { pattern: `${marker}.txt`, path: '/tmp', target: 'e2e-b' } },
    // 7. unknown target → model-readable error (ok:false is EXPECTED)
    { name: 'bash', args: { command: 'echo should-not-run', target: 'ghost' } },
  ];

  const events: string[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(calls),
    cwd: '/tmp',
    messages: [new HumanMessage('remote e2e')],
    systemPrompt: 'test',
    permissionMode: 'auto',
    toolSession,
    onEvent: (event) => {
      if (event.type === 'tool_result') {
        events.push(`${event.name}:${event.ok ? 'ok' : 'FAIL'}`);
        const preview = event.output.split('\n').slice(0, 3).join(' | ').slice(0, 120);
        console.log(`  [${event.name}] ${event.ok ? '✓' : '✗'} ${preview}`);
      }
    },
  });

  console.log(`\nstopReason=${result.stopReason}`);
  // Call 7 (unknown target) is EXPECTED to fail with a readable error —
  // that is the self-correction path. Everything else must succeed.
  const expected = calls.length;
  const okCount = events.filter((entry) => entry.endsWith(':ok')).length;
  const failEntries = events.filter((entry) => entry.endsWith(':FAIL'));
  const allOk = events.length === expected && okCount === expected - 1 && failEntries.length === 1;
  console.log(allOk ? 'REMOTE E2E PASSED ✓ (6 ok + 1 expected target-error)' : `REMOTE E2E FAILED ✗ (${events.join(', ')})`);
  if (!allOk) process.exitCode = 1;
} catch (error) {
  console.error(`E2E FAILED ✗: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  manager.disconnectAll();
}
