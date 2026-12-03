# REPL 大段粘贴 token 化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 超阈值粘贴在输入框与全部回显里只出现一个紧凑 token,模型照常收到全文。

**Architecture:** 纯模块 `paste-token.ts`(阈值判定、token 格式、提交时展开)+ REPL 三处接线(粘贴入口、提交展开、队列存 token 形)。内容表用 `useRef<Map>`,提交即消费;`runChat(text, display)` 双轨复用 `/skill` 的 I4 先例。

**Tech Stack:** Bun + Ink(现有),`bun:test`,零新依赖。

**Spec:** `docs/superpowers/specs/2026-12-03-paste-token-design.md`

## Global Constraints

- Token 格式精确为 `[Pasted text #N +M lines]`(M>0;单行为 `[Pasted text #N]`),M 记换行数。ASCII,不本地化。
- 阈值唯一来源 `paste-token.ts`:`blob.length > 800` 或 换行数 `> 2`;阈值以下维持 0.22.6 原样插入。
- id 会话内单调自增,消费后不复用;展开按匹配偏移倒序拼接、单趟不递归。
- `bun test` 全量绿(全离线,无真实网关);不新增依赖。
- 版本 0.23.0(新增功能 → minor);CHANGELOG 必进,显示行为变化加粗标注;注释/文档不写参考来源措辞。
- 发版停在 reviewer 门禁前(审查 → 修复 → 发版,不 npm publish)。

## Review Focus

1. **展开不递归**:存储内容里含形似 token 的字串,不得二次展开 — Task 1 测试钉住。
2. **多 token 偏移**:一次提交含多个 token 且夹带普通文本,倒序拼接不破坏前偏移 — Task 1 测试钉住。
3. **改坏/未知 id**:退格改坏的 token、孤儿 id 原样发送,不炸不吞 — Task 1 测试钉住。
4. **队列往返**:忙时入队显示 token 形(0.22.5 预览不退回墙),移出发送时模型收全文 — Task 3 手测冒烟(`TRANSCODE_MOCK=1`)。
5. **apikey 相位**:粘贴的全文要传给 `handleApiKey`(阈值下现实不可达,接线须正确)— Task 3 代码步骤钉住。

---

### Task 1: paste-token.ts 纯模块

**Files:**
- Create: `src/screens/paste-token.ts`
- Create: `src/screens/paste-token.test.ts`

**Interfaces:**
- Consumes: `insertTextAtCursor(text, cursor, blob)` from `src/screens/input-edit.ts`(已有)。
- Produces(Task 2/3 依赖的精确签名):
  - `export const PASTE_CHAR_THRESHOLD = 800`
  - `export const PASTE_LINE_THRESHOLD = 2`
  - `export function tokenizePaste(blob: string, id: number): { token: string; content: string } | null` — null = 阈值以下
  - `export function parsePasteTokens(text: string): Array<{ id: number; start: number; end: number }>`
  - `export function expandPasteTokens(text: string, contents: Map<number, string>): { text: string; consumed: number[] }`
  - `export function applyPaste(blob: string, text: string, cursor: number, nextId: number): { text: string; cursor: number; stored: { id: number; content: string } | null }`

- [ ] **Step 1: 写失败测试** `src/screens/paste-token.test.ts`

