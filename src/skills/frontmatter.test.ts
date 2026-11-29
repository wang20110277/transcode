import { describe, expect, test } from 'bun:test';
import { parseSkillFile } from './frontmatter.js';

describe('parseSkillFile', () => {
  test('普通标量与正文分离', () => {
    const raw = `---
name: my-skill
description: does things
---

# Body

content`;
    const parsed = parseSkillFile(raw);
    expect(parsed?.fields.name).toBe('my-skill');
    expect(parsed?.fields.description).toBe('does things');
    expect(parsed?.body).toContain('# Body');
    expect(parsed?.body).not.toContain('name:');
  });

  test('折叠块 > 多行拼单行(CJK 含空格规范)', () => {
    const raw = `---
name: ppt
description: >
  AI 驱动的多格式 SVG 生成系统。
  当用户要求"生成PPT"、"做PPT"
  或提到 ppt-master 时使用。
---

body`;
    const parsed = parseSkillFile(raw);
    expect(parsed?.fields.description).toBe(
      'AI 驱动的多格式 SVG 生成系统。 当用户要求"生成PPT"、"做PPT" 或提到 ppt-master 时使用。',
    );
  });

  test('字面块 | 保留换行', () => {
    const raw = `---
note: |
  line1
  line2
---

body`;
    const parsed = parseSkillFile(raw);
    expect(parsed?.fields.note).toBe('line1\nline2');
  });

  test('无 --- 返回 null;未知键保留由消费方忽略', () => {
    expect(parseSkillFile('just body')).toBeNull();
    const raw = `---
allowed-tools: bash, read_file
---

body`;
    expect(parseSkillFile(raw)?.fields['allowed-tools']).toBe('bash, read_file');
  });

  test('frontmatter 后空行归正文,值内冒号不破坏解析', () => {
    const raw = `---
description: key: with colon
---


body line`;
    const parsed = parseSkillFile(raw);
    expect(parsed?.fields.description).toBe('key: with colon');
    expect(parsed?.body.startsWith('\n')).toBe(true);
    expect(parsed?.body).toContain('body line');
  });
});
