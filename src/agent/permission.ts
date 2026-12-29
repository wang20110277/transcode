/**
 * Runtime-switchable permission mode, shared by the REPL and the ACP server.
 * Initialized from TRANSCODE_PERMISSION_MODE (default: auto); switchable at
 * runtime via /mode.
 *
 * - auto:     routine changes pass; risky calls require one-time approval (boot default)
 * - ask:      mutating tools prompt (read-only bash commands pass silently)
 * - plan:     read-only exploration; the agent is told to finish with a
 *             numbered implementation plan instead of changing anything
 *
 * `run` is non-interactive (no human to ask) and pins its own default
 * (plan, see run.ts); any unanswered permission request is refused.
 */
/** The only active modes, in Shift+Tab order. */
export const PERMISSION_MODES = ['auto', 'ask', 'plan'] as const;
export type PermissionMode = typeof PERMISSION_MODES[number];

/** Legacy read-only inputs must never fall back to the writable default. */
export function parsePermissionMode(value: string | undefined): PermissionMode | undefined {
  const lower = value?.trim().toLowerCase();
  if (lower === 'readonly') return 'plan';
  return PERMISSION_MODES.find(mode => mode === lower);
}

let currentMode: PermissionMode = parsePermissionMode(process.env.TRANSCODE_PERMISSION_MODE) ?? 'auto';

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

/** Shift+Tab cycling order: auto → ask → plan → auto. */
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
  applyMode(parsePermissionMode(process.env.TRANSCODE_PERMISSION_MODE) ?? 'auto');
}
