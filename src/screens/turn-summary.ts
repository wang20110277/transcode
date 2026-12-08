/**
 * Per-turn tool call statistics for the REPL: decides whether a turn's tool
 * log collapses into one summary line and formats that line.
 */
import { formatElapsed } from './elapsed.js';

export interface TurnStats {
  calls: number;
  ok: number;
  fail: number;
  byName: Map<string, number>;
}

export function createTurnStats(): TurnStats {
  return { calls: 0, ok: 0, fail: 0, byName: new Map() };
}

export function recordCall(stats: TurnStats, name: string, ok: boolean): void {
  stats.calls++;
  if (ok) stats.ok++;
  else stats.fail++;
  stats.byName.set(name, (stats.byName.get(name) ?? 0) + 1);
}

/** Turns with more than 3 tool calls collapse into a single summary line. */
export function shouldCollapse(stats: TurnStats): boolean {
  return stats.calls > 3;
}

export function summaryLine(stats: TurnStats): string {
  if (stats.calls === 0) return '';
  const parts = [...stats.byName.entries()].map(([name, count]) => `${name}×${count}`);
  const markers = `${stats.ok}✓${stats.fail > 0 ? ` ${stats.fail}✗` : ''}`;
  return `⚙ ${stats.calls} tool calls · ${parts.join(' ')} · ${markers}`;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/**
 * Round token line from the round's usage events. Empty when the round had
 * no usage events at all (mock/no-model rounds); 'Σ ?' when the gateway
 * never supplied numbers (honest-missing, mirrors unknownCalls). With
 * elapsedSeconds the turn's wall clock rides along (耗时, carried into
 * minutes/hours/days by formatElapsed — same format as the live heartbeat).
 */
export function tokenLine(
  inputTokens: number,
  outputTokens: number,
  unknownCalls: number,
  totalUsageCalls: number,
  elapsedSeconds?: number,
): string {
  if (totalUsageCalls === 0) return '';
  const elapsed = elapsedSeconds === undefined ? '' : ` · 耗时 ${formatElapsed(elapsedSeconds)}`;
  if (inputTokens === 0 && outputTokens === 0 && unknownCalls > 0) return `Σ ? tokens${elapsed}`;
  return `Σ in ${formatTokens(inputTokens)} · out ${formatTokens(outputTokens)} tokens${elapsed}`;
}

/**
 * Collapsed turn line, stamped at creation time (static entries print once
 * and never re-render): summary plus the expand affordance.
 */
export function renderCollapsed(summary: string, hiddenLines: string[]): string {
  if (hiddenLines.length === 0) return summary;
  const count = hiddenLines
    .flatMap((line) => line.split('\n'))
    .filter((line) => line.trim().length > 0).length;
  return `${summary}\n… +${count} lines (ctrl+o 展开明细)`;
}
