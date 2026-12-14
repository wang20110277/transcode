import { EventEmitter } from 'node:events';
import { ChunkParser, type ChunkEvent } from './chunk-parser.js';

// splitKeys lives in chunk-parser now (the parser owns key-splitting);
// re-exported here because the module's tests and callers import it from
// this path.
export { splitKeys } from './chunk-parser.js';

/**
 * Ink reads stdin in paused mode ('readable' event + read() loop) and
 * treats each chunk as a single keypress. Burst input (paste, terminal
 * multiplexer send-keys, fast typing coalesced by the runtime) therefore
 * arrives glued — e.g. "help\r" — and keys like Enter/Escape silently
 * stop working. Bun's stdin layer makes this worse by merging even
 * time-separated writes into one chunk.
 *
 * This proxy reads the real stdin in flowing mode, runs every chunk
 * through ChunkParser (discrete keys; bracketed-paste payloads as
 * 'paste' events), and hands keys to Ink ONE PER read() call — chunk
 * coalescing is impossible on any runtime, while pasted multi-line text
 * stays one payload instead of one Enter per line.
 *
 * Implements exactly the subset of the stdin API Ink uses:
 * addListener/removeListener('readable'), read(), setEncoding(),
 * setRawMode(), ref(), unref(), isTTY.
 */
export class KeyedStdin extends EventEmitter {
  readonly isTTY = true;
  private queue: string[] = [];
  private readonly parser = new ChunkParser();
  private pasteMarkersOn = false;
  private readonly realStdin: NodeJS.ReadStream & {
    setRawMode(mode: boolean): unknown;
  };

  constructor(realStdin: NodeJS.ReadStream & { setRawMode(mode: boolean): unknown }) {
    super();
    this.realStdin = realStdin;
    realStdin.setEncoding('utf8');
    realStdin.on('data', (chunk: string) => {
      for (const event of this.parser.feed(chunk)) this.dispatch(event);
    });
    // Ask the terminal for bracketed-paste markers (DECSET 2004). A
    // terminal that ignores it (Windows conhost) sends plain keystrokes;
    // multi-line pastes there are rescued by ChunkParser's bare-paste
    // heuristic instead.
    if (process.stdout.isTTY) {
      process.stdout.write('\x1b[?2004h');
      this.pasteMarkersOn = true;
      // Restore on exit, or the wrapping shell gets raw 200~/201~ markers
      // around everything pasted into it after we leave.
      const restore = () => {
        if (this.pasteMarkersOn) process.stdout.write('\x1b[?2004l');
      };
      process.on('exit', restore);
      // #55: 'exit' handlers never run when the process is killed by a
      // signal's default disposition (SIGTERM/SIGHUP/external kill -INT,
      // and SIGQUIT — ctrl+\ in a cooked-mode window) — the terminal kept
      // paste mode after we left. Catch, restore, then RE-RAISE with the
      // handler removed so the process still dies with the signal's own
      // exit status (143 for TERM etc.), not a clean 0. The restore write
      // is guarded: on a genuine SIGHUP the pty is already gone and a
      // throw would change the death cause to an uncaught exception —
      // re-raise runs in finally regardless.
      for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT'] as const) {
        const rethrow = () => {
          try {
            restore();
          } finally {
            process.removeListener(signal, rethrow);
            process.kill(process.pid, signal);
          }
        };
        process.on(signal, rethrow);
      }
    }
  }

  private dispatch(event: ChunkEvent): void {
    if (event.type === 'paste') {
      // Not a key: newlines in the payload must never reach Ink as Enter.
      this.emit('paste', event.text);
      return;
    }
    for (const key of event.keys) this.pushKey(key);
  }

  setEncoding(_encoding: string): void {
    // Chunks pushed in the constructor are already strings.
  }

  setRawMode(mode: boolean): void {
    this.realStdin.setRawMode(mode);
  }

  ref(): void {
    // Real stdin stays ref'd for the lifetime of the process.
  }

  /**
   * Ink calls unref() when the last raw-mode consumer unmounts. The
   * flowing-mode listener on the real stdin keeps the event loop alive,
   * so it must be parked here or the process never exits after `exit`.
   */
  unref(): void {
    this.realStdin.pause();
  }

  /** Always returns at most one keystroke — never a merged chunk. */
  read(): string | null {
    return this.queue.shift() ?? null;
  }

  pushKey(key: string): void {
    this.queue.push(key);
    // Emit synchronously — every 'readable' sees exactly one queued key,
    // and there is no scheduling window in which listeners can change.
    this.emit('readable');
  }
}

export function createKeyedStdin(): NodeJS.ReadStream {
  const proxy = new KeyedStdin(
    process.stdin as NodeJS.ReadStream & { setRawMode(mode: boolean): unknown },
  );
  return proxy as unknown as NodeJS.ReadStream;
}
