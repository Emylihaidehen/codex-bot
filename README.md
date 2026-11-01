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
- 审批与状态：`approval_list`、`approval_decide`、`operation_get`。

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
node --test tests/approval-manager.test.mjs tests/dashboard-approval.test.mjs tests/dashboard-server.test.mjs tests/codex-app-server.test.mjs tests/management-bridge.test.mjs
```

这些测试使用模拟 App Server 和临时回环 HTTP 服务，不启动真实 Codex，不读取或修改 `.codex-bot` 数据，也不运行上游源码。当前覆盖跨客户端审批 ID 隔离、重复/过期决定、完整权限展示、文本安全渲染，以及 Dashboard 的令牌/来源/Host 检查。它们不是完整的真实 Codex 或浏览器端到端验收。

审批列表中的 `requestId` 是 Codex-BOT 生成的不透明标识，必须原样交给 `approval_decide`；它不是 App Server 原始 JSON-RPC ID。服务重启后旧标识失效。

### Chief 团队任务的审批

Chief 的管理 MCP 子进程只代理六个既有管理工具；群聊任务实际由主进程运行，成员审批会出现在同一 Dashboard 的对应群聊中。打开该群聊后，由用户查看完整范围并明确批准或拒绝。Chief、普通 Bot 和管理代理均没有审批决定接口。

主进程按需创建仅绑定 `127.0.0.1` 的临时管理代理端口，使用每次启动随机生成的管理专用令牌；它不是 Dashboard 令牌，不写入配置文件。该能力只传给 Chief 的 App Server 及其管理 MCP，普通 Bot 的子进程环境会清除相关变量。管理接口拒绝浏览器来源、错误 Host、未授权调用及白名单外工具。直接运行 `--management-mcp` 而没有主进程提供的配置会失败，不会创建另一个独立审批运行时。

代理断连不代表任务已取消，也不会自动批准、拒绝或重新发送任务。主进程仍持有已启动任务和审批，用户可在对应群聊查看状态；结果不明确时不要直接重试，以免重复执行。主进程关闭后，审批和临时代理能力一起过期。上游通知审批已解决时，本地也会移除对应请求。

安全边界：此令牌隔离不同工具用途，不防御同一操作系统用户下的恶意进程或已获本机文件/进程访问权的代码；仍须遵守 Codex 沙箱与审批策略。

桥接测试包含真实本机 HTTP 代理、实际群聊服务及 Dashboard，加模拟 App Server，覆盖断连、父进程关闭、拒绝和权限隔离。真实 Windows/Codex App Server 启动、MCP 环境变量转发及浏览器交互仍需在安装环境验收。


### 审批确认与任务结果（API 兼容性变化）

`approval_decide` 现在在向 App Server 写入本次决定后立即返回 `status: "accepted"`，附带 `requestId`、`decision`、`operationId` 和 `operation` 快照。这里的 accepted 是“提交已接受”，不是任务完成，也不是额外授权；用户选择拒绝时同样返回此确认。后续成员仍可运行或提出新的审批，必须分别等待用户决定。

调用方不能继续把 `approval_decide` 的返回值当作完整团队结果。拥有完整插件工具的当前 Codex 会话可调用 `operation_get({ operationId })`；面板的同源认证 API 提供 `GET /api/operations/:operationId`。只读查询返回 `running`、`pending`（含新审批）、`completed`（含 `result`）或 `failed`（含 `error`）。完成结果在当前进程内的查询有效期为 15 分钟，最多保留 100 项（超过数量限制可提前失效）；清理在后续操作触发，不保证到期时立即从内存删除；过期、重启或未知 ID 返回错误，不会重新执行任务。查询工具未加入 Chief 的六工具管理白名单。

如果提交连接出错，插件不会声称决定已提交，也不会自动重试；该审批标记为提交结果未知，防止重复发送可能已被执行的决定。应查询 operationId、等待上游状态，必要时人工检查，不能因为调用报错就重发原任务。

本次没有改变 `bot_send_message`/`group_send_message` 的初始等待行为，也没有改变 `all_sequential` 的执行顺序；私聊锁仍保持到原任务真正结束。运行/排队/工具活动面板见下节。


### 群聊运行状态

主面板每 5 秒从父运行时读取所选群聊的任务摘要（`GET /api/groups/:groupId/operations`，需要面板认证）。无论任务由面板还是 Chief/MCP 发起，都显示真实的当前成员、尚未开始的成员、已完成/失败成员数及最近活动；`all_sequential` 仍按顺序执行，不代表并行，也不提供估算百分比。审批期间优先显示等待用户决定，绝不自动批准。成员失败后仍按现有规则继续其余成员，最终区分正常完成、部分失败和全部成员失败。

活动仅使用固定标签（启动、准备、运行、命令、文件变更、工具调用、回复等），不展示推理、工具名称/参数/结果或错误原文。无新事件不等于卡死；同一群聊仅保留一个进行中的进度请求，慢响应不会被后续轮询丢弃；12 秒超时或网络失败会清除旧进度并提示状态不可获取，之后的轮询可恢复。进度查询不依赖群组列表请求完成。页面刷新可恢复同一父进程内的状态；服务重启不恢复运行记录，空列表不意味着任务已成功。结果摘要沿用 operation 的查询有效期和数量上限，不持久化。


### 可选的有界并行群聊

旧群聊 `admin_priority` / `all_sequential` 继续串行，不会因升级自动加速或改变依赖顺序。用户明确选择并行时，可通过现有 `group_create` 新建群组：

```json
{"name":"并行分析组","memberBotIds":["bot-a","bot-b","bot-c"],"adminBotIds":["bot-a"],"replyMode":"all_parallel","maxConcurrency":2}
```

`maxConcurrency` 省略时为 2，仅接受整数 2 或 3；串行模式不可传此字段。上限是每个群聊轮次的在途成员数（等待审批的成员也占名额），不是整个账号的全局限额。最多仍选 6 位成员；`@名称` 筛选和目标顺序保留。Chief 仍只拥有原六个管理工具，不获审批、私聊或记忆权限。

并行成员收到该轮开始时同一份公开群聊记录，不会看到本轮其他成员抢先完成的回复，因此适合可独立完成的分析，而不适合“读完前一成员结果再继续”的流水任务。回复和错误按目标成员顺序返回，群聊 Bot 回复在该轮收集结束后按该顺序保存；进度面板提前显示多名运行成员及队列。单个成员失败继续其他成员；有待审批不代表其他成员全部停住，仍须用户逐条明确决定，不能批量或自动批准。

每位成员使用自身群聊线程和配置的工作目录。并行前会拒绝相同或互相包含的实际工作目录，避免同一工作树并发写冲突；请使用互相独立的目录或保留串行模式。目录检查不是操作系统安全沙箱，外部共享文件/资源仍须按任务安排和审批约束。关闭父运行时会停止派发尚未启动的成员，不会自动重试或重放任务；已开始的外部副作用无法回滚。运行时关闭 App Server，晚到回复不会继续写入群聊。

这是显式的新配置选项，不会修改现有群组或自动重跑任务。包含 `all_parallel` 的状态不能直接交给不支持该模式的旧插件读取。是否实际更快仍取决于模型服务限流、任务依赖及审批等待，不能保证按成员数等比例加速。
