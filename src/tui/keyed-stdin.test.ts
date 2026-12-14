import { describe, expect, test } from 'bun:test';
import { KeyedStdin, splitKeys } from './keyed-stdin.js';

describe('splitKeys', () => {
  test('纯文本逐字符成键,\\r 单独成键(提交不被吞)', () => {
    expect(splitKeys('ab\r')).toEqual(['a', 'b', '\r']);
    expect(splitKeys('你好\r')).toEqual(['你', '好', '\r']);
  });

  test('ESC 序列整体成键,尾部粘连的普通字符与回车不得被吞', () => {
    expect(splitKeys('\x1b[Ax\r')).toEqual(['\x1b[A', 'x', '\r']);
    expect(splitKeys('\x1bOP\r')).toEqual(['\x1bOP', '\r']);
    expect(splitKeys('\x1b[3~q')).toEqual(['\x1b[3~', 'q']);
  });

  test('孤立 ESC 与 ESC+单字符', () => {
    expect(splitKeys('\x1b')).toEqual(['\x1b']);
    expect(splitKeys('\x1ba')).toEqual(['\x1ba']); // Alt+a 语义,整体成键
  });

  test('DEL(\\x7f,Mac 退格键)归一化为 \\b:Ink 把 0x7f 命名为 delete,与 fn+delete 无法区分', () => {
    // Ink 的 parse-keypress 把 \x7f 和 \x1b[3~ 都叫 'delete',而 \b 才是
    // 'backspace' —— 退格与前向删除在 useInput 层面只能靠这里的归一化区分。
    expect(splitKeys('\x7f')).toEqual(['\b']);
    expect(splitKeys('\x1b\x7f')).toEqual(['\x1b\b']); // Alt+Backspace
    expect(splitKeys('a\x7fb')).toEqual(['a', '\b', 'b']);
  });
});

describe('KeyedStdin — bracketed paste 事件', () => {
  /** 最小假 stdin:捕获 data 监听器即可驱动 KeyedStdin。 */
  function fakeStdin() {
    let onData: ((chunk: string) => void) | null = null;
    return {
      on: (_ev: string, cb: (chunk: string) => void) => {
        if (_ev === 'data') onData = cb;
      },
      setEncoding: () => {},
      setRawMode: () => {},
      pause: () => {},
      emitData(chunk: string) {
        onData?.(chunk);
      },
    };
  }

  test('粘贴文本整体作为一次 paste 事件,内部 \\r 不进按键队列', () => {
    const stdin = fakeStdin();
    const ks = new KeyedStdin(stdin as never);
    const pastes: string[] = [];
    const keys: string[] = [];
    ks.on('paste', (text: string) => pastes.push(text));
    ks.on('readable', () => {
      for (let k = ks.read(); k !== null; k = ks.read()) keys.push(k);
    });
    stdin.emitData('\x1b[200~第一行\r第二行\x1b[201~hi\r');
    expect(pastes).toEqual(['第一行\n第二行']);
    expect(keys).toEqual(['h', 'i', '\r']);
  });

  test('不支持 bracketed paste 的终端(无标记)单行输入行为不变', () => {
    const stdin = fakeStdin();
    const ks = new KeyedStdin(stdin as never);
    const pastes: string[] = [];
    const keys: string[] = [];
    ks.on('paste', (text: string) => pastes.push(text));
    ks.on('readable', () => {
      for (let k = ks.read(); k !== null; k = ks.read()) keys.push(k);
    });
    stdin.emitData('hi\r');
    expect(pastes).toEqual([]);
    expect(keys).toEqual(['h', 'i', '\r']);
  });

  test('无标记终端的多行粘贴(conhost)经启发式发 paste 事件,不逐行成 Enter', () => {
    const stdin = fakeStdin();
    const ks = new KeyedStdin(stdin as never);
    const pastes: string[] = [];
    const keys: string[] = [];
    ks.on('paste', (text: string) => pastes.push(text));
    ks.on('readable', () => {
      for (let k = ks.read(); k !== null; k = ks.read()) keys.push(k);
    });
    stdin.emitData('第一行\r第二行\r第三行');
    expect(pastes).toEqual(['第一行\n第二行\n第三行']);
    expect(keys).toEqual([]);
  });
});

