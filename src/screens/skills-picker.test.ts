import { describe, expect, test } from 'bun:test';
import { detailLines, flipPage, moveCursor, pageSlice } from './skills-picker.js';

const N = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('skills-picker 导航', () => {
  test('空列表与单条不崩', () => {
    expect(moveCursor({ cursor: 0, page: 0 }, 1, 0, 8)).toEqual({ cursor: 0, page: 0 });
    expect(moveCursor({ cursor: 0, page: 0 }, 1, 1, 8)).toEqual({ cursor: 0, page: 0 });
    expect(flipPage({ cursor: 0, page: 0 }, 1, 1, 8)).toEqual({ cursor: 0, page: 0 });
  });

  test('↓ 越页尾自动翻页并置顶;↑ 页首回上页尾', () => {
    const total = 10; const pageSize = 3;
    let s = { cursor: 2, page: 0 }; // 页0 尾
    s = moveCursor(s, 1, total, pageSize);
    expect(s).toEqual({ cursor: 3, page: 1 });
    let up = { cursor: 3, page: 1 }; // 页1 首
    up = moveCursor(up, -1, total, pageSize);
    expect(up).toEqual({ cursor: 2, page: 0 });
    // 最后一页 ↓ 回首页
    const wrap = moveCursor({ cursor: 9, page: 3 }, 1, total, pageSize);
    expect(wrap).toEqual({ cursor: 0, page: 0 });
  });

  test('←→ 翻页不丢光标(保持页内相对位,页尾夹取)', () => {
    const total = 10; const pageSize = 3;
    expect(flipPage({ cursor: 4, page: 1 }, 1, total, pageSize)).toEqual({ cursor: 7, page: 2 });
    expect(flipPage({ cursor: 7, page: 2 }, 1, total, pageSize)).toEqual({ cursor: 9, page: 3 });
    expect(flipPage({ cursor: 9, page: 3 }, 1, total, pageSize)).toEqual({ cursor: 0, page: 0 }); // 末页→环回
    expect(flipPage({ cursor: 7, page: 2 }, -1, total, pageSize)).toEqual({ cursor: 4, page: 1 });
  });

  test('pageSlice 切片与 pageSize=1', () => {
    expect(pageSlice(N(7), { cursor: 4, page: 1 }, 3).map((x) => x.item)).toEqual([3, 4, 5]);
    expect(pageSlice(N(2), { cursor: 1, page: 1 }, 1).map((x) => x.item)).toEqual([1]);
  });

  test('detailLines 字段行与预览', () => {
    const lines = detailLines(
      {
        name: 'ppt', displayName: 'PPT Master', description: 'makes slides',
        whenToUse: 'when 生成PPT', argumentHint: 'topic', userInvocable: true,
        modelInvocable: true, baseDir: '/sk/ppt', source: 'user',
      },
      ['# Body', 'line2'],
    );
    const joined = lines.join('\n');
    expect(joined).toContain('ppt');
    expect(joined).toContain('PPT Master');
    expect(joined).toContain('user');
    expect(joined).toContain('/sk/ppt');
    expect(joined).toContain('when 生成PPT');
    expect(joined).toContain('# Body');
  });
});

describe('canDeleteSkill 删除守卫', () => {
  test('bundled 拒删;被遮蔽不可删;user/project/compat 胜者可删', async () => {
    const { canDeleteSkill } = await import('./skills-picker.js');
    const base = {
      displayName: 'x', description: 'd', userInvocable: true,
      modelInvocable: true, baseDir: '/x', name: 'x',
    };
    expect(canDeleteSkill({ ...base, source: 'bundled' } as never)).toBe(false);
    expect(canDeleteSkill({ ...base, source: 'user', shadowedBy: undefined } as never)).toBe(true);
    expect(canDeleteSkill({ ...base, source: 'user', shadowedBy: 'y' } as never)).toBe(false);
    expect(canDeleteSkill({ ...base, source: 'compat' } as never)).toBe(true);
  });
});
