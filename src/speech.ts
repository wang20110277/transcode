/**
 * Speech announcements (TTS) for turn-end / permission notifications — the
 * audible sibling of src/notify.ts's terminal bell. Voice only ever sounds
 * when the bell rings: callers gate on notifyTurnEnd/notifyPermissionWait's
 * success, and the speak* helpers below re-check the config gates.
 *
 * Platform engines, all system-built-in (nothing to install):
 * - darwin:  `say`
 * - win32:   powershell.exe + System.Speech (SpeechSynthesizer), passed as
 *            -EncodedCommand (UTF-16LE base64) so arbitrary Chinese text and
 *            quotes never meet a shell or a command line
 * - others:  spd-say first, espeak as fallback (both absent → silence)
 *
 * Everything here is best-effort: detached + stdio:'ignore' + unref so the
 * speech never blocks or breaks the REPL/run, and every spawn error (ENOENT
 * included — it arrives async as an 'error' event, not a throw) just moves
 * to the next candidate or gives up silently.
 */
import { spawn } from 'node:child_process';
import type { NormalizedNotifications } from './config.js';

export interface SpeakCommand {
  command: string;
  args: string[];
}

/** The slice of ChildProcess speakText needs (kept minimal for fake-ability). */
export type SpeechChild = {
  on(event: 'error', listener: (error: Error) => void): unknown;
  unref(): void;
};

export type SpeechSpawn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore'; windowsHide: boolean },
) => SpeechChild;

/** Clamp spoken text: collapse all whitespace runs to one space, trim, and
 * cut at `max` CODE POINTS (Array.from — a naive slice would split surrogate
 * pairs and hand the engine half an emoji). The 200 default is a safety net
 * for pathological input (fallback first-line, a rambling model), NOT the
 * brevity mechanism — that lives in the summary prompt (sessions/store.ts). */
export function clampSpeech(text: string, max = 200): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

/** PowerShell single-quoted string literal: double the inner quotes. */
const psQuote = (s: string): string => `'${s.replaceAll("'", "''")}'`;

/** The System.Speech script spoken on Windows. SelectVoice is best-effort in
 * a try/catch: an unknown voice name falls back to the system default. */
const psScript = (text: string, speaker?: string): string => {
  const voice = speaker ? `try { $s.SelectVoice(${psQuote(speaker)}) } catch {} ` : '';
  return `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${voice}$s.Speak(${psQuote(text)})`;
};

/** Platform dispatch → ordered candidates (first that spawns wins). Text must
 * already be clamped. `--` guards engines (say/espeak) from reading a leading
 * `-` in the text as a flag; spd-say takes no voice flag, so a configured
 * speaker is ignored there. */
export function buildSpeakCommands(platform: NodeJS.Platform, text: string, speaker?: string): SpeakCommand[] {
  if (platform === 'darwin') {
    return [{ command: 'say', args: [...(speaker ? ['-v', speaker] : []), '--', text] }];
  }
  if (platform === 'win32') {
    const encoded = Buffer.from(psScript(text, speaker), 'utf16le').toString('base64');
    return [{ command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded] }];
  }
  return [
    { command: 'spd-say', args: [text] },
    { command: 'espeak', args: ['-v', speaker ?? 'zh', '--', text] },
  ];
}

/** Speak `text` (whitespace-collapsed, clamped to the 200-code-point safety
 * net) and return immediately. A spawn
 * error — most commonly ENOENT, delivered as an async 'error' event — moves
 * to the next candidate; an exhausted chain is silence, never a throw. */
export function speakText(
  text: string,
  speaker?: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: SpeechSpawn = realSpawn,
): void {
  const clamped = clampSpeech(text);
  if (!clamped) return;
  const candidates = buildSpeakCommands(platform, clamped, speaker);
  const tryAt = (index: number): void => {
    if (index >= candidates.length) return; // chain exhausted → silence
    const { command, args } = candidates[index]!;
    const child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {
      tryAt(index + 1);
    });
    child.unref();
  };
  tryAt(0);
}

const realSpawn: SpeechSpawn = (command, args, options) => spawn(command, args, options);

/** Shared gate for the speak* helpers: voice only sounds when notifications
 * as a whole are on AND the voice channel is on (off by default). */
const voiceOn = (settings: NormalizedNotifications): boolean =>
  settings.enabled && settings.voice.enabled;

/** Permission-wait announcement — exempt from minSeconds exactly like the
 * permission bell: "we need you" is not "we finished". */
export function speakPermissionWait(title: string, settings: NormalizedNotifications, spawnImpl?: SpeechSpawn): boolean {
  if (!voiceOn(settings)) return false;
  speak(clampSpeech(`需要您确认一下,${title}`), settings, spawnImpl);
  return true;
}

/** Turn-end success announcement: fixed prefix + the (prompt-kept-short)
 * summary. */
export function speakTurnDone(summary: string, settings: NormalizedNotifications, spawnImpl?: SpeechSpawn): boolean {
  if (!voiceOn(settings)) return false;
  speak(summary ? `任务完成。${summary}` : '任务完成', settings, spawnImpl);
  return true;
}

/** Turn-end failure announcement. */
export function speakTurnError(settings: NormalizedNotifications, spawnImpl?: SpeechSpawn): boolean {
  if (!voiceOn(settings)) return false;
  speak('任务出错', settings, spawnImpl);
  return true;
}

const speak = (text: string, settings: NormalizedNotifications, spawnImpl?: SpeechSpawn): void => {
  speakText(text, settings.voice.speaker, process.platform, spawnImpl);
};
