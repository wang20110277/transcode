import { describe, expect, test } from 'bun:test';
import { parseDaysFlag, renderStatsReport } from './stats-report.js';
import type { SessionStats } from './sessions/stats.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 3600 * 1000;

function stats(over: Partial<SessionStats> & { cwd: string }): SessionStats {
  return {
    schema: 2,
    sessionId: over.sessionId ?? 'ses_x',
    title: over.title ?? 't',
    startedAt: NOW - DAY,
    endedAt: NOW - 1000,
    durationMs: 60_000,
    rounds: 1,
    coverage: 'full',
    tokens: { input: 100, output: 50, cacheRead: 10, unknownCalls: 1 },
    models: {
      'glmc:glm-5.3': { count: 2, input: 100, output: 50, cacheRead: 10 },
      // 零 token 模型(v2 网关未报)——#81 标签分支
      'glmc:no-usage': { count: 1, input: 0, output: 0, cacheRead: 0 },
    },
    tools: { bash: { count: 4, errors: 1, objects: ['rm'] } },
    permissions: {
      ask: 3,
      allowed: 2,
      denied: 1,
      alwaysAllowed: 0,
      alwaysDenied: 0,
      byTool: { bash: 3 },
      repeatAsks: [{ name: 'bash', object: 'rm -rf /tmp', count: 2 }],
    },
    skills: {},
    compactions: 1,
    ...over,
  };
}

