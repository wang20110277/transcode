import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bin = path.join(import.meta.dir, '..', 'bin', 'transcode.ts');

// Same isolation conventions as run.test.ts: every override dir is a fresh
// temp dir handed to the child through env, so a run never touches the
// developer's real ~/.transcode (config, sessions, stats, user memory).
const roots: string[] = [];

function spawnRun(args: string[], config: unknown, envExtra?: Record<string, string>) {
  const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cfg-')), 'c.json');
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-ses-'));
  const statsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-sta-'));
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-usr-'));
  roots.push(path.dirname(configPath), sessionsDir, statsDir, userDir);
  fs.writeFileSync(configPath, JSON.stringify(config));
  const env = {
    ...process.env,
    TRANSCODE_MOCK: '1',
    TRANSCODE_CONFIG_PATH: configPath,
    TRANSCODE_SESSIONS_DIR: sessionsDir,
    TRANSCODE_STATS_DIR: statsDir,
    TRANSCODE_USER_DIR: userDir,
    ...envExtra,
  };
  return spawnSync('bun', [bin, ...args], { env, encoding: 'utf8' });
}

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

describe('transcode run 子进程', () => {
  test('text 模式:stdout 恰为 mock 回复,exit 0;工具行进 stderr', () => {
    const proc = spawnRun(['run', '你好'], {});
    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe('[mock] 你好');
    expect(proc.stderr).not.toContain('⚙');   // 纯文本轮无工具行
  }, 30000);

  test('run 默认 plan，旧 readonly 参数归一为 plan，auto 必须显式传入', () => {
    for (const [args, expected] of [[[], 'plan'], [['--mode', 'readonly'], 'plan'], [['--mode', 'auto'], 'auto']] as const) {
      const proc = spawnRun(['run', '你好', '--format', 'json', ...args], {}, { TRANSCODE_PERMISSION_MODE: 'auto' });
      expect(proc.status).toBe(0);
      expect(JSON.parse(proc.stdout).mode).toBe(expected);
    }
  }, 30000);

  test('配置含 mcpServers:stderr 提示 v1 不接 MCP,继续执行', () => {
    const proc = spawnRun(['run', '你好'], { mcpServers: { demo: { command: 'demo' } } });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toContain('MCP servers are not available in run (v1); ignoring');
    expect(proc.stdout.trim()).toBe('[mock] 你好');
  }, 30000);

  test('--format json:flag 值不混入提示词,stdout 单 JSON 对象(带尾随换行)', () => {
    const proc = spawnRun(['run', '你好', '--format', 'json'], {});
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as { ok: boolean; reply: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.reply).toBe('[mock] 你好');   // 不是 "[mock] 你好 json"
    expect(proc.stdout.endsWith('\n')).toBe(true); // shell 提示符不接在 JSON 后面
  }, 30000);
});

