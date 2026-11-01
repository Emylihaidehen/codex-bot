const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_.-]+$/;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function toToolResult(value) {
  if (value && typeof value === "object" && Array.isArray(value.content)) {
    return value;
  }

  const text = typeof value === "string" ? value : JSON.stringify(value ?? {});
  return { content: [{ type: "text", text }] };
}

function toErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export function createToolRegistry() {
  const tools = new Map();

  return Object.freeze({
    registerTool(definition, handler) {
      if (!definition || typeof definition !== "object") {
        throw new TypeError("Tool definition must be an object.");
      }

      const { name, description, inputSchema } = definition;
      if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
        throw new TypeError("Tool name must contain only letters, digits, '.', '_' or '-'.");
      }
      if (typeof description !== "string" || description.trim() === "") {
        throw new TypeError(`Tool ${name} must have a description.`);
      }
      if (
        !inputSchema ||
        typeof inputSchema !== "object" ||
        inputSchema.type !== "object" ||
        !inputSchema.properties ||
        typeof inputSchema.properties !== "object"
      ) {
        throw new TypeError(`Tool ${name} must declare an object inputSchema.`);
      }
      if (typeof handler !== "function") {
        throw new TypeError(`Tool ${name} must have a handler function.`);
      }
      if (tools.has(name)) {
        throw new Error(`Tool ${name} is already registered.`);
      }

      const publicDefinition = cloneJson({ name, description, inputSchema });
      tools.set(name, { definition: publicDefinition, handler });
      return () => tools.delete(name);
    },

    listTools() {
      return [...tools.values()].map(({ definition }) => cloneJson(definition));
    },

    async callTool(name, args = {}) {
      const tool = tools.get(name);
      if (!tool) {
        return toErrorResult(new Error(`Unknown Codex-BOT tool: ${name}`));
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return toErrorResult(new Error("Tool arguments must be a JSON object."));
      }

      try {
        return toToolResult(await tool.handler(args));
      } catch (error) {
        return toErrorResult(error);
      }
    },
  });
}

function objectSchema(properties = {}, required = [], constraints = {}) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
    ...constraints,
  };
}

const stringSchema = { type: "string" };
const nonEmptyString = { type: "string", minLength: 1 };

function botManagementTools(bots, groups) {
  const botId = { type: "string", minLength: 1 };
  const groupId = { type: "string", minLength: 1 };
  return [
    {
      name: "bot_list",
      description: "列出当前可用的 Codex-BOT Bot 及其 ID、角色和工作目录。",
      inputSchema: objectSchema(),
      handler: () => bots.listBots(),
    },
    {
      name: "bot_create",
      description: "创建一个持久 Codex Bot；可选设置角色、指令、模型和现存工作目录。",
      inputSchema: objectSchema({
        name: nonEmptyString,
        role: stringSchema,
        instructions: stringSchema,
        model: { type: ["string", "null"] },
        workspace: { type: ["string", "null"] },
      }, ["name"]),
      handler: (args) => bots.createBot(args),
    },
    {
      name: "bot_archive",
      description: "将 Bot 从活跃名单移入归档并保存其配置与记忆；不会删除 Codex 对话线程。",
      inputSchema: objectSchema({ botId: { type: "string", minLength: 1 } }, ["botId"]),
      handler: (args) => bots.archiveBot(args),
    },
    {
      name: "group_list",
      description: "查看 Bot 团队群组；可选读取最近的公开群聊记录。",
      inputSchema: objectSchema({
        groupId,
        includeMessages: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      }),
      handler: (args) => groups.listGroups(args),
    },
    {
      name: "group_create",
      description: "创建 Bot 团队群组并指定成员、管理员和回复模式；仅用户明确选择时用 all_parallel（默认并发2，可设3），旧模式仍串行。",
      inputSchema: objectSchema({
        name: nonEmptyString,
        memberBotIds: { type: "array", items: botId, minItems: 1, uniqueItems: true },
        adminBotIds: { type: "array", items: botId, minItems: 1, uniqueItems: true },
        replyMode: { type: "string", enum: ["admin_priority", "all_sequential", "all_parallel"] },
        maxConcurrency: { type: "integer", enum: [2, 3], description: "仅 all_parallel 可用；省略默认2。其他模式不可传。" },
      }, ["name", "memberBotIds", "adminBotIds", "replyMode"]),
      handler: (args) => groups.createGroup(args),
    },
    {
      name: "group_send_message",
      description: "向团队群组发送一条公开任务并收集最多 6 条 Bot 回复；可用 @名称 指定成员。",
      inputSchema: objectSchema({ groupId, message: nonEmptyString }, ["groupId", "message"]),
      handler: (args) => groups.sendMessage(args),
    },
  ];
}