```ts
import { describe, expect, test } from 'bun:test';
import {
  PASTE_CHAR_THRESHOLD, PASTE_LINE_THRESHOLD,
  tokenizePaste, parsePasteTokens, expandPasteTokens, applyPaste,
} from './paste-token.js';

describe('tokenizePaste', () => {
  test('阈值以下返回 null(≤3 行小段原样进框)', () => {
    expect(PASTE_CHAR_THRESHOLD).toBe(800);
    expect(PASTE_LINE_THRESHOLD).toBe(2);
    expect(tokenizePaste('a\nb\nc', 1)).toBeNull(); // 2 换行
    expect(tokenizePaste('短文本', 1)).toBeNull();
  });
  test('换行 >2 触发;+N 记换行数;content 为原文', () => {
    const r = tokenizePaste('a\nb\nc\nd', 7); // 3 换行
    expect(r?.token).toBe('[Pasted text #7 +3 lines]');
    expect(r?.content).toBe('a\nb\nc\nd');
  });
  test('单行超 800 字符触发,无行数后缀', () => {
    expect(tokenizePaste('x'.repeat(800), 1)).toBeNull();
    expect(tokenizePaste('x'.repeat(801), 3)?.token).toBe('[Pasted text #3]');
  });
});

describe('parsePasteTokens', () => {
  test('匹配两种形态并报偏移', () => {
    const ms = parsePasteTokens('a [Pasted text #3] b [Pasted text #12 +5 lines] c');
    expect(ms.map(m => m.id)).toEqual([3, 12]);
    expect(ms[0]!.start).toBe(2);
    expect(ms[0]!.end).toBe(18);
  });
});

describe('expandPasteTokens', () => {
  test('单 token 展开 + consumed', () => {
    const contents = new Map([[1, 'FULL\nCONTENT']]);
    const r = expandPasteTokens('看这个 [Pasted text #1 +1 lines] 谢谢', contents);
    expect(r.text).toBe('看这个 FULL\nCONTENT 谢谢');
    expect(r.consumed).toEqual([1]);
  });
  test('多 token 倒序拼接,文本夹中间', () => {
    const contents = new Map([[1, 'A'], [2, 'B']]);
    const r = expandPasteTokens('x [Pasted text #1] y [Pasted text #2 +9 lines] z', contents);
    expect(r.text).toBe('x A y B z');
    expect(r.consumed).toEqual([1, 2]);
  });
  test('未知 id 原样保留,不进 consumed', () => {
    const r = expandPasteTokens('[Pasted text #9 +2 lines]', new Map());
    expect(r.text).toBe('[Pasted text #9 +2 lines]');
    expect(r.consumed).toEqual([]);
  });
  test('不递归:内容含形似 token 的字串只当文本', () => {
    const contents = new Map([[1, 'pre [Pasted text #2 +0 lines] post']]);
    const r = expandPasteTokens('[Pasted text #1]', contents);
    expect(r.text).toBe('pre [Pasted text #2 +0 lines] post');
  });
  test('残缺 token(退格改坏)原样保留', () => {
    const contents = new Map([[1, 'FULL']]);
    const r = expandPasteTokens('[Pasted text #1 +2 line', contents);
    expect(r.text).toBe('[Pasted text #1 +2 line');
    expect(r.consumed).toEqual([]);
  });
  test('无 token 时原样返回,consumed 为空', () => {
    const r = expandPasteTokens('普通消息', new Map());
    expect(r.text).toBe('普通消息');
    expect(r.consumed).toEqual([]);
  });
});

describe('applyPaste', () => {
  test('大段粘贴:框内得 token,全文进 stored,光标在插入尾部', () => {
    const blob = 'l1\nl2\nl3\nl4';
    const r = applyPaste(blob, '前缀 ', 3, 1);
    expect(r.text).toBe('前缀 [Pasted text #1 +3 lines]');
    expect(r.cursor).toBe(r.text.length);
    expect(r.stored).toEqual({ id: 1, content: blob });
  });
  test('小段粘贴:原样插入,stored 为 null,id 不消耗', () => {
    const r = applyPaste('a\nb', 'x', 1, 5);
    expect(r.text).toBe('xa\nb');
    expect(r.stored).toBeNull();
  });
  test('空 blob:不变更', () => {
    const r = applyPaste('', 'x', 1, 1);
    expect(r.text).toBe('x');
    expect(r.stored).toBeNull();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/screens/paste-token.test.ts`
Expected: FAIL — Cannot find module './paste-token.js'

- [ ] **Step 3: 实现 `src/screens/paste-token.ts`**

