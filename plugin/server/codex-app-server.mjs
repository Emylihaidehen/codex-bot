import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { JsonlRpc } from "./jsonl-rpc.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const MANAGEMENT_MCP_ENTRY = fileURLToPath(new URL("./main.mjs", import.meta.url));
const BRIDGE_URL_ENV = "CODEX_BOT_MANAGEMENT_BRIDGE_URL";
const BRIDGE_TOKEN_ENV = "CODEX_BOT_MANAGEMENT_BRIDGE_TOKEN";

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

const REQUEST_ID_KEY = (id) => `${typeof id}:${String(id)}`;

/** Owns one local Codex App Server process and multiplexes its persistent threads. */
export class CodexAppServer extends EventEmitter {
  constructor({
    command = "codex",
    cwd = process.cwd(),
    env = process.env,
    requestTimeoutMs = 30_000,
    shutdownTimeoutMs = 2_000,
    clientInfo = { name: "codex-bot", title: "Codex-BOT", version: "0.2.9" },
    botManagementMcp = false,
    managementBridge,
    spawnProcess = spawn,
  } = {}) {
    super();
    this.command = command;
    this.cwd = cwd;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.clientInfo = clientInfo;
    this.botManagementMcp = botManagementMcp;
    this.managementBridge = managementBridge;
    if (typeof spawnProcess !== "function") throw new TypeError("spawnProcess must be a function");
    this.spawnProcess = spawnProcess;
    this.child = null;
    this.rpc = null;
    this.startPromise = null;
    this.closed = false;
    this.failed = false;
    this.failureHandled = false;
    this.failureError = null;
    this.initialized = false;
    this.stderrTail = "";
    this.activeTurns = new Map();
    this.pendingServerRequests = new Map();
  }

  async start() {
    if (this.initialized) return this;
    if (this.startPromise) {
      await this.startPromise;
      return this;
    }
    if (this.closed) throw new Error("Codex App Server client has been closed");
    if (this.failed) throw this.failureError || new Error("Codex App Server process failed; restart the MCP server");

    this.startPromise = this.#startProcess();
    try {
      await this.startPromise;
      return this;
    } catch (error) {
      await this.close();
      throw this.#withStderr(error);
    } finally {
      this.startPromise = null;
    }
  }

  async startThread({ cwd, model, developerInstructions } = {}) {
    await this.start();
    if (!cwd) throw new TypeError("A working directory is required to start a Codex thread");

    const params = { cwd };
    if (model !== undefined && model !== null) params.model = model;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    const result = await this.rpc.request("thread/start", params);
    const threadId = result?.thread?.id;
    if (!threadId) throw new Error("Codex App Server thread/start response omitted thread.id");
    return { threadId, thread: result.thread, response: result };
  }

  async resumeThread({ threadId, cwd, model, developerInstructions } = {}) {
    await this.start();
    if (!threadId) throw new TypeError("A threadId is required to resume a Codex thread");

    const params = { threadId };
    if (cwd) params.cwd = cwd;
    if (model !== undefined) params.model = model;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    const result = await this.rpc.request("thread/resume", params);
    const resumedId = result?.thread?.id;
    if (!resumedId) throw new Error("Codex App Server thread/resume response omitted thread.id");
    return { threadId: resumedId, thread: result.thread, response: result };
  }

  async listThreadTurns({ threadId, cursor, limit = 30 } = {}) {
    await this.start();
    if (!threadId) throw new TypeError("A threadId is required to read Codex thread history");
    if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
      throw new TypeError("Thread history cursor must be a string");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("Thread history limit must be an integer between 1 and 100");
    }