describe('KeyedStdin — 信号致死路径的终端复位(#55)', () => {
  // 真实信号冒烟:子进程开启 2004 后被 SIGTERM/SIGHUP 杀死,退出字节里
  // 必须仍有 \x1b[?2004l——process.on('exit') 在信号致死时不运行,包裹
  // shell 会带着粘贴模式残留、后续输入全是裸 200~/201~ 标记。
  // 覆盖注记:线上 CLI 以编译产物跑在 node 下,本冒烟跑在 bun;catch→
  // 复位→撤监听→重升的模式已在两运行时下实证等价(TERM→143/HUP→129/
  // INT→130,signalCode 为信号本身),此处钉住的是 bun 侧的持续回归。
  const spawnAndKill = async (
    signal: NodeJS.Signals,
  ): Promise<{ out: string; code: number | null; signalCode: string | null }> => {
    const script = `
import { KeyedStdin } from ${JSON.stringify(import.meta.dir + '/keyed-stdin.ts')};
Object.defineProperty(process.stdout, 'isTTY', { value: true });
new KeyedStdin(process.stdin);
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);
`;
    const proc = Bun.spawn(['bun', '-e', script], {
      stdout: 'pipe',
      stderr: 'pipe', // #66: 捕获进失败消息,排障不再只看到空 stdout
      stdin: 'ignore',
    });
    // 立即开始排干 stderr(不读会塞满管道);失败时才消费。
    const stderrText = new Response(proc.stderr).text().catch(() => ''); // 流错误不留未处理拒绝
    const reader = proc.stdout!.getReader();
    const decoder = new TextDecoder();
    let out = '';
    // 增量读:先攒到 READY(证明 2004h 已写出、子进程活着),再杀,再排干到 EOF。
    const deadline = Date.now() + 8000;
    while (!out.includes('READY')) {
      if (Date.now() > deadline) {
        throw new Error(`no READY before timeout; out=${JSON.stringify(out)} stderr=${JSON.stringify((await stderrText).slice(0, 300))}`);
      }
      const { done, value } = await reader.read();
      if (done) {
        throw new Error(
          `child died before READY; out=${JSON.stringify(out)} stderr=${JSON.stringify((await stderrText).slice(0, 300))}`,
        );
      }
      out += decoder.decode(value, { stream: true });
    }
    proc.kill(signal);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    const code = await proc.exited;
    return { out, code, signalCode: proc.signalCode ?? null };
  };

  test('SIGTERM 致死后仍写出 2004l,且死因仍是信号本身', async () => {
    const { out, code, signalCode } = await spawnAndKill('SIGTERM');
    expect(out).toContain('\x1b[?2004h');
    expect(out).toContain('\x1b[?2004l');
    // 重升而非 process.exit:退出状态保留信号语义(评审 Important)。
    expect(code === null || code === 143 || signalCode === 'SIGTERM').toBe(true);
  }, 15000);

  test('SIGHUP 致死后仍写出 2004l,且死因仍是信号本身', async () => {
    const { out, code, signalCode } = await spawnAndKill('SIGHUP');
    expect(out).toContain('\x1b[?2004h');
    expect(out).toContain('\x1b[?2004l');
    expect(code === null || code === 129 || signalCode === 'SIGHUP').toBe(true);
  }, 15000);

  test('SIGINT(外部 kill -INT)致死后仍写出 2004l', async () => {
    const { out, code, signalCode } = await spawnAndKill('SIGINT');
    expect(out).toContain('\x1b[?2004h');
    expect(out).toContain('\x1b[?2004l');
    expect(code === null || code === 130 || signalCode === 'SIGINT').toBe(true);
  }, 15000);
});
