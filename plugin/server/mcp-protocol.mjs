import { createInterface } from "node:readline";

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
]);

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function isRequestId(id) {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

function writeMessage(output, message) {
  output.write(`${JSON.stringify(message)}\n`);
}

function protocolVersionFor(params) {
  const requested = params?.protocolVersion;
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}

function toolArgsFrom(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new TypeError("Tool call parameters must be an object.");
  }
  if (typeof params.name !== "string" || params.name.trim() === "") {
    throw new TypeError("Tool call requires a non-empty name.");
  }
  const args = params.arguments ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("Tool arguments must be a JSON object.");
  }
  return { name: params.name, args };
}

export function createMcpServer({
  toolRegistry,
  serverInfo = { name: "codex-bot", version: "0.2.3" },
  log = (message) => process.stderr.write(`[codex-bot] ${message}\n`),
} = {}) {
  if (!toolRegistry || typeof toolRegistry.listTools !== "function" || typeof toolRegistry.callTool !== "function") {
    throw new TypeError("A tool registry with listTools() and callTool() is required.");
  }

  let initializeStarted = false;
  let initialized = false;
  let inputInterface;
  let output;
  let closed = false;

  async function dispatch(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      log("Ignoring malformed JSON-RPC message.");
      return;
    }

    const includesId = Object.hasOwn(message, "id");
    const hasId = includesId && isRequestId(message.id);
    if (message.jsonrpc !== "2.0") {
      if (hasId || includesId) writeMessage(output, errorResponse(hasId ? message.id : null, -32600, "Invalid Request: jsonrpc must be '2.0'."));
      else log("Ignoring malformed JSON-RPC notification.");
      return;
    }
    if (includesId && !hasId) {
      writeMessage(output, errorResponse(null, -32600, "Invalid Request: id must be a string or finite number."));
      return;
    }
    const id = hasId ? message.id : null;
    if (typeof message.method !== "string") {
      if (hasId) writeMessage(output, errorResponse(id, -32600, "Invalid Request: missing method."));
      return;
    }

    const isNotification = !hasId;
    if (
      !initialized &&
      message.method !== "initialize" &&
      message.method !== "ping" &&
      message.method !== "notifications/initialized"
    ) {
      if (!isNotification) writeMessage(output, errorResponse(id, -32002, "Server not initialized."));
      return;
    }

    try {
      switch (message.method) {
        case "initialize": {
          if (!hasId) return;
          if (initializeStarted) {
            writeMessage(output, errorResponse(id, -32600, "Server has already been initialized."));
            return;
          }
          const params = message.params ?? {};
          initializeStarted = true;
          writeMessage(output, response(id, {
            protocolVersion: protocolVersionFor(params),
            capabilities: { tools: { listChanged: false } },
            serverInfo,
          }));
          return;
        }
        case "notifications/initialized":
          if (initializeStarted) initialized = true;
          return;
        case "notifications/cancelled":
          return;
        case "ping":
          if (!isNotification) writeMessage(output, response(id, {}));
          return;
        case "tools/list":
          if (!isNotification) writeMessage(output, response(id, { tools: toolRegistry.listTools() }));
          return;
        case "tools/call": {
          if (isNotification) return;
          const { name, args } = toolArgsFrom(message.params);
          const result = await toolRegistry.callTool(name, args);
          writeMessage(output, response(id, result));
          return;
        }
        case "notifications/progress":
        case "notifications/message":
          return;
        default:
          if (!isNotification) writeMessage(output, errorResponse(id, -32601, `Method not found: ${message.method}`));
      }
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      if (!isNotification) writeMessage(output, errorResponse(id, -32602, messageText));
      else log(`Notification ${message.method} failed: ${messageText}`);
    }
  }

  return Object.freeze({
    start({ input = process.stdin, output: outputStream = process.stdout } = {}) {
      if (inputInterface) throw new Error("MCP server is already started.");
      output = outputStream;
      inputInterface = createInterface({ input, crlfDelay: Infinity, terminal: false });
      inputInterface.on("line", (line) => {
        if (line.trim() === "") return;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          writeMessage(output, errorResponse(null, -32700, "Parse error."));
          return;
        }
        void dispatch(message).catch((error) => {
          const messageText = error instanceof Error ? error.message : String(error);
          log(`Request dispatch failed: ${messageText}`);
        });
      });
      inputInterface.on("close", () => {
        closed = true;
      });
      return Object.freeze({
        closed: new Promise((resolve) => inputInterface.once("close", resolve)),
        close() {
          if (!closed) inputInterface.close();
        },
      });
    },
  });
}
