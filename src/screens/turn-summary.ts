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

/** tok/s 显示:≥10 取整,<10 留一位小数。 */
function formatRate(tokensPerSecond: number): string {
  return tokensPerSecond >= 10 ? String(Math.round(tokensPerSecond)) : tokensPerSecond.toFixed(1);
}

/**
 * Local clock stamp for the round tail: 完成 YYYY-MM-DD HH:mm:ss. Local
 * time (the human reading the transcript thinks in local time); full date
 * so a /resume-replayed transcript stays unambiguous across months/years.
 */
export function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return `${date} ${time}`;
}

/**
 * Round token line from the round's usage events. Empty when the round had
 * no usage events at all (mock/no-model rounds); 'Σ ?' when the gateway
 * never supplied numbers (honest-missing, mirrors unknownCalls). With
 * elapsedSeconds the turn's wall clock rides along (耗时, carried into
 * minutes/hours/days by formatElapsed — same format as the live heartbeat);
 * completedAt stamps when the turn landed (完成 YYYY-MM-DD HH:mm:ss).
 * streamMs is the round's model-stream time (out ÷ streamMs → tok/s, the
 * generation speed tools/permission waits don't dilute); absent when no
 * call was timed or output is zero — honest-missing, like Σ ?.
 */
export function tokenLine(
  inputTokens: number,
  outputTokens: number,
  unknownCalls: number,
  totalUsageCalls: number,
  elapsedSeconds?: number,
  completedAt?: number,
  streamMs?: number,
): string {
  if (totalUsageCalls === 0) return '';
  const rate =
    outputTokens > 0 && streamMs !== undefined && streamMs > 0
      ? ` · ${formatRate(outputTokens / (streamMs / 1000))} tok/s`
      : '';
  const tail =
    (elapsedSeconds === undefined ? '' : ` · 耗时 ${formatElapsed(elapsedSeconds)}`) +
    (completedAt === undefined ? '' : ` · 完成 ${formatClock(completedAt)}`);
  if (inputTokens === 0 && outputTokens === 0 && unknownCalls > 0) return `Σ ? tokens${tail}`;
  return `Σ in ${formatTokens(inputTokens)} · out ${formatTokens(outputTokens)} tokens${rate}${tail}`;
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
