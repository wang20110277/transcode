# 微信公众号推文 — transcode 推广(2026-11-29)

> 目标读者:用 AI 编码工具的开发者;目标动作:安装试用。
> 交付 markdown,排版请在公众号编辑器套模板。

## 标题(已选定)

**Claude Code 很好,但我想要"模型自由"——于是我写了 transcode**

(备选弃用:一个终端 CLI,装下所有编码模型:transcode / 受够了在编码工具之间来回切?我写了个终结这件事的工具)

## 配图建议

- 头图:REPL 启动横幅 + 一轮带工具调用的对话截图
- 图 2:`/models` 选择页(体现"网关实时列表")
- 图 3:plan 模式的 `PLAN READY` 编号方案输出
- 图 4(可选):`/route` 角色路由一览

---

## 正文

用 AI 写代码的人,过去一年多少被同一件事折磨过:**工具和模型绑得太死**。

Claude Code 体验确实一流,但它只认 Anthropic 的模型和订阅。再看另一边:DeepSeek 便宜到不用看账单,GLM 的 Coding Plan 量大管饱,Kimi 的长文本、MiniMax 的速度各有绝活。可这些模型,要么嵌在别人的产品里随缘更新,要么工具链总差口气。

于是你开始折返跑:写前端开这个,改后端开那个,跑通宵任务前再精打细算换个便宜的。API Key 存了七八个,配置散落各处,终端里同时跑着五六个 Agent——每个都只认识自己那个模型。

我受够了这种折返跑,于是自己动手写了一个:**transcode**,一个跑在终端里的多模型 AI 编码 Agent。

### 一个 CLI,装下所有模型

先说定位。transcode 做三件事:

- **模型自由**:GLM、DeepSeek、Kimi、MiniMax、OpenAI 兼容网关、Anthropic 兼容端点,全都原生支持。OneAPI/NewAPI/自建中转,即插即用;
- **终端优先**:一个打磨过的 Ink REPL,流式输出、`@` 引用文件、输入排队、多工具回合折叠展开,该有的都有;
- **开放协议**:实现了 ACP 协议,`transcode acp` 一条命令,就能作为本地 Agent 被 transonce、multica 等客户端调用——你在哪个壳里用都行。

Node ≥ 20,一条命令安装,不需要 Bun:

```bash
npm i -g @trans-ai/trans-code
```

下面挑四个我最想炫耀的能力说说。

### 一、模型档案 + 角色路由:把模型当团队用

transcode 里,一个**档案(Profile)**就是"地址 + 模型 + Key"的组合;**角色(Role)**把任务派给档案。比如:

```jsonc
{
  "profiles": {
    "glm-coding": { "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4", "model": "glm-4.6", "keyId": "glm" },
    "glm-vision": { "baseUrl": "https://open.bigmodel.cn/api/paas/v4", "model": "glm-4.6v", "keyId": "glm" }
  },
  "routing": { "default": "glm-coding", "vision": "glm-vision" }
}
```

主力对话走 GLM 套餐端点,截图自动交给视觉模型转成文字描述——主模型根本不需要多模态能力。上下文压缩、代码分析也都可以单独指派模型:贵的模型干值钱的活,便宜的模型干重复的活。

> **GLM Coding Plan 用户注意**:套餐只在 Coding 专用端点生效,选 `glmc` 档案;普通 `glm` 端点会报 429 余额不足。

不想手改 JSON 也行,REPL 里 `/models` 三级向导:选厂商 → 选模型 → 输 Key。模型列表直接从网关实时拉取,选的就是真能用的;Key 输完自动做连通测试,连端点实际调度的是哪个模型都会如实亮出来。

### 二、方案先行:敢放手,不怕它乱来

AI 编码工具最让人纠结的就是权限:每次都手动确认,烦;直接全自动,怕。

transcode 给了四档模式:**ask**(默认,逐次确认)/ **readonly** / **plan** / **auto**,Shift+Tab 循环切换。

我最常用的是 **plan 模式**:该模式下所有写操作被拒绝,Agent 只能读代码、跑只读命令,最后产出一份编号实施方案,以 `PLAN READY` 收尾。你审过方案,再切到 auto,回一句"执行"——探索和动手分离,让它放开跑之前,你先看过它的思路。

细粒度还有 allow/ask/deny 规则兜底:

```jsonc
"permissions": {
  "allow": ["bash(npm test*)"],
  "deny":  ["read_file(**/.env*)", "bash(rm -rf *)"]
}
```

deny 规则在 auto 模式下照拦不误;`ls`、`git status` 这类只读命令则自动放行,不烦你。

### 三、子任务分派:任务进,报告出

主 Agent 可以把活儿派出去:

- `ask_model`:单次专家问答,把子问题抛给某个角色的模型,答案回入对话;
- `dispatch_agent`:派一个子 Agent,独立模型、工具白名单、自己的回合循环。

关键设计是上下文契约:**任务进、报告出**。子 Agent 看不到主对话,拿一份自包含的任务书,跑完只回传最终报告。几百行的调研过程被隔离在子 Agent 里,主对话的上下文干干净净。

### 四、它记得你

跨会话、跨项目的记忆分两层:

- **全局指令** `~/.transcode/TRANS.md`:手写一次,所有项目生效。"所有项目用 bun"、"commit message 用中文",写一遍就够;
- **自动记忆**:你纠正它的某个行为,它会自己记下来,下次不再犯。默认每次写入前会先问你,删改同样。

会话也是自动保存的:关掉终端,`/sessions` 搜回来,`/resume` 接着聊。恢复长对话时,旧轮次自动提炼成"前情提要",只保留最近一两轮原文——聊了三天的大会话也不怕撑爆上下文。

### 五分钟上手

```bash
npm i -g @trans-ai/trans-code
export DEEPSEEK_API_KEY=sk-...      # 或 GLM / Kimi / MiniMax 的 Key
export TRANSCODE_MODEL=deepseek
transcode
```

或者装完直接 `transcode` 进 REPL,输 `/models` 用向导配置。

已经在用 Claude Code + 中转网关的,环境变量原样沿用,零改动迁移:

```bash
export ANTHROPIC_AUTH_TOKEN=sk-...
export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
transcode acp
```

macOS / Linux / Windows 全平台可用(Windows 上自动探测 Git Bash 或 PowerShell),启动时后台静默检查更新,不打扰。

### 写在最后

transcode 目前 0.14,该有的骨肉都在了:多模型路由、权限体系、子 Agent、记忆、会话、联网工具、技能系统。它是我自己每天在用的工具,每个功能都先过我自己这关。

如果你也在模型之间折返跑,不妨试试:

- npm:https://www.npmjs.com/package/@trans-ai/trans-code
- GitHub:https://github.com/wang20110277/transcode

用着不顺手的地方,欢迎来提 issue——这个工具就是被反馈喂大的。
