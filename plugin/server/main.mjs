import { pathToFileURL } from "node:url";
import { createApprovalManager } from "./approval-manager.mjs";
import { createBotService } from "./bot-service.mjs";
import { CodexAppServer } from "./codex-app-server.mjs";
import { createGroupService } from "./group-service.mjs";
import { createMemoryService } from "./memory-service.mjs";
import { createMcpServer } from "./mcp-protocol.mjs";
import { resolveDataPaths } from "./paths.mjs";
import { createStateStore } from "./state-store.mjs";
import { createToolRegistry, registerCodexBotTools } from "./tool-registry.mjs";

export function createRuntime({ input = process.stdin, output = process.stdout, log } = {}) {
  const paths = resolveDataPaths();
  const store = createStateStore({ paths });
  const appServer = new CodexAppServer();
  const approvals = createApprovalManager({ appServer });
  const bots = createBotService({ store, paths, appServer, approvalManager: approvals });
  const groups = createGroupService({ store, paths, appServer, approvalManager: approvals });
  const memory = createMemoryService({ paths, store });
  const registry = createToolRegistry();
  registerCodexBotTools(registry, { bots, groups, memory, approvals });
  const mcpServer = createMcpServer({ toolRegistry: registry, log });
  let transport;
  let closing;

  appServer.on("processError", (error) => {
    approvals.close(`Codex App Server stopped: ${error.message}`);
  });

  return Object.freeze({
    registry,
    services: Object.freeze({ paths, store, appServer, approvals, bots, groups, memory }),
    start() {
      transport = mcpServer.start({ input, output });
      return transport.closed;
    },
    close() {
      if (!closing) {
        transport?.close();
        approvals.close();
        closing = appServer.close();
      }
      return closing;
    },
  });
}

async function main() {
  const runtime = createRuntime();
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
