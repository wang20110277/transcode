import { describe, expect, test } from 'bun:test';
import {
  buildSpeakCommands,
  clampSpeech,
  speakPermissionWait,
  speakText,
  speakTurnDone,
  speakTurnError,
  type SpeechChild,
  type SpeechSpawn,
} from './speech.js';
import type { NormalizedNotifications } from './config.js';

const settings = (enabled: boolean, voiceEnabled: boolean, speaker?: string): NormalizedNotifications => ({
  enabled,
  minSeconds: 10,
  voice: { enabled: voiceEnabled, ...(speaker !== undefined ? { speaker } : {}) },
});

/** Fake spawn: records every (command, args, options); commands named in
 * errorCommands emit an async 'error' (as ENOENT does), others stay silent. */
const fakeSpawn = (
  ...errorCommands: string[]
): { calls: Array<{ command: string; args: string[]; options: unknown }>; spawn: SpeechSpawn } => {
  const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const spawn: SpeechSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child: SpeechChild = {
      on: (_event, listener) => {
        if (errorCommands.includes(command)) queueMicrotask(() => listener(new Error('ENOENT')));
        return child;
      },
      unref: () => {},
    };
    return child;
  };
  return { calls, spawn };
};

describe('clampSpeech', () => {
  test('空白折叠为单空格,首尾 trim', () => {
    expect(clampSpeech('  a\n\tb  ')).toBe('a b');
    expect(clampSpeech('\r\nx\r\n')).toBe('x');
  });
  test('默认上限 200:常规长度不截,超长兜底截 200', () => {
    expect(clampSpeech('字'.repeat(60))).toBe('字'.repeat(60)); // 60 字不再是限制
    expect(clampSpeech('字'.repeat(300))).toHaveLength(200); // 兜底安全网
  });
  test('按码点截断:emoji 不劈半(UTF-16 双计)', () => {
    expect([...clampSpeech('😀'.repeat(60))]).toHaveLength(60); // 未超限全保留
    expect([...clampSpeech('😀'.repeat(300))]).toHaveLength(200); // 超限截到 200 码点,不劈半
  });
  test('max 参数覆盖默认', () => {
    expect(clampSpeech('abcdefgh', 3)).toBe('abc');
  });
});

