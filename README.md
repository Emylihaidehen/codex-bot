# Codex-BOT

Codex-BOT 是一个本机 Codex 插件，用于管理有独立持久对话的 Bot 团队。Bot 通过本机 `codex app-server` 运行；插件提供私聊、隔离群聊、显式 Markdown 记忆和待决审批管理。

本项目独立实现，不是 OpenAI 官方产品，也不代表 OpenAI。上游 [DS-Bot 源码快照](upstream/README.md)仅作为只读行为参考，插件不会加载或执行该目录中的代码。上游许可证和第三方归属见 [`upstream/DS-Bot/LICENSE`](upstream/DS-Bot/LICENSE) 与 [`upstream/DS-Bot/NOTICE`](upstream/DS-Bot/NOTICE)。

## 运行条件

- 本机已安装 Codex CLI，并且 `codex` 命令可从终端启动。
- 已安装 Node.js 18 或更高版本，并且 `node` 命令可用；插件 MCP 服务使用 Node.js 内置模块。
- 本机 Codex CLI 使用有效的用户登录状态。
- Codex App Server 当前属于实验性接口，升级 Codex 后协议行为可能变化。插件会使用安装版本的 App Server；Bot 线程继承本机默认模型、沙箱和审批策略。

Bot 的 App Server 线程不会加载 MCP server 或插件，避免递归调用 Codex-BOT。Bot 仍使用 Codex 提供的本机工作区能力，并遵循用户当前的沙箱和审批设置。

## 安装

在 PowerShell 中运行：

```powershell
codex plugin marketplace add M:\Codex-bot
codex plugin add codex-bot@codex-bot
```

卸载可运行 `codex plugin remove codex-bot@codex-bot`。本仓库通过本地 marketplace 分发；v0.2.0 不提交到公开插件市场。

## 使用

安装后，在 Codex 中直接提出需求。插件 Skill 会调用对应工具：

- 面板：`dashboard_open`。
- Bot：`bot_list`、`bot_create`、`bot_update`、`bot_archive`、`bot_send_message`。
- 群聊：`group_list`、`group_create`、`group_send_message`。
- 记忆：`memory_read`、`memory_update`。
- 审批：`approval_list`、`approval_decide`。

例如：

- “列出 Bot，创建一个负责代码审查的 Bot。”
- “让 Chief 检查这个实现，重点关注错误处理。”
- “创建一个包含 Chief 和 Reviewer 的群，设置管理员优先回复。”
- “在工程群里让 `@Reviewer` 评审这个改动。”
- “读取团队记忆；把这条约定追加进去。”

每个 Bot 有独立的私聊线程；每个 Bot 在每个群聊里也有单独线程。群聊只传递群内公开记录，不包含 Bot 私聊。群聊每条消息最多收集 6 条 Bot 回复。Bot 记忆和团队记忆只会在明确调用记忆工具后更改。

### 打开聊天面板

在 Codex 中说“打开 Codex-BOT 面板”。插件会启动仅绑定本机回环地址的网页服务，并返回面板链接；可将链接打开到 Codex 应用内浏览器面板。面板可查看 Bot 私聊与群聊历史、发送消息和处理待决审批。它是本地网页面板，不是 Codex 原生侧栏入口；服务随当前 Codex 插件进程运行，关闭 Codex 后链接会失效。

也可在 PowerShell 单独启动面板服务：

```powershell
node M:\Codex-bot\plugin\server\main.mjs --dashboard
```

终端会显示本机 URL；按 `Ctrl+C` 关闭服务。

## 审批

Codex-BOT 不会自动批准 App Server 请求。遇到命令执行、文件变更或权限审批时，插件会返回待决请求供用户查看；只有用户明确决定后才调用 `approval_decide`。审批只适用于当前请求；App Server 进程退出后，未处理请求会过期。

## 数据目录

默认目录为 `%USERPROFILE%\.codex-bot`。可在启动 Codex 前设置 `CODEX_BOT_HOME` 指向其他位置：

```powershell
$env:CODEX_BOT_HOME = 'D:\Codex-BOT-Data'
```

目录包含版本化的 `state.json`、团队与 Bot Markdown 记忆、默认工作目录、归档 Bot 记录和并发锁。Codex-BOT 不将运行状态写入 Git 仓库。不要把密钥或凭据写入记忆。

## v0.2.0 范围

当前版本不包含 Codex 原生侧栏入口、头像或主题、定时任务、浏览器分区、密钥存储、用量分析、自动记忆审阅或跨设备同步。

## 隔离回归测试

使用 Node.js 内置测试运行器，不需要安装额外依赖或登录 Codex：

```powershell
node --test tests/approval-manager.test.mjs tests/dashboard-approval.test.mjs tests/dashboard-server.test.mjs
```

这些测试使用模拟 App Server 和临时回环 HTTP 服务，不启动真实 Codex，不读取或修改 `.codex-bot` 数据，也不运行上游源码。当前覆盖跨客户端审批 ID 隔离、重复/过期决定、完整权限展示、文本安全渲染，以及 Dashboard 的令牌/来源/Host 检查。它们不是完整的真实 Codex 或浏览器端到端验收。

审批列表中的 `requestId` 是 Codex-BOT 生成的不透明标识，必须原样交给 `approval_decide`；它不是 App Server 原始 JSON-RPC ID。服务重启后旧标识失效。

已知待办：Chief 管理子进程触发的群聊审批尚未桥接至主面板；不要将此路径视为完整可用的审批流程。后续需要统一主进程审批归属，同时保持审批决定只由用户提交，不能向 Chief 开放审批权限或自动接受请求。
