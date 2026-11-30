# transcode mcp 管理命令 — 设计(短)

日期:2026-11-30 · 状态:已确认 · 基线:transcode 0.16.0

## 意图

给 0.16.0 的 MCP 客户端配上命令行管理:现在加/删服务器只能手改 JSON,REPL `/mcp` 只读。提供 `transcode mcp add/remove/list`,与 `claude mcp add` 同型。验收场景:用新命令添加 codegraph 并实测连接。

## 命令面

```
transcode mcp add <名> -- <命令> [参数...] [--env K=V]... [--scope user|project]   # stdio
transcode mcp add <名> --url <地址> [--header K=V]... [--timeout ms] [--scope …]   # HTTP
transcode mcp remove <名> [--scope user|project]
transcode mcp list
```

- 解析:`--` 之后的 token 原样进 args;无 `--` 时,命令词之后的 flag 形 token 也算参数(`mcp add cg codegraph serve --mcp` 可用);`--env/--header/--scope/--timeout/--url` 必须在命令词之前。stdio 与 `--url` 互斥,同给报错。
- `--env K=V`、`--header K=V` 可重复;`--scope` 默认 user。
- 帮助:`transcode mcp --help` 与 USAGE 主表各加一行。

## 写入与校验

- user:复用 `loadConfig()/saveConfig()`(损坏文件保护、原子写,autoUpdate 同机制)。
- project:读写项目 `.transcode/mcp.json`(整文件即 `{名: 配置}`;add 不存在时连目录一起创建)。
- 写入前构造 `Record<名, spec>` 过 `normalizeFileMcpServers`——有问题报错退出 1,不落盘。写入是整名覆盖(同名已存在直接替换,不加 `--force`)。
- remove 只动指定 scope;两处都没有该名 → 报错退出 1。

## 输出与退出码

- `list` 只读配置不连接:按 user/project 两节列 `名 · transport · command/url 摘要`,normalize 的问题行附尾;活状态指到 REPL `/mcp`。同名多层并列显示(运行时合并是 ACP>项目>用户)。
- 退出码:用法错 2(沿用 unknown command 惯例)、运行错 1、成功 0。

## 非目标

REPL `/mcp` 不变;ACP 来源不管理(宿主传);条目编辑(先删再加);`mcp list` 不做活连接。

## 方案取舍

- A(本设计):复用 saveConfig + normalize 的薄 CLI 子命令。改动面:cli.ts 一条分支 + 新 `src/mcp/cli.ts`。
- B:REPL `/mcp` 加子命令 —— 否,管理是安装期动作,REPL 里改配置文件不自然。
- C:交互式向导 —— 否,脚本与文档场景都要一行直给。

## 验收口径

- `transcode mcp add codegraph -- codegraph serve --mcp` → `~/.transcode.json` 出现该键;`mcp list` 可见;连接实测 connected 且工具入表。
- `mcp add x --url http://...` → http 条目;`--url` 与 `--` 同给 → 用法错。
- `mcp remove codegraph` → 键消失;再 remove → 退出 1。
- 坏条目(空 command)→ 报错不落盘;`--scope project` 写 `.transcode/mcp.json`。