describe('transcode stats CLI', () => {
  test('空数据如实提示,退出码 0', () => {
    const r = spawnRun(['stats'], {});
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('无会话记录');
  });

  test('--days 0 拒参:stderr 提示,退出码 1', () => {
    const r = spawnRun(['stats', '--days', '0'], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--days');
  });
});

describe('清账 #77:stats --days 缺值拒参', () => {
  test('有 flag 无值 → stderr 提示,退出码 1', () => {
    const r = spawnRun(['stats', '--days'], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--days');
  });
});

describe('stats --help:打印用法而非跑报表', () => {
  test('--help 与 -h 均 → stdout 用法、退出码 0、不产出报表', () => {
    for (const flag of ['--help', '-h']) {
      const r = spawnRun(['stats', flag], {});
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('Usage: transcode stats');
      expect(r.stdout).toContain('--days');
      expect(r.stdout).not.toContain('transcode stats ·');   // 不跑报表
    }
  }, 30000);
});

describe('transcode run 回合完成通知', () => {
  test('minSeconds 0:结束铃 run 完成 + BEL,写 stderr;stdout 纯文本不变', () => {
    const proc = spawnRun(['run', '你好'], { notifications: { minSeconds: 0 } });
    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe('[mock] 你好');
    expect(proc.stderr).toContain('run 完成 · 耗时 ');
    expect(proc.stderr).toContain('\x07');
    expect(proc.stderr).toContain('\x1b]9;');
  }, 30000);

  test('--format json:铃在 stderr,stdout 零控制字节且 JSON 可解析', () => {
    const proc = spawnRun(['run', '你好', '--format', 'json'], { notifications: { minSeconds: 0 } });
    expect(proc.status).toBe(0);
    expect(proc.stdout).not.toContain('\x07');
    expect(proc.stdout).not.toContain('\x1b]9;');
    const parsed = JSON.parse(proc.stdout) as { ok: boolean; reply: string };
    expect(parsed.ok).toBe(true);
    expect(proc.stderr).toContain('run 完成 · 耗时 ');
  }, 30000);

  test('默认 10s 阈值:mock 毫秒轮零铃字节', () => {
    const proc = spawnRun(['run', '你好'], {});
    expect(proc.status).toBe(0);
    expect(proc.stderr).not.toContain('\x07');
  }, 30000);

  test('清账 #87:notifications.enabled false——minSeconds 0 也不响,开关全链路生效', () => {
    const proc = spawnRun(['run', '你好'], { notifications: { enabled: false, minSeconds: 0 } });
    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe('[mock] 你好');
    expect(proc.stderr).not.toContain('\x07');
    expect(proc.stderr).not.toContain('\x1b]9;');
  }, 30000);
});

describe('清账 #85:run catch 路径错误铃', () => {
  test('saveSession 晚抛(会话目录被文件占位):exit 1,run 失败铃写 stderr', () => {
    // 触发面 = 积压 #85:轮次已完成、executeRun 尾部 saveSession 才抛。
    // sessions 根被 regular file 占位 → mkdirSync ENOTDIR → executeRun 拒绝
    // → cli.ts catch。走开场景下这声铃是唯一的失败信号。
    const occupiedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-occ-'));
    roots.push(occupiedRoot);
    const occupied = path.join(occupiedRoot, 'sessions');
    fs.writeFileSync(occupied, '');
    const proc = spawnRun(['run', '你好'], { notifications: { minSeconds: 0 } }, {
      TRANSCODE_SESSIONS_DIR: occupied,
    });
    expect(proc.status).toBe(1);
    expect(proc.stderr).toContain('error:');           // catch 落 error: <message>
    expect(proc.stderr).toContain('run 失败 · 耗时 ');  // 错误铃与成功铃同形
    expect(proc.stderr).toContain('\x1b]9;');
    expect(proc.stderr).toContain('\x07');
    expect(proc.stdout).not.toContain('[mock]');        // catch 路径不产正文
  }, 30000);
});

describe('清账 #99(审查 Important):run 小结辅助调用 best-effort', () => {
  test('voice 开 + --model custom 未配置:小结 createModel 抛不得改判成功 run', () => {
    // 触发面:executeRun 在 mock/注入模型路径下不自建 provider,而成功路
    // 的语音小结块调 createModel(result.model);--model custom 且未配置
    // 网关时它抛错。全局约束:播报 best-effort,绝不影响 run 主流程——
    // 已成功的 run 不得被追溯改判(不补失败铃、exit 不翻 1、JSON 不双行)。
    const proc = spawnRun(['run', '你好', '--format', 'json', '--model', 'custom'], {
      notifications: { minSeconds: 0, voice: { enabled: true } },
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).not.toContain('run 失败');      // 不补第二次(错误)铃
    expect(proc.stderr).not.toContain('error:');        // 不落 catch 的 error: 行
    const parsed = JSON.parse(proc.stdout) as { ok: boolean; reply: string };
    expect(parsed.ok).toBe(true);                        // 单一 JSON 行,可解析
    expect(parsed.reply).toBe('[mock] 你好');
  }, 30000);
});
