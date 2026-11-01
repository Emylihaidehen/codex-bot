# Codex-BOT 项目交接

**更新时间：** 2026-11-01  
**仓库：** `M:\Codex-bot`  
**功能代码基线（撰写文档前）：** `main`，`2bd5e6f feat: improve dashboard chat interactions`  
**仓库状态（检查时）：** 干净  
**已安装插件版本：** `0.2.9`（本地 marketplace，已启用）

## 项目目标

Codex-BOT 是运行在本机 Codex 中的持久协作 Bot 插件。Bot 通过本机 Codex App Server 使用独立线程；插件提供私聊、隔离群聊、显式记忆、审批和本机网页聊天面板。它是社区独立项目，不是 OpenAI 官方产品。

上游 DS-Bot 源码快照位于 `upstream/DS-Bot`，仅作为行为参考；运行插件不会加载或执行该目录的代码。

## 当前功能

- Chief 可管理持久 Bot，并可查看、创建群聊，通过公开群消息分派团队任务。
- Chief 的管理 MCP 仅开放 `bot_list`、`bot_create`、`bot_archive`、`group_list`、`group_create` 和 `group_send_message`；成员 Bot 与群聊线程不加载这组工具。
- Dashboard 支持 Bot 私聊与群聊、历史分页、发送消息和审批处理。Bot 列表可按名称或角色搜索；群聊消息可引用；发送状态显示“发送中 / 已发送 / 发送失败”，失败消息可重试，收到回复后短暂显示“已回复”。
- 私聊和群聊使用隔离的长期线程；记忆只在用户明确要求时更新。

## 最近的团队任务

Chief 已完成一次实际的团队分工测试，结果保存在本机数据目录：

- 群名：`团队任务测试`
- 群 ID：`7424d850-611f-4a1f-97f2-7075f18fff67`
- 成员：测试机器人 1、测试机器人 2、测试机器人 3；回复模式为 `all_sequential`
- 测试机器人 1 建议为 Bot 列表加搜索框。
- 测试机器人 2 建议为群消息增加引用回复。
- 测试机器人 3 建议显示发送状态并允许失败重试。

这三只测试 Bot 仍在活跃名单中，群消息与各自群聊线程均已保存。用户后续可以直接在该群继续测试。

## 代码结构

- `plugin/server/main.mjs`：组装 MCP 服务、Bot、群聊、审批和 Dashboard 服务。
- `plugin/server/bot-service.mjs`：Bot 生命周期、私聊线程和 Chief 管理指令。
- `plugin/server/group-service.mjs`：群组成员、公开记录和顺序回复。
- `plugin/server/codex-app-server.mjs`：管理本机 Codex App Server；Chief 可选启用受限的管理 MCP。
- `plugin/server/state-store.mjs`：版本化 JSON 状态和并发保护。
- `plugin/server/dashboard-server.mjs`：仅监听回环地址的 HTTP 服务及同源 API。
- `plugin/dashboard/index.html`：单页聊天 UI；CSS 与页面脚本内嵌，无新增运行依赖。
- `plugin/skills/codex-bot/SKILL.md`：Codex-BOT 使用、安全边界和操作流程。
- `docs/superpowers/specs/`：中文版产品和 Dashboard 设计规格。

## 运行方式

在 PowerShell 中从仓库启动开发版 Dashboard：

```powershell
Set-Location M:\Codex-bot
node .\plugin\server\main.mjs --dashboard
```

终端会打印本次的本机 URL；按 `Ctrl+C` 关闭服务。服务绑定 `127.0.0.1`，启动时由系统选取空闲端口，所以每次重启端口可能变化。用户浏览器中的旧 URL 在对应进程退出后会失效。

从当前本地 marketplace 安装或更新插件：

```powershell
codex plugin add codex-bot@codex-bot
```

默认运行数据保存在 `%USERPROFILE%\.codex-bot`，包括 `state.json`、Bot 工作目录、归档和 Markdown 记忆；这些数据不在 Git 仓库中。清理进程或仓库时不要删除该目录。

## 当前服务器状态

2026-11-01 检查时，没有发现 Codex-BOT `--dashboard` Node 进程；先前使用的 Dashboard 端口也没有监听。浏览器之前打开的 `http://127.0.0.1:63793/` 已无法连接。需要继续使用面板时，请按上面的命令启动并使用终端打印的新 URL。

Dashboard 端口由 `plugin/server/dashboard-server.mjs` 中的 `instance.listen(0, "127.0.0.1", ...)` 分配。由 Codex App Server 启动的 `--management-mcp` 是标准输入输出子进程，不监听网络端口；不要把它误判成残留 Dashboard。

## 最近功能提交（不含本交接文档）

- `2bd5e6f` — 改进 Dashboard 搜索、引用回复和发送状态。
- `9c01a84` — 允许 Chief 分派群聊团队任务。
- `6522c65` — 支持归档 Bot。
- `aec265b` — 批准 Chief 使用受限 Bot 管理工具。
- `6ebada4` — 支持 Chief 创建持久 Bot。

## 已知边界与接手建议

- App Server 接口仍属实验性；Codex CLI 升级后应关注协议兼容性。
- Dashboard 是本机网页面板，不是 Codex 原生侧栏入口；本地 HTTP 端口每次启动可能不同。
- `0.2.9` 的 UI 更新做过内嵌脚本语法检查、HTTP 200 和静态内容确认；尚未运行完整自动化测试套件或完整浏览器交互测试。接手后可在不改动真实用户对话的前提下，手工验证 Bot 搜索、群聊引用、发送中状态和失败重试。
- 用户偏好中文界面与回复，并希望 Chief 负责团队分工。已授权范围内可自主推进；涉及审批时仍须由用户明确决定。
