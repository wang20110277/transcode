import { describe, expect, test } from 'bun:test';
import type { TodoItem } from '../agent/tools/session.js';
import { todoPanelView } from './todo-panel.js';
import { displayWidth } from './live-view.js';

describe('todoPanelView', () => {
  test('hidden when empty', () => {
    expect(todoPanelView([], 80)).toBeNull();
  });

  test('all-done collapses to one line', () => {
    const todos: TodoItem[] = [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'completed' },
      { content: 'c', status: 'completed' },
    ];
    const view = todoPanelView(todos, 80)!;
    expect(view.lines).toEqual(['✓ 任务 3/3 全部完成']);
    expect(view.allDone).toBe(true);
    expect(view.activeLine).toBeUndefined();
  });

  test('renders up to four items with marks', () => {
    const todos: TodoItem[] = [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'in_progress' },
      { content: 'c', status: 'pending' },
    ];
    const view = todoPanelView(todos, 80)!;
    expect(view.lines).toEqual(['▸ 任务 1/3 完成', '[x] 1. a', '[~] 2. b', '[ ] 3. c']);
    expect(view.activeLine).toBe(2);
    expect(view.allDone).toBe(false);
  });

  test('folds beyond four items but always shows the active step', () => {
    const todos: TodoItem[] = [
      { content: 's1', status: 'completed' },
      { content: 's2', status: 'pending' },
      { content: 's3', status: 'pending' },
      { content: 's4', status: 'pending' },
      { content: 's5-干活', status: 'in_progress' },
      { content: 's6', status: 'pending' },
    ];
    const view = todoPanelView(todos, 80)!;
    expect(view.lines).toEqual([
      '▸ 任务 1/6 完成',
      '[~] 5. s5-干活',
      '… 其余 5 项(✓1 ○4)',
    ]);
    expect(view.activeLine).toBe(1);
  });

  test('其余项全完成时不报 ○0(避免读成「0 项剩余」)', () => {
    const todos: TodoItem[] = [
      { content: 's1', status: 'completed' },
      { content: 's2', status: 'completed' },
      { content: 's3', status: 'completed' },
      { content: 's4', status: 'completed' },
      { content: 's5-干活', status: 'in_progress' },
    ];
    const view = todoPanelView(todos, 80)!;
    expect(view.lines).toEqual([
      '▸ 任务 4/5 完成',
      '[~] 5. s5-干活',
      '… 其余 4 项已完成',
    ]);
    expect(view.activeLine).toBe(1);
  });

  test('无进行中项、焦点为待办且其余全完成时同样不报 ○0', () => {
    const todos: TodoItem[] = [
      { content: 's1', status: 'completed' },
      { content: 's2', status: 'completed' },
      { content: 's3', status: 'completed' },
      { content: 's4', status: 'completed' },
      { content: 's5-下一步', status: 'pending' },
    ];
    const view = todoPanelView(todos, 80)!;
    expect(view.lines).toEqual([
      '▸ 任务 4/5 完成',
      '[ ] 5. s5-下一步',
      '… 其余 4 项已完成',
    ]);
    expect(view.activeLine).toBeUndefined();
  });

  test('clips long content to columns', () => {
    const todos: TodoItem[] = [
      { content: '很'.repeat(200), status: 'in_progress' },
      { content: 'x', status: 'pending' },
    ];
    const view = todoPanelView(todos, 80)!;
    for (const line of view.lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  test('collapses newline and tab in content to one visual row', () => {
    const todos: TodoItem[] = [
      { content: 'step A\nstep B\tcontinues', status: 'in_progress' },
      { content: 'x', status: 'pending' },
    ];
    const view = todoPanelView(todos, 80)!;
    // 高度不变量:一行一项——内容里的换行/制表符折叠成空格,不得拆行。
    expect(view.lines).toHaveLength(3);
    expect(view.lines[1]).toBe('[~] 1. step A step B continues');
    for (const line of view.lines) {
      expect(line).not.toMatch(/[\r\n\t]/);
    }
  });
});