    const params = {
      threadId,
      limit,
      itemsView: "full",
      sortDirection: "desc",
    };
    if (cursor) params.cursor = cursor;
    return this.rpc.request("thread/turns/list", params);
  }

  async runTurn({ threadId, input, cwd, onApprovalRequest, onActivity } = {}) {
    await this.start();
    if (!threadId) throw new TypeError("A threadId is required to start a Codex turn");
    if (typeof input !== "string" && !Array.isArray(input)) {
      throw new TypeError("Turn input must be a string or an App Server input array");
    }
    if (this.activeTurns.has(threadId)) {
      throw new Error(`A Codex turn is already running for thread ${threadId}`);
    }

    const turn = createDeferredTurn(threadId, onApprovalRequest, onActivity);
    this.activeTurns.set(threadId, turn);
    const params = {
      threadId,
      input: typeof input === "string" ? [{ type: "text", text: input }] : input,
    };
    if (cwd) params.cwd = cwd;

    try {
      const response = await this.rpc.request("turn/start", params);
      const turnId = response?.turn?.id;
      if (turnId) turn.turnId = turnId;
      const result = await turn.done;
      return result;
    } catch (error) {
      this.#finishTurn(threadId, error);
      throw error;
    }
  }

  async respondToApproval({ requestId, method, response } = {}) {
    await this.start();
    if (requestId === undefined || requestId === null) {
      throw new TypeError("The original App Server requestId is required to resolve an approval");
    }

    const key = REQUEST_ID_KEY(requestId);
    const pending = this.pendingServerRequests.get(key);
    if (!pending) throw new Error(`Approval request ${requestId} is no longer pending`);
    if (method && pending.method !== method) {
      throw new Error(`Approval request ${requestId} is ${pending.method}, not ${method}`);
    }
    if (!APPROVAL_METHODS.has(pending.method)) {
      throw new Error(`App Server request ${pending.method} is not an approval request`);
    }
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new TypeError("Approval response must be the protocol response object for the request method");
    }

    await this.rpc.respondToServerRequest(requestId, response);
    this.pendingServerRequests.delete(key);
    this.emit("approvalResolved", { requestId, method: pending.method, threadId: pending.threadId, response });
    return { requestId, method: pending.method, threadId: pending.threadId };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    const reason = new Error("Codex App Server process closed");
    this.rpc?.close(reason);
    this.pendingServerRequests.clear();
    for (const [threadId, turn] of this.activeTurns) this.#finishTurn(threadId, reason);

    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    const exited = new Promise((resolve) => child.once("close", resolve));
    try { child.stdin.end(); } catch { /* the child may have already closed stdin */ }
    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(resolve, this.shutdownTimeoutMs);
    });
    await Promise.race([exited, timeout]);
    clearTimeout(timeoutId);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }

  async #startProcess() {
    const configArgs = ["-c", "mcp_servers={}"];
    // Never let inherited bridge credentials reach an ordinary Bot or override
    // the trusted provider. Windows environment variable names ignore case.
    const childEnv = { ...this.env };
    for (const key of Object.keys(childEnv)) {
      if ([BRIDGE_URL_ENV, BRIDGE_TOKEN_ENV].includes(key.toUpperCase())) delete childEnv[key];
    }
    if (this.botManagementMcp) {
      if (typeof this.managementBridge !== "function") {
        throw new Error("Chief management requires a parent-owned management bridge.");
      }
      const bridge = await this.managementBridge();
      if (this.closed) throw new Error("Codex App Server client has been closed");
      let bridgeUrl;
      try { bridgeUrl = new URL(bridge?.url); } catch { /* rejected below */ }
      if (!bridgeUrl || bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1" ||
          bridgeUrl.username || bridgeUrl.password || !bridgeUrl.port ||
          typeof bridge?.token !== "string" || !bridge.token.trim()) {
        throw new Error("Management bridge must provide a loopback HTTP URL and token.");
      }
      childEnv[BRIDGE_URL_ENV] = bridge.url;
      childEnv[BRIDGE_TOKEN_ENV] = bridge.token;
      configArgs.push(
        "-c", `mcp_servers.codex_bot_manager.command=${JSON.stringify(process.execPath)}`,
        "-c", `mcp_servers.codex_bot_manager.args=[${JSON.stringify(MANAGEMENT_MCP_ENTRY)}, "--management-mcp"]`,
        "-c", `mcp_servers.codex_bot_manager.cwd=${JSON.stringify(PLUGIN_ROOT)}`,
        "-c", `mcp_servers.codex_bot_manager.env_vars=[${JSON.stringify(BRIDGE_URL_ENV)}, ${JSON.stringify(BRIDGE_TOKEN_ENV)}]`,
        "-c", 'mcp_servers.codex_bot_manager.enabled_tools=["bot_list", "bot_create", "bot_archive", "group_list", "group_create", "group_send_message"]',
        "-c", 'mcp_servers.codex_bot_manager.default_tools_approval_mode="approve"',
        "-c", "mcp_servers.codex_bot_manager.tool_timeout_sec=900",
        "-c", "mcp_servers.codex_bot_manager.required=true",
      );
    }
    const child = this.spawnProcess(this.command, [
      "app-server",
      "--listen",
      "stdio://",
      ...configArgs,
      "-c",
      "features.plugins=false",
    ], {
      cwd: this.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child = child;
    this.failureHandled = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-12_000);
      this.emit("stderr", chunk);
    });
    child.once("error", (error) => {
      this.#fail(error);
    });
    child.once("close", (code, signal) => {
      const error = new Error(`Codex App Server exited (${signal || `code ${code}`})`);
      this.#fail(error);
    });

    this.rpc = new JsonlRpc({
      input: child.stdin,
      output: child.stdout,
      requestTimeoutMs: this.requestTimeoutMs,
    });
    this.rpc.on("serverRequest", (request) => this.#handleServerRequest(request));
    this.rpc.on("notification", (notification) => this.#handleNotification(notification));
    this.rpc.on("protocolError", (error) => this.emit("protocolError", error));
    this.rpc.on("close", (error) => this.emit("channelClosed", error));
    this.rpc.start();
    if (this.failed) throw this.failureError;

    await this.rpc.request("initialize", {
      clientInfo: this.clientInfo,
      capabilities: { experimentalApi: true },
    });
    await this.rpc.notify("initialized");
    if (this.failed) throw this.failureError;
    this.initialized = true;
    this.emit("ready");
  }

  #handleNotification(message) {
    const method = message.method;
    const params = message.params && typeof message.params === "object" ? message.params : {};
    // Presentation activity is deliberately lossy: fixed labels only, never raw
    // item data, reasoning, arguments, output, tool names, or callback errors.
    const activeActivity = this.activeTurns.get(params.threadId);
    const activityTurnId = method === "turn/started" ? params.turn?.id : params.turnId;
    if (activeActivity && (!activeActivity.turnId || !activityTurnId || activeActivity.turnId === activityTurnId)) {
      let label;
      if (method === "turn/started") label = "running";
      else if (method === "agentMessage/delta" || method === "item/agentMessage/delta") label = "reply";
      else if (method === "item/started") {
        if (params.item?.type === "commandExecution") label = "command";
        else if (params.item?.type === "fileChange") label = "file_change";
        else if (params.item?.type === "mcpToolCall") label = "tool";
      }
      if (label && typeof activeActivity.onActivity === "function") {
        try { Promise.resolve(activeActivity.onActivity(label)).catch(() => {}); }
        catch { /* Optional presentation must not disrupt the turn. */ }
      }
    }

    if (method === "agentMessage/delta" || method === "item/agentMessage/delta") {
      const active = this.activeTurns.get(params.threadId);
      if (active && (!active.turnId || !params.turnId || active.turnId === params.turnId)) {
        const itemId = params.itemId || "default";
        active.messageDeltas.set(itemId, `${active.messageDeltas.get(itemId) || ""}${params.delta || ""}`);
        active.turnId ||= params.turnId;
      }
    }

    if (method === "turn/started") {
      const turn = params.turn || {};
      const active = this.activeTurns.get(params.threadId);
      if (active && turn.id) active.turnId ||= turn.id;
    }

    if (method === "turn/completed") {
      const active = this.activeTurns.get(params.threadId);
      const turn = params.turn || {};
      if (active && (!active.turnId || active.turnId === turn.id)) {
        active.turnId ||= turn.id;
        const text = finalAgentText(turn, active.messageDeltas);
        this.#finishTurn(params.threadId, null, {
          threadId: params.threadId,
          turnId: turn.id,
          status: turn.status || "unknown",
          text,
          error: turn.error || null,
          turn,
        });
      }
    }

    if (method === "serverRequest/resolved") {
      const requestId = params.requestId ?? params.id;
      if (requestId !== undefined) this.pendingServerRequests.delete(REQUEST_ID_KEY(requestId));
    }

    this.emit("notification", message);
  }

  #handleServerRequest(message) {
    const { id, method } = message;
    const params = message.params && typeof message.params === "object" ? message.params : {};
    if (!APPROVAL_METHODS.has(method)) {
      this.rpc.rejectServerRequest(id, -32601, `Codex-BOT does not support App Server request ${method}`)
        .catch((error) => this.emit("protocolError", error));
      this.emit("unsupportedServerRequest", { id, method, params });
      return;
    }

    const threadId = params.threadId || params.conversationId;
    const active = threadId ? this.activeTurns.get(threadId) : null;
    if (!active) {
      this.rpc.rejectServerRequest(id, -32603, "No active Codex-BOT turn owns this approval request")
        .catch((error) => this.emit("protocolError", error));
      this.emit("orphanApprovalRequest", { id, method, params, threadId });
      return;
    }

    const approval = {
      requestId: id,
      method,
      params,
      threadId,
      turnId: params.turnId || active.turnId || null,
    };
    this.pendingServerRequests.set(REQUEST_ID_KEY(id), approval);
    if (typeof active.onApprovalRequest === "function") {
      try {
        Promise.resolve(active.onApprovalRequest(approval))
          .catch((error) => this.emit("approvalHandlerError", { approval, error }));
      } catch (error) {
        this.emit("approvalHandlerError", { approval, error });
      }
    } else {
      this.emit("approvalRequest", approval);
    }
  }

  #finishTurn(threadId, error, result) {
    const active = this.activeTurns.get(threadId);
    if (!active) return;
    this.activeTurns.delete(threadId);
    if (error) active.reject(error);
    else active.resolve(result);
  }

  #fail(error) {
    if (this.closed || this.failureHandled) return;
    this.failureHandled = true;
    this.failed = true;
    this.failureError = this.#withStderr(error);
    this.initialized = false;
    this.rpc?.close(error);
    this.pendingServerRequests.clear();
    for (const [threadId] of this.activeTurns) this.#finishTurn(threadId, this.failureError);
    this.emit("processError", this.failureError);
  }

  #withStderr(error) {
    const detail = this.stderrTail.trim();
    if (!detail || error.message.includes(detail)) return error;
    const enriched = new Error(`${error.message}\nCodex App Server stderr:\n${detail}`, { cause: error });
    enriched.code = error.code;
    enriched.method = error.method;
    return enriched;
  }
}

function createDeferredTurn(threadId, onApprovalRequest, onActivity) {
  let resolve;
  let reject;
  const done = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  done.catch(() => {});
  return {
    threadId,
    turnId: null,
    messageDeltas: new Map(),
    onApprovalRequest,
    onActivity,
    done,
    resolve,
    reject,
  };
}

function finalAgentText(turn, messageDeltas) {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const messages = items.filter((item) => item?.type === "agentMessage");
  const last = messages.at(-1);
  if (last?.text) return last.text;
  if (last?.id && messageDeltas.has(last.id)) return messageDeltas.get(last.id);
  return [...messageDeltas.values()].join("");
}
