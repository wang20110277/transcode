# REPL 大段粘贴 token 化 — 设计

日期:2026-12-03 · 状态:已实现(0.23.0) · 基线:transcode 0.22.6

## 意图

大段粘贴(多行文本、长报错、整段会话记录)现在整段进输入框、提交后整段 echo——框内和回滚区都是一堵墙,还触发 Ink 超高整屏重画(0.22.5 的队列折叠只治了队列这一面)。要做的:超过阈值的粘贴不进框,输入框与所有回显只出现一个紧凑 token(`[Pasted text #1 +11 lines]`),模型照常收到全文。显示紧凑化,内容零丢失。

## 方案裁定

- **A(采纳):token 机制** —— 超阈值粘贴存内容表、框内插 token,提交时展开;echo/队列/撤销零新逻辑(token 就是普通文本,现有渲染自然紧凑)。
- B(否):只加显示截断(echo 截头尾、输入框限行)—— 框内与 `/resume` 回放仍是墙,没有"一个 token"的体验。
- C(否):A+B —— B 部分留作之后按 friction 再议。

## 一、阈值与 token 格式(纯函数)

新模块 `src/screens/paste-token.ts`:

```ts
export const PASTE_CHAR_THRESHOLD = 800; // 字符数
export const PASTE_LINE_THRESHOLD = 2;   // 换行数上限,超过即 token 化

// 返回 null = 阈值以下,原样进框
export function tokenizePaste(blob: string, id: number): { token: string; content: string } | null;
export function parsePasteTokens(text: string): Array<{ id: number; start: number; end: number }>;
export function expandPasteTokens(text: string, contents: Map<number, string>): { text: string; consumed: number[] };
```

- 触发条件:`blob.length > 800` **或** 换行符计数 `> 2`。
- token 形如 `[Pasted text #3 +11 lines]`;`+N lines` 的 N 记换行数,单行长粘贴无后缀(`[Pasted text #3]`)。
- id 会话内单调自增,消费后不复用。
- 展开按匹配偏移**倒序**拼接,前偏移不被后面的替换破坏;id 不在表中的 token 原样保留。

## 二、内容表

- `useRef(new Map<number, string>())` 存 id → 全文。**用 ref 不用 state**:没有任何渲染依赖它,零重画。
- **提交即消费**:一次提交展开用掉的 id 从表中删除;队列里待发 token 的 id 不受影响(它们要到移出时才消费)。id 计数器不复用,把"粘入形似 token 的文本被误展开"的窗口压到"该 id 尚未消费"这一小段。

## 三、三条管线

1. **粘贴入口**(REPL.tsx onPaste,bracketed-paste effect):`PASTE_INSERT_PHASES` 相位闸不动;闸后先 `tokenizePaste`,命中则 `ref.set(id, 全文)` + 框内插 token,否则维持 0.22.6 原样插入。
2. **提交展开(单一展开点)**:展开在 `runChat` 过 busy 闸之后——busy 闸先把 token 形入队(id 不消费),真正发模型的 turn 才展开消费。直接提交与队列移出都汇到这一点;`runChat(text, display)` 双轨已存在(`/skill` 的 16k body 走 display,即 I4),粘贴只是第二个用户。不在提交处展开的理由:忙时提交要按 token 形入队,提交即消费会让排队 token 变成无内容可展开的空壳。
3. **队列**:`string[]` 不改,存 display 形;移出发送重入 `handleSubmit`,经 `runChat` 时才展开。0.22.5 的 `queuePreview` 对 token 天然单行。

模型消息拿到的已是展开文;会话落盘、`/resume` 上下文与今天完全一致。

边界事实:技能与自定义命令把参数拼进正文送 `runChat`,参数内的 token 一并展开(模型收全文);内置命令参数不经过 `runChat`,token 按字面传入。

## 四、显示面归属

| 面 | 形态 | 来源 |
| --- | --- | --- |
| 输入框 | token | 插入即 token |
| 忙时 echo(`turnInput`)、落地历史 `entry.input` | token | `display ?? text`(现有) |
| 会话标题(前 24 字) | token | 同上(:992) |
| 队列预览 | token | `queuePreview`(现有) |
| 模型消息 / 会话文件 | 全文 | 展开文 |

## 已知盲区(如实报告)

- 粘入的文本或技能/命令正文里恰好含形似 token 的字串、且该 id 未消费时,会被展开为该 id 的内容(正文拼进模型文本后同样经过展开点)——窗口已压到最小,接受。
- 用户退格改坏 token:残缺 token 按普通文字发出去,对应内容丢弃。
- `/resume` 回放显示展开后的全文(与今天一致,非本设计引入)。
- 队列 Esc 清空后,未消费 id 留在表里成孤儿,随进程退出释放。
- 阈值以下的多行粘贴(≤3 行)仍整段进框。

## 非目标

图片粘贴;上箭头输入历史(无此功能);独立磁盘 paste store(会话文件已是磁盘库);echo 10k 显示截断(方案 B,留待 friction);输入框行数上限;粘贴净化(ANSI/制表符,维持 0.22.6 行为)。

## 留给实现

直接提交点与各错误路径的落位(commitInput('') 序列);测试清单(纯函数 + keyed-stdin 集成 + 队列往返);CHANGELOG 措辞(新增,**变更** 标注粘贴显示行为变化)。