describe('renderStatsReport', () => {
  test('#83 同 sessionId 双份(历史跨项目双写)只计最新一份', () => {
    const out = renderStatsReport(
      [
        // 出生项目 A 的旧份(endedAt 较早,轮次 5)
        { path: 'a/1.json', raw: stats({ cwd: '/proj/a', sessionId: 'ses_dup', endedAt: NOW - 5000, rounds: 5 }) },
        // 跨项目写下的较新份(endedAt 较晚,轮次 2)——唯一计数的一份
        { path: 'b/1.json', raw: stats({ cwd: '/proj/b', sessionId: 'ses_dup', endedAt: NOW - 1000, rounds: 2 }) },
        // 不同会话不受影响(轮次 9)
        { path: 'a/2.json', raw: stats({ cwd: '/proj/a', sessionId: 'ses_other', rounds: 9 }) },
      ],
      NOW,
      7,
    );
    expect(out).toContain('2 个会话');
    // 去重方向:计最新份——B 组轮次 2(不是旧份的 5),A 组只余 ses_other 的 9。
    expect(out).toContain('会话 1 · 轮次 2');
    expect(out).toContain('会话 1 · 轮次 9');
    expect(out).not.toContain('轮次 5');
  });

  test('两项目五节齐:概览/工具/权限+沉淀信号/压缩/模型', () => {
    const out = renderStatsReport(
      [
        { path: 'a/1.json', raw: stats({ cwd: '/proj/a', sessionId: 'ses_a' }) },
        {
          path: 'b/1.json',
          raw: stats({
            cwd: '/proj/b',
            sessionId: 'ses_b',
            tools: { read: { count: 2, errors: 0, objects: [] } },
            permissions: {
              ask: 0, allowed: 0, denied: 0, alwaysAllowed: 0, alwaysDenied: 0, byTool: {}, repeatAsks: [],
            },
            compactions: 0,
          }),
        },
      ],
      NOW,
      7,
    );
    expect(out).toContain('/proj/a');
    expect(out).toContain('/proj/b');
    expect(out).toContain('bash');          // 工具表
    expect(out).toContain('25.0%');         // 错误率 1/4
    expect(out).toContain('rm -rf /tmp');   // 沉淀信号
    expect(out).toContain('always');        // 沉淀提示语
    expect(out).toContain('glmc:glm-5.3');  // 模型分列
    expect(out).toContain('unknownCalls');
    // #81/#82 措辞钉:无 token 数据不得误标 v1;权限空态不称"本轮"
    expect(out).not.toContain('v1 计数');
    expect(out).not.toContain('本轮无交互');
  });

  test('窗口过滤:endedAt 恰在窗外的不进报表', () => {
    const inWindow = stats({ cwd: '/p', endedAt: NOW - 2 * DAY });
    const outOfWindow = stats({ cwd: '/p', sessionId: 'ses_old', endedAt: NOW - 8 * DAY });
    const out = renderStatsReport(
      [
        { path: '1.json', raw: inWindow },
        { path: '2.json', raw: outOfWindow },
      ],
      NOW,
      7,
    );
    expect(out).not.toContain('ses_old');
    // 只剩一个会话(概览行;压缩行的 "会话 1/1" 不计)
    expect(out.match(/会话 \d+ ·/g)).toHaveLength(1);
  });

  test('后台任务行:有则显示 个数/失败率/平均时长,缺 bgTasks 字段不显示', () => {
    const withBg = stats({
      cwd: '/p',
      sessionId: 'ses_bg',
      bgTasks: { count: 12, failures: 3, durationMs: 3_024_000 },
    });
    expect(renderStatsReport([{ path: 'a.json', raw: withBg }], NOW, 7))
      .toContain('后台任务: 12 个 · 失败 3 (25.0%) · 平均 4.2m');
    const without = stats({ cwd: '/p', sessionId: 'ses_nb' });   // 夹具本就无 bgTasks 字段
    expect(renderStatsReport([{ path: 'b.json', raw: without }], NOW, 7))
      .not.toContain('后台任务');
  });

  test('v1 文件混入:不崩、模型仅计数、无沉淀信号', () => {
    const v1 = { ...stats({ cwd: '/p' }), schema: 1, models: { 'old:model': 3 } };
    const out = renderStatsReport([{ path: '1.json', raw: v1 }], NOW, 7);
    expect(out).toContain('old:model');
    expect(out).toContain('无 token 数据:v1 或网关未报');
    expect(out).not.toContain('rm -rf /tmp');
    expect(out).not.toContain('always');
  });

  test('空集如实提示', () => {
    const out = renderStatsReport([], NOW, 7);
    expect(out).toContain('最近 7 天无会话记录');
  });

  test('同名模型混归因/未归因会话:token 行注明未归因会话数', () => {
    // v2 会话:模型带 token;v1 升级形态:同名模型仅计数、token 落在会话级
    const v1Upgraded = stats({
      cwd: '/p',
      sessionId: 'ses_v1',
      models: { 'glmc:glm-5.3': { count: 3, input: 0, output: 0, cacheRead: 0 } },
    });
    const out = renderStatsReport(
      [
        { path: '1.json', raw: stats({ cwd: '/p' }) },
        { path: '2.json', raw: v1Upgraded },
      ],
      NOW,
      7,
    );
    expect(out).toContain('glmc:glm-5.3 × 5');            // 计数合并 2+3
    expect(out).toContain('in 100 · out 50 · cache 10');   // token 只来自 v2 会话
    expect(out).toContain('另有 1 个会话未归因');            // 差口可见,不再静默
  });

  test('全部归因时模型行不出现未归因标注', () => {
    const out = renderStatsReport(
      [
        { path: '1.json', raw: stats({ cwd: '/p' }) },
        { path: '2.json', raw: stats({ cwd: '/p', sessionId: 'ses_y' }) },
      ],
      NOW,
      7,
    );
    expect(out).not.toContain('未归因');
  });
});

describe('parseDaysFlag', () => {
  test('缺省 7;正整数收;0/负/非数字 null', () => {
    expect(parseDaysFlag(undefined)).toBe(7);
    expect(parseDaysFlag('1')).toBe(1);
    expect(parseDaysFlag('30')).toBe(30);
    expect(parseDaysFlag('0')).toBeNull();
    expect(parseDaysFlag('-3')).toBeNull();
    expect(parseDaysFlag('x')).toBeNull();
  });
});
