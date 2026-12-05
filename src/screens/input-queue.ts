/**
 * Busy-input queue semantics, extracted as a pure reducer so the REPL only
 * wires keys and rendering. Natural turn end (and the idle empty-Enter
 * resume) shift the head as the next submit; cancel and error freeze the
 * queue (nothing auto-fires); Esc at idle clears it.
 */

export interface QueueItem {
  text: string;
  /**
   * True when this dispatch's slash event was already recorded at its
   * ORIGINAL submit — the runChat busy-guard re-queue path (#61). The
   * replay re-enters handleSubmit's full chain and must not record it a
   * second time. The keydown busy-Enqueue leaves it false: that dispatch
   * has not been recorded yet, the replay is its only record.
   */
  slashCounted: boolean;
}

export type QueueAction =
  | { type: 'enqueue'; text: string; slashCounted?: boolean }
  | { type: 'turnEnded' }
  | { type: 'frozen' }
  | { type: 'submitNext' }
  | { type: 'clear' };

export interface QueueState {
  queue: QueueItem[];
  submit?: QueueItem;
}

export function reduceQueue(queue: QueueItem[], action: QueueAction): QueueState {
  switch (action.type) {
    case 'enqueue': {
      const text = action.text.trim();
      if (!text) return { queue };
      return {
        queue: [...queue, { text, slashCounted: action.slashCounted === true }],
      };
    }
    case 'turnEnded':
    case 'submitNext': {
      // Same-reference returns on empty/frozen are a CONTRACT: the useReducer
      // call site bails out of re-rendering on reference equality, keeping
      // idle Enter-presses from thrashing the queue commit.
      if (queue.length === 0) return { queue };
      return { queue: queue.slice(1), submit: queue[0] };
    }
    case 'frozen':
      // Frozen keeps the SAME reference: nothing shifted, nothing to render.
      return { queue };
    case 'clear':
      return { queue: [] };
  }
}

/**
 * The runChat busy-guard's marking decision (#61/#64): a re-queued DISPLAY
 * form is counted iff it is slash-shaped — every runChat call site sits
 * after handleSubmit's record gate in the same invocation, and slash
 * callers pass the recorded trimmed form as display. Named and pinned so
 * the three defense layers (this helper, the reducer flag contract, the
 * integration invariant) stay cross-linked in one place. The keydown
 * busy-Enqueue does NOT go through here — its dispatch is unrecorded and
 * must enqueue with slashCounted false.
 */
export function slashCountedForRequeue(queuedForm: string): boolean {
  return queuedForm.startsWith('/');
}

/**
 * Empty-Enter resumes the queue ONLY at the idle prompt: the apikey phases
 * have their own empty-Enter contract ("reuse the saved key"), and routing
 * their Enter to the queue would swallow a queued prompt as if it were a key.
 */
export function shouldResumeQueue(phase: string, raw: string, queueLength: number): boolean {
  return phase === 'idle' && !raw.trim() && queueLength > 0;
}