describe('buildSpeakCommands', () => {
  test('darwin:say,文本前有 -- 防 flag 误判,speaker 映射 -v', () => {
    expect(buildSpeakCommands('darwin', '-x 说', 'Tingting'))
      .toEqual([{ command: 'say', args: ['-v', 'Tingting', '--', '-x 说'] }]);
    expect(buildSpeakCommands('darwin', '完成')).toEqual([{ command: 'say', args: ['--', '完成'] }]);
  });
  test('win32:powershell EncodedCommand,解码后含加倍的引号与 SelectVoice', () => {
    const [cmd] = buildSpeakCommands('win32', "it's", 'Huihui');
    expect(cmd).toBeDefined();
    expect(cmd!.command).toBe('powershell.exe');
    expect(cmd!.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(cmd!.args[3]!, 'base64').toString('utf16le');
    expect(script).toContain("SelectVoice('Huihui')");
    expect(script).toContain("Speak('it''s')");
    expect(script).toContain('Add-Type -AssemblyName System.Speech');
  });
  test('win32 无 speaker:script 不含 SelectVoice', () => {
    const [cmd] = buildSpeakCommands('win32', '任务完成');
    const script = Buffer.from(cmd!.args[3]!, 'base64').toString('utf16le');
    expect(script).not.toContain('SelectVoice');
    expect(script).toContain("Speak('任务完成')");
  });
  test('其余平台:候选链 spd-say → espeak(-v 缺省 zh,-- 在文本前)', () => {
    expect(buildSpeakCommands('linux', '完成')).toEqual([
      { command: 'spd-say', args: ['完成'] },
      { command: 'espeak', args: ['-v', 'zh', '--', '完成'] },
    ]);
    expect(buildSpeakCommands('linux', '完成', 'cmn')).toEqual([
      { command: 'spd-say', args: ['完成'] },
      { command: 'espeak', args: ['-v', 'cmn', '--', '完成'] },
    ]);
  });
});

describe('speakText', () => {
  test('options 带 detached/ignore/windowsHide,成功即 unref 不再推进', () => {
    const { calls, spawn } = fakeSpawn();
    speakText('你好', undefined, 'darwin', spawn);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('say');
    expect(calls[0]!.options).toEqual({ detached: true, stdio: 'ignore', windowsHide: true });
  });
  test('文本经 clampSpeech 再出站(换行/超长)', () => {
    const { calls, spawn } = fakeSpawn();
    speakText('  a\n b  ', undefined, 'darwin', spawn);
    expect(calls[0]!.args).toEqual(['--', 'a b']);
    speakText('字'.repeat(300), undefined, 'darwin', spawn);
    expect(calls[1]!.args).toEqual(['--', '字'.repeat(200)]);
  });
  test('spawn error(ENOENT)推进下一候选(linux 链),候选链尽则静默不抛', async () => {
    // fake:spd-say 触发 async error,espeak 正常 → 链推进到第二候选
    const advancing = fakeSpawn('spd-say');
    speakText('完成', undefined, 'linux', advancing.spawn);
    await null; // 冲刷 microtask:ENOENT 异步到达后链才推进
    expect(advancing.calls.map((c) => c.command)).toEqual(['spd-say', 'espeak']);
    // fake:全部命令都 error → 链尽,不抛
    const exhausted = fakeSpawn('spd-say', 'espeak');
    expect(() => speakText('完成', undefined, 'linux', exhausted.spawn)).not.toThrow();
    await null;
    await null; // 两跳:两个候选先后异步失败
    expect(exhausted.calls.map((c) => c.command)).toEqual(['spd-say', 'espeak']);
  });
  test('空文本直接返回,零 spawn', () => {
    const { calls, spawn } = fakeSpawn();
    speakText('   ', undefined, 'darwin', spawn);
    expect(calls).toHaveLength(0);
  });
});

describe('speak* 门禁与文案', () => {
  test('notifications.enabled=false 或 voice.enabled=false → false 且零 spawn', () => {
    for (const s of [settings(false, true), settings(true, false), settings(false, false)]) {
      const a = fakeSpawn();
      expect(speakPermissionWait('write: /tmp/x', s, a.spawn)).toBe(false);
      expect(speakTurnDone('小结', s, a.spawn)).toBe(false);
      expect(speakTurnError(s, a.spawn)).toBe(false);
      expect(a.calls).toHaveLength(0);
    }
  });
  test('双开 → true 且 darwin 出站文本正确(权限句/完成句/出错句)', () => {
    const s = settings(true, true);
    const a = fakeSpawn();
    expect(speakPermissionWait('write: /tmp/x', s, a.spawn)).toBe(true);
    expect(a.calls[0]!.args).toEqual(['--', '需要您确认一下,write: /tmp/x']);
    const b = fakeSpawn();
    expect(speakTurnDone('修复了登录超时', s, b.spawn)).toBe(true);
    expect(b.calls[0]!.args).toEqual(['--', '任务完成。修复了登录超时']);
    const c = fakeSpawn();
    expect(speakTurnError(s, c.spawn)).toBe(true);
    expect(c.calls[0]!.args).toEqual(['--', '任务出错']);
  });
  test('summary 为空 → 只念「任务完成」', () => {
    const a = fakeSpawn();
    expect(speakTurnDone('', settings(true, true), a.spawn)).toBe(true);
    expect(a.calls[0]!.args).toEqual(['--', '任务完成']);
  });
  test('speaker 从 settings.voice.speaker 透传(darwin -v)', () => {
    const a = fakeSpawn();
    speakTurnError(settings(true, true, 'Tingting'), a.spawn);
    expect(a.calls[0]!.args).toEqual(['-v', 'Tingting', '--', '任务出错']);
  });
  test('权限长标题超长兜底截 200', () => {
    const a = fakeSpawn();
    speakPermissionWait(`${'权'.repeat(300)}`, settings(true, true), a.spawn);
    expect(a.calls[0]!.args[1]).toHaveLength(200);
  });
});