function registerTools(registry, tools) {
  for (const { handler, ...definition } of tools) registry.registerTool(definition, handler);
  return tools.map(({ name }) => name);
}

export function registerCodexBotManagementTools(registry, { bots, groups } = {}) {
  if (!registry || typeof registry.registerTool !== "function") {
    throw new TypeError("A tool registry is required.");
  }
  if (!bots?.listBots || !bots?.createBot || !bots?.archiveBot || !groups?.listGroups || !groups?.createGroup || !groups?.sendMessage) {
    throw new TypeError("Bot and group management services are required.");
  }
  return registerTools(registry, botManagementTools(bots, groups));
}

export function registerCodexBotTools(registry, { bots, groups, memory, approvals, dashboard } = {}) {
  if (!registry || typeof registry.registerTool !== "function") {
    throw new TypeError("A tool registry is required.");
  }
  if (!bots || !groups || !memory || !approvals || !dashboard?.open) {
    throw new TypeError("Bot, group, memory, approval, and dashboard services are required.");
  }

  const botId = { type: "string", minLength: 1 };
  const tools = [
    {
      name: "dashboard_open",
      description: "启动 Codex-BOT 本机聊天面板，返回可打开 Bot 私聊和群聊的 URL。",
      inputSchema: objectSchema(),
      handler: () => dashboard.open(),
    },
    {
      name: "bot_update",
      description: "更新 Bot 的名称、角色、指令、模型或工作目录。",
      inputSchema: objectSchema({
        botId,
        name: nonEmptyString,
        role: stringSchema,
        instructions: stringSchema,
        model: { type: ["string", "null"] },
        workspace: { type: ["string", "null"] },
      }, ["botId"], {
        anyOf: [
          { required: ["name"] },
          { required: ["role"] },
          { required: ["instructions"] },
          { required: ["model"] },
          { required: ["workspace"] },
        ],
      }),
      handler: (args) => bots.updateBot(args),
    },
    {
      name: "bot_send_message",
      description: "向指定 Bot 的持久私聊线程发送一条消息。",
      inputSchema: objectSchema({ botId, message: nonEmptyString }, ["botId", "message"]),
      handler: (args) => bots.sendMessage(args),
    },
    {
      name: "memory_read",
      description: "读取团队或指定 Bot 的 Markdown 记忆。",
      inputSchema: objectSchema({
        scope: { type: "string", enum: ["team", "bot"] },
        botId,
      }, ["scope"], {
        allOf: [{
          if: { properties: { scope: { const: "bot" } }, required: ["scope"] },
          then: { required: ["botId"] },
        }],
      }),
      handler: (args) => memory.read(args),
    },
    {
      name: "memory_update",
      description: "显式追加或替换团队或指定 Bot 的 Markdown 记忆。",
      inputSchema: objectSchema({
        scope: { type: "string", enum: ["team", "bot"] },
        botId,
        content: stringSchema,
        mode: { type: "string", enum: ["append", "replace"] },
      }, ["scope", "content", "mode"], {
        allOf: [{
          if: { properties: { scope: { const: "bot" } }, required: ["scope"] },
          then: { required: ["botId"] },
        }],
      }),
      handler: (args) => memory.update(args),
    },
    {
      name: "operation_get",
      description: "只读查询 operationId 对应任务的运行、待审批或最终结果；不会重新发送任务或批准操作。完成结果查询有效期为 15 分钟，最多 100 项（超限可提前失效）；清理在后续操作触发，不保证到期立即从内存删除；服务重启后失效。",
      inputSchema: objectSchema({ operationId: nonEmptyString }, ["operationId"]),
      handler: (args) => approvals.getOperation(args),
    },
    {
      name: "approval_list",
      description: "查看当前 App Server 进程中等待用户决定的审批请求。",
      inputSchema: objectSchema(),
      handler: () => ({ approvals: approvals.listPending() }),
    },
    {
      name: "approval_decide",
      description: "明确接受或拒绝一项待决审批；返回决定已提交，不等待整个任务完成。用 operation_get 查询后续状态，不要重复批准。",
      inputSchema: objectSchema({
        requestId: { type: ["string", "number"] },
        decision: { type: "string", enum: ["accept", "decline"] },
      }, ["requestId", "decision"]),
      handler: (args) => approvals.decide(args),
    },
  ];

  return registerTools(registry, [...botManagementTools(bots, groups), ...tools]);
}
