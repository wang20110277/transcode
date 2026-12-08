/**
 * Elapsed-time formatting for the busy "generating" line.
 *
 * Carries into the next unit as the turn runs long, always showing two
 * units once past a minute so the line keeps ticking visibly:
 *   59 → "59s"   184 → "3m 4s"   3972 → "1h 6m"   97560 → "1d 3h"
 */
export function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
