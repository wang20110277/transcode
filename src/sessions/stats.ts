/** One observation inside a conversation; persisted on the session record. */
export type SessionEvent =
  | {
      type: 'usage';
      /** Model spec actually used for this call (routed role or session model). */
      model: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      ts: number;
    }
  | {
      type: 'toolCall';
      name: string;
      /** Classified object: bash first two words / file path / url hostname / pattern / role. */
      object?: string;
      error: boolean;
      durationMs: number;
      ts: number;
    }
  | {
      type: 'permission';
      name: string;
      decision: 'allowed' | 'denied' | 'alwaysAllowed' | 'alwaysDenied';
      ts: number;
    }
  | { type: 'slash'; name: string; ts: number }
  | { type: 'roundEnd'; durationMs: number; ts: number }
  | { type: 'compaction'; ts: number };
