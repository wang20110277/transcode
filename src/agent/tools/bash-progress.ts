/**
 * Live progress plumbing for the bash tool (spec: docs/superpowers/specs/2026-11-30-bash-live-progress-design.md).
 *
 * normalizeTail applies terminal semantics to \r: a completed line shows the
 * segment after its last \r; an OPEN trailing line (no \n yet) that ends in
 * \r still displays its content (the \r only repositions the cursor for the
 * next overwrite), so that trailing \r is stripped first — brew/curl bars
 * stay visible mid-run instead of blanking the block's last line.
 *
 * createProgressEmitter throttles emission: a push past the interval emits
 * immediately (leading); otherwise one trailing timer carries the LATEST
 * tail. cancel() kills the timer and deadens the emitter (called on child
 * close so no progress lands after the tool result).
 */

/** \r 终端语义归一:完整行取最后 \r 之后的段;未闭合尾行先剥尾随 \r 再取段。 */
export function normalizeTail(raw: string): string {
  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  // The segment after a trailing \n is the empty open line — no special
  // case needed for it (already empty). Only a non-empty open trailing
  // line ending in \r gets the strip.
  if (!endsWithNewline && lines.length > 0 && lines[lines.length - 1]!.endsWith('\r')) {
    lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, -1);
  }
  return lines.map((line) => line.slice(line.lastIndexOf('\r') + 1)).join('\n');
}

export interface ProgressEmitter {
  /** 节流发射:满间隔即发(leading);不满则(重)排一个 trailing 携带最新值。 */
  push(tail: string): void;
  /** 清 trailing 计时器并置死,此后不再发射。 */
  cancel(): void;
}

/** intervalMs 生产恒 150;参数化供测试。 */
export function createProgressEmitter(
  emit: (tail: string) => void,
  intervalMs = 150,
): ProgressEmitter {
  let last = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dead = false;
  return {
    push(tail: string) {
      if (dead) return;
      const now = Date.now();
      if (now - last >= intervalMs) {
        last = now;
        emit(tail);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        last = Date.now();
        emit(tail);
      }, intervalMs - (now - last));
    },
    cancel() {
      dead = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
