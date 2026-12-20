/**
 * Terminal turn notifications: OSC 9 + BEL, written to stderr.
 *
 * Why stderr: `transcode run --format json` owns stdout for machine-readable
 * output (a stray control byte in front of the JSON breaks parsers), and in
 * the REPL ink owns stdout — stderr reaches the same terminal for both. ACP
 * never routes through here: its stdio is JSON-RPC (raw bytes would corrupt
 * the protocol) and hosts build their own notification UX from stopReason.
 *
 * Coverage per sequence: iTerm2/WezTerm render OSC 9 as a system
 * notification; terminals that do not know OSC 9 swallow it silently, and
 * the trailing bare BEL still rings.
 */
import type { NormalizedNotifications } from './config.js';
import { formatElapsed } from './screens/elapsed.js';

export type BellWriter = (s: string) => void;

const writeStderr: BellWriter = (s) => {
  process.stderr.write(s);
};

/** OSC 9 (with message, BEL-terminated) then a bare BEL as the fallback ring. */
export function emitBell(message: string, write: BellWriter = writeStderr): void {
  write(`\x1b]9;${message}\x07`);
  write('\x07');
}

/**
 * Turn-end bell (REPL round tail / `transcode run` completion). Gated by the
 * enabled flag, then by the minSeconds threshold — turns the human watched
 * anyway stay silent; `elapsed === minSeconds` rings (>= semantics).
 * subject: '' for REPL turns, 'run' for transcode run. Returns whether a
 * bell was actually emitted.
 */
export function notifyTurnEnd(
  kind: 'done' | 'error',
  elapsedSeconds: number,
  settings: NormalizedNotifications,
  subject = '',
  write: BellWriter = writeStderr,
): boolean {
  if (!settings.enabled) return false;
  if (elapsedSeconds < settings.minSeconds) return false;
  const verb = kind === 'done' ? '完成' : subject === 'run' ? '失败' : '出错';
  const prefix = subject ? `${subject} ` : '';
  emitBell(`${prefix}${verb} · 耗时 ${formatElapsed(elapsedSeconds)}`, write);
  return true;
}

/**
 * bg-task exit bell: rings for every observed background-task exit, gated
 * ONLY by the enabled flag — a task that exits after 2 seconds is still an
 * exit the human wants to know about, so minSeconds does not apply here
 * (same reasoning as notifyPermissionWait: an event, not a turn length).
 */
export function notifyBgExit(
  message: string,
  settings: NormalizedNotifications,
  write: BellWriter = writeStderr,
): boolean {
  if (!settings.enabled) return false;
  emitBell(message, write);
  return true;
}

/**
 * Permission-question bell: rings the moment a permission prompt goes up,
 * exempt from minSeconds — "we need you" is not "we finished", and a
 * question asked at second 2 still has to bring the human back.
 */
export function notifyPermissionWait(
  title: string,
  settings: NormalizedNotifications,
  write: BellWriter = writeStderr,
): boolean {
  if (!settings.enabled) return false;
  emitBell(`等待权限确认 · ${title}`, write);
  return true;
}

/**
 * run stop-reason triage for the completion bell. cancelled/refusal mean a
 * human or host interrupted — they are watching, no bell. The failure family
 * is triplicated over the loop's stop reasons: run.ts FAILURE_HINTS (exit
 * code + stderr hint), this triage (bell), and acp/session.ts
 * ACP_STOP_REASON (host enum) — a stop reason added or renamed in the loop
 * must be updated in all three. `refusal` never comes out of the core loop
 * today (only the ACP session layer produces it, and that path never rings),
 * so its skip branch here is defensive.
 */
export function runStopKind(stopReason: string): 'done' | 'error' | 'skip' {
  if (stopReason === 'cancelled' || stopReason === 'refusal') return 'skip';
  if (stopReason === 'stalled' || stopReason === 'max_turn_requests' || stopReason === 'stream_error') {
    return 'error';
  }
  return 'done';
}
