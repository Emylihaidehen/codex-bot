# Codex-BOT 可视化聊天面板实现计划

> **面向 AI 代理的工作者：** 本任务在当前 Codex-BOT 仓库内执行；按任务顺序实现并逐项勾选。不要新增或运行自动化测试，除非用户提出要求。

**目标：** 在 Codex 中打开本机可视化面板，查看 Bot 私聊与群聊历史并发送消息。

**架构：** 现有 stdio MCP 进程按需启动只监听回环地址的 Node.js HTTP 服务。单页网页使用同源 API 复用 Bot、群聊、审批服务，并由 App Server 分页读取私聊历史。

**技术栈：** Node.js ES modules 与内置 `node:http`、HTML/CSS/浏览器原生 JavaScript。

**规格：** `docs/superpowers/specs/2026-10-31-codex-bot-visual-dashboard-design.zh-CN.md`；基础行为依据 `docs/superpowers/specs/2026-10-29-codex-bot-design.zh-CN.md`。

## 文件结构

- 修改 `plugin/server/codex-app-server.mjs`：添加 App Server 按页读取线程轮次的请求封装。
- 修改 `plugin/server/bot-service.mjs`：添加锁保护的私聊历史读取。
- 创建 `plugin/server/dashboard-server.mjs`：提供回环 HTTP 服务、令牌验证及 API 路由。
- 创建 `plugin/dashboard/index.html`：单页聊天面板及原生样式、交互逻辑。
- 修改 `plugin/server/tool-registry.mjs`：注册 `dashboard_open`。
- 修改 `plugin/server/main.mjs`：连接面板服务并在退出时关闭。
- 修改 `plugin/skills/codex-bot/SKILL.md`：说明打开面板与审批操作规则。
- 修改 `README.md`：增加面板用法和本机服务说明。

## 任务 1：读取 Bot 私聊历史

- [x] 在 `CodexAppServer` 添加 `listThreadTurns({ threadId, cursor, limit })`，调用 `thread/turns/list`，固定 `sortDirection: "desc"`、`itemsView: "full"`，分页游标原样透传。
- [x] 在 Bot service 添加 `readMessages({ botId, cursor, limit })`；对 Bot 存在性与 `thread:dm:<botId>` 锁执行校验；尚未创建线程时返回空记录，不启动新线程。
- [x] 将最新页轮次反转为时间正序，仅提取 `userMessage` 与 `agentMessage`；将文本输入块连接为字符串，图片等非文本块转换为简短占位说明。
- [x] 返回 `messages` 与不透明 `nextCursor`，不把工作区路径、内部提示词或线程对象暴露给 UI。

## 任务 2：本机 HTTP 服务和单页界面

- [x] 创建 `plugin/dashboard/index.html`：响应式双栏布局，侧栏分 Bot 私聊/群组；主区消息气泡、历史翻页、发送框、加载与错误状态。
- [x] 所有聊天内容以 `textContent` 渲染。发送按钮禁用期间避免重复提交；键盘 Enter 发送、Shift+Enter 换行。
- [x] 创建 `dashboard-server.mjs`：绑定 `127.0.0.1` 的随机端口，创建每进程随机 Bearer 令牌；只接受匹配 Host/Origin 和令牌的 API 请求，限制 JSON 请求体为 1 MiB。
- [x] 实现 `GET /api/state`、`GET /api/bots/:id/messages`、`POST /api/bots/:id/messages`、`GET /api/groups/:id/messages`、`POST /api/groups/:id/messages`、`GET /api/approvals`、`POST /api/approval`。
- [x] 群记录以游标读取现有 `state.groups[].messages`；消息发送调用现有 `bots.sendMessage` / `groups.sendMessage`；审批调用现有 `approvals.decide`。
- [x] 界面定时刷新当前记录和待决审批；仅在服务端报告 pending approval 时展示 Accept/Decline 按钮。

## 任务 3：工具集成、说明与交付

- [x] 在 `tool-registry.mjs` 注册无参数 `dashboard_open`，启动面板并返回 URL。
- [x] 在 `main.mjs` 创建 Dashboard 服务并在 MCP 关闭时停止 HTTP listener；支持 `--dashboard` 独立启动本机面板并在收到退出信号时关闭，不改变默认 MCP 启动行为。
- [x] 更新 Skill：用户要求看窗口时调用 `dashboard_open`，在支持时用 Codex 浏览器面板打开 URL；审批必须由用户通过面板按钮显式决定。
- [x] 更新 README，注明仅本机访问、Codex 会话运行期间可用和浏览器面板的使用方式。
- [x] 静态检查 JavaScript 语法、JSON 和 Git diff；不添加或运行自动化测试。
- [x] 提交实现，确认工作树干净。
