/**
 * Runtime-switchable permission mode, shared by the REPL and the ACP server.
 * Initialized from TRANSCODE_PERMISSION_MODE (default: auto); switchable at
 * runtime via /mode.
 *
 * - auto:     everything is allowed without prompting (boot default)
 * - readonly: mutating tools are denied; read-only commands still run
 * - ask:      mutating tools prompt (read-only bash commands pass silently)
 * - plan:     read-only like readonly, and the agent is told to finish with a
 *             numbered implementation plan instead of changing anything
 *
 * `run` is non-interactive (no human to ask) and pins its own default
 * (readonly, see run.ts); the loop's internal `ask` fallback stays defensive.
 */
export type PermissionMode = 'ask' | 'auto' | 'readonly' | 'plan';

/** In shift+tab order: execute (default), read, ask, then plan. */
export const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'readonly', 'ask', 'plan'];

function parseMode(value: string | undefined): PermissionMode {
  const lower = value?.toLowerCase();
  return PERMISSION_MODES.includes(lower as PermissionMode) ? (lower as PermissionMode) : 'auto';
}

let currentMode: PermissionMode = parseMode(process.env.TRANSCODE_PERMISSION_MODE);

type PermissionModeListener = (mode: PermissionMode) => void;
const listeners = new Set<PermissionModeListener>();

/** Notified on every mode change (the REPL's mode indicator subscribes). Returns an unsubscribe fn. */
export function subscribePermissionMode(listener: PermissionModeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function applyMode(mode: PermissionMode): void {
  currentMode = mode;
  for (const listener of listeners) listener(mode);
}

export function getPermissionMode(): PermissionMode {
  return currentMode;
}

/** Shift+Tab cycling order: auto → readonly → ask → plan → auto. */
export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const index = PERMISSION_MODES.indexOf(current);
  return PERMISSION_MODES[(index + 1) % PERMISSION_MODES.length]!;
}

export function setPermissionMode(mode: PermissionMode): void {
  if (!PERMISSION_MODES.includes(mode)) {
    throw new Error(`Unknown permission mode: ${mode}. Valid: ${PERMISSION_MODES.join(', ')}`);
  }
  applyMode(mode);
}

/** Re-reads the environment variable (used at startup and in tests). */
export function resetPermissionMode(): void {
  applyMode(parseMode(process.env.TRANSCODE_PERMISSION_MODE));
}