- `tokenizePaste`:换行数 = `(blob.match(/\n/g) ?? []).length`;`blob.length > 800 || newlines > 2` 才命中;token 后缀仅当 newlines > 0。content 恒为 blob 原文(不净化,维持 0.22.6)。
- `parsePasteTokens`:`/\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g` + matchAll;start/end 为匹配区间。
- `expandPasteTokens`:按 parse 结果**倒序**遍历,`contents.has(id)` 才替换;consumed 按出现顺序收集;只扫原始 text 一趟,替换产物不再解析。
- `applyPaste`:`const stored = tokenizePaste(blob, nextId)`,调用 `insertTextAtCursor(text, cursor, stored ? stored.token : blob)`,返回带 `stored ? { id: nextId, content: stored.content } : null`。
- 模块头注释一段:意图(墙→token)、阈值来源、"token 是普通文本,改坏按普通文本发送"。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/screens/paste-token.test.ts`
Expected: PASS(全部)

- [ ] **Step 5: Commit**

```bash
git add src/screens/paste-token.ts src/screens/paste-token.test.ts
git commit -m "feat(repl): paste-token 纯模块 — 阈值判定/展开/应用粘贴"
```

---

### Task 2: 粘贴入口接线

**Files:**
- Modify: `src/screens/REPL.tsx`(refs 与 onPaste,~:2574-2586;ref 声明放 inputRef/inputCursorRef 一排)

**Interfaces:**
- Consumes: `applyPaste(blob, text, cursor, nextId)`(Task 1)。
- Produces: `pasteContentsRef: MutableRefObject<Map<number, string>>`、`pasteIdRef: MutableRefObject<number>`(Task 3 依赖,名字精确)。

- [ ] **Step 1: 加两个 ref**

在 inputRef/inputCursorRef 声明旁:

```ts
// Paste tokenization: id→全文内容表(ref 足矣——无渲染依赖,零重画);
// 提交时展开消费掉的 id 随即删除,计数器不复用。
const pasteIdRef = useRef(1);
const pasteContentsRef = useRef(new Map<number, string>());
```

- [ ] **Step 2: onPaste 分支改用 applyPaste**

`PASTE_INSERT_PHASES` 相位闸(:2580)不动;闸后的插入改为:

```ts
const applied = applyPaste(text, inputRef.current, inputCursorRef.current, pasteIdRef.current);
if (applied.stored) {
  pasteContentsRef.current.set(applied.stored.id, applied.stored.content);
  pasteIdRef.current++;
}
commitInput(applied.text, applied.cursor);
dragFlush();
```

onPaste 头注释(:2559-2564)补两句:超阈值粘贴只插 token,全文进内容表,提交时展开(见 paste-token.ts)。

- [ ] **Step 3: 全量回归**

Run: `bun test`
Expected: PASS(既有全部 + Task 1)

- [ ] **Step 4: 真机冒烟(手动,Mac 终端)**

粘贴 4+ 行文本 → 框内只见 `[Pasted text #1 +N lines]`;粘贴 2 行文本 → 原样进框;斜杠弹窗打开时粘贴 → 丢弃(闸不破)。冒烟通过后可删临时粘贴源,不留脚本。

- [ ] **Step 5: Commit**

```bash
git add src/screens/REPL.tsx
git commit -m "feat(repl): 粘贴入口走 applyPaste — 大段粘贴框内只见 token"
```

---

### Task 3: 提交展开 + 队列存 token 形

**Files:**
- Modify: `src/screens/REPL.tsx:1471-1472`(handleSubmit 展开)、`REPL.tsx:1901-1905`(自由文本分支)、`REPL.tsx:966-969`(runChat 忙时入队)

**Interfaces:**
- Consumes: `expandPasteTokens`(Task 1)、`pasteContentsRef`/`pasteIdRef`(Task 2)。
- Produces: 无新接口;队列(`string[]`)继续存 token 形是后续所有行为的隐含契约。

- [ ] **Step 1: handleSubmit 顶部展开(单一展开点)**

`resolveSubmitInput` 判空之后(`if (trimmed === null) return;` 后)插入:

```ts
// 单一展开点:直接提交与队列移出都经 handleSubmit,token 在此展开、
// 随即消费(trimmed 保持 token 形作为显示形态)。
const pasteExpansion = expandPasteTokens(trimmed, pasteContentsRef.current);
for (const id of pasteExpansion.consumed) pasteContentsRef.current.delete(id);
```

apikey 分支的 `handleApiKey(trimmed)` 改传 `pasteExpansion.text`(相位内粘贴的全文传递,Review Focus #5)。命令/技能分支(:1826-1855)不动——行内 token 不展开,记为已知边界。

- [ ] **Step 2: 自由文本分支传双轨**

`REPL.tsx:1904` `await runChat(trimmed)` → `await runChat(pasteExpansion.text, trimmed)`。

- [ ] **Step 3: 忙时入队存 token 形**

`runChat` 的忙时分支(:966-969)`applyQueue({ type: 'enqueue', text })` → `text: display ?? text`。队列预览(0.22.5 queuePreview)对 token 天然单行,无改动。

- [ ] **Step 4: 全量回归**

Run: `bun test`
Expected: PASS

- [ ] **Step 5: 队列往返冒烟(`TRANSCODE_MOCK=1`,手动)**

粘贴大段 → 生成中再粘贴大段并入队(预览单行 token)→ 等轮次结束自动发出 → 查会话文件(`~/.transcode/sessions/…` 该轮 HumanMessage)含**全文**而非 token;回显里该轮显示 token 形。

- [ ] **Step 6: Commit**

```bash
git add src/screens/REPL.tsx
git commit -m "feat(repl): 提交时展开粘贴 token,队列存 token 形"
```

---

### Task 4: 版本、CHANGELOG、发版文档

**Files:**
- Modify: `package.json`(version 0.23.0)、`src/version.ts`(同步生成)、`CHANGELOG.md`(新条目)、`docs/superpowers/specs/2026-12-03-paste-token-design.md`(状态行)、`docs/windows-checklist.md`(REPL 交互面加一行)

- [ ] **Step 1: 版本 0.23.0**

`package.json` version → `0.23.0`,然后 `bun scripts/sync-version.ts`(npm version 钩子,package.json → src/version.ts 方向,已含 git add)。核对 `src/version.ts` 为 0.23.0。

- [ ] **Step 2: CHANGELOG 条目**

`## [0.23.0] - 2026-12-03`,`### 新增`,一段把机制写全:超阈值(>800 字符或换行 >2)的粘贴框内只插 `[Pasted text #N +M lines]`,全文存会话内内容表,提交时展开给模型;echo、忙时回显、队列预览、会话标题都显示 token 形;id 消费后不复用。**变更** 加粗标注:大段粘贴的界面显示形态从"整段"变为"一个 token"(发给模型的内容不变)。已知边界如实列出:slash 命令行内 token 不展开;退格改坏的 token 按普通文本发送;`/resume` 回放与今天一致显示全文。

- [ ] **Step 3: 文档收尾**

- spec 头 `状态:待确认` → `状态:已实现(0.23.0)`。
- `docs/windows-checklist.md` §3 REPL 交互面加:`- [ ] 粘贴 4+ 行文本 → 框内只显示 [Pasted text #N +M lines],回车后模型收到全文(会话文件抽查)`

- [ ] **Step 4: 全量回归 + 构建**

Run: `bun test && bun run build:cli`
Expected: PASS + 构建产物生成

- [ ] **Step 5: Commit(按仓库惯例拆两笔)**

```bash
git add package.json src/version.ts bun.lock
git commit -m "0.23.0"
git add CHANGELOG.md docs/superpowers/specs/2026-12-03-paste-token-design.md docs/windows-checklist.md
git commit -m "docs: changelog — 0.23.0"
```

- [ ] **Step 6: 停在发版门禁**

不发 npm(审查 → 修复 → 发版;发布前必须等 reviewer)。向人工伙伴报告任务清单完成,请求审查。
