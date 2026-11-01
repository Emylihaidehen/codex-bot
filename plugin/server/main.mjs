import { pathToFileURL } from "node:url";
import { createApprovalManager } from "./approval-manager.mjs";
import { createBotService } from "./bot-service.mjs";
import { CodexAppServer } from "./codex-app-server.mjs";
import { createDashboardServer } from "./dashboard-server.mjs";
import { createGroupService } from "./group-service.mjs";
import { createManagementBridge, createManagementProxy } from "./management-bridge.mjs";
import { createMemoryService } from "./memory-service.mjs";
import { createMcpServer } from "./mcp-protocol.mjs";
import { resolveDataPaths } from "./paths.mjs";
import { createStateStore } from "./state-store.mjs";
import { createToolRegistry, registerCodexBotManagementTools, registerCodexBotTools } from "./tool-registry.mjs";

export function createRuntime({ input = process.stdin, output = process.stdout, log, managementOnly = false, env = process.env } = {}) {
  if (managementOnly) {
    const proxy = createManagementProxy({
      url: env.CODEX_BOT_MANAGEMENT_BRIDGE_URL,
      token: env.CODEX_BOT_MANAGEMENT_BRIDGE_TOKEN,
    });
    const registry = createToolRegistry();
    registerCodexBotManagementTools(registry, proxy);
    const mcpServer = createMcpServer({ toolRegistry: registry, log });
    let transport;
    return Object.freeze({
      registry,
      start() { transport = mcpServer.start({ input, output }); return transport.closed; },
      async close() { transport?.close(); proxy.close(); },
    });
  }
  const paths = resolveDataPaths({ env });
  const store = createStateStore({ paths });
  const appServer = new CodexAppServer({ env });
  let managementBridge;
  const chiefAppServer = new CodexAppServer({ env, botManagementMcp: true, managementBridge: () => managementBridge.open() });
  const approvals = createApprovalManager({ appServer });
  const bots = createBotService({
    store,
    paths,
    appServer,
    appServerForBot: (bot) => bot.id === "chief" ? chiefAppServer : appServer,
    approvalManager: approvals,
  });
  const groups = createGroupService({ store, paths, appServer, approvalManager: approvals });
  const memory = createMemoryService({ paths, store });
  const dashboard = createDashboardServer({ store, bots, groups, approvals });
  const registry = createToolRegistry();
  registerCodexBotTools(registry, { bots, groups, memory, approvals, dashboard });
  managementBridge = createManagementBridge({ bots, groups });
  const mcpServer = createMcpServer({ toolRegistry: registry, log });
  let transport;
  let closing;

  for (const client of [appServer, chiefAppServer]) {
    client.on("notification", ({ method, params = {} }) => {
      if (method === "serverRequest/resolved") {
        const requestId = params.requestId ?? params.id;
        if (requestId !== undefined && requestId !== null) approvals.expireRequest({ appServer: client, requestId });
      }
    });
    client.on("processError", (error) => {
      approvals.close(`Codex App Server stopped: ${error.message}`);
    });
  }

  return Object.freeze({
    registry,
    services: Object.freeze({ paths, store, appServer, approvals, bots, groups, memory, dashboard }),
    start() {
      transport = mcpServer.start({ input, output });
      return transport.closed;
    },
    close() {
      if (!closing) {
        transport?.close();
        approvals.close();
        closing = Promise.all([managementBridge.close(), dashboard.close(), appServer.close(), chiefAppServer.close()]);
      }
      return closing;
    },
  });
}

async function main() {
  const managementOnly = process.argv.includes("--management-mcp");
  if (managementOnly && process.argv.includes("--dashboard")) throw new Error("Management proxy cannot start a Dashboard.");
  const runtime = createRuntime({ managementOnly });
  if (process.argv.includes("--dashboard")) {
    const { url } = await runtime.services.dashboard.open();
    process.stdout.write(`Codex-BOT 面板：${url}\n`);
    let resolveStop;
    const stopped = new Promise((resolve) => { resolveStop = resolve; });
    const stop = () => resolveStop();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await stopped;
    await runtime.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    return;
  }

  const finished = runtime.start();
  const stop = () => runtime.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await finished;
  await runtime.close();
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`[codex-bot] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
