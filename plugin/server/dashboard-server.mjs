import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const UI_FILE = fileURLToPath(new URL("../dashboard/index.html", import.meta.url));
const MAX_BODY_BYTES = 1_048_576;

function json(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function fail(response, error) {
  const message = error instanceof Error ? error.message : String(error);
  const status = error?.status || (error?.code === "CODEX_BOT_LOCK_BUSY"
    ? 409
    : /^(Unknown|No active|missing or expired)/i.test(message)
      ? 404
      : error instanceof TypeError
        ? 400
        : 500);
  json(response, status, { error: message });
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
    throw new TypeError("Content-Type must be application/json.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body exceeds 1 MiB.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("JSON body must be an object.");
    return value;
  } catch (error) {
    if (error instanceof SyntaxError) throw new TypeError("Request body must be valid JSON.");
    throw error;
  }
}

function safeNumber(value, fallback, max) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new TypeError("Pagination value must be a positive integer.");
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new TypeError("Pagination value is too large.");
  return Math.max(1, Math.min(number, max));
}

function isLoopback(address = "") {
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function publicState(state) {
  const bots = state.bots.map((bot) => ({ id: bot.id, name: bot.name, role: bot.role }));
  const botNames = new Map(bots.map((bot) => [bot.id, bot.name]));
  const groups = state.groups.map((group) => ({
    id: group.id,
    name: group.name,
    memberBotIds: [...group.memberBotIds],
    memberNames: group.memberBotIds.map((id) => botNames.get(id) ?? "已归档 Bot"),
    replyMode: group.replyMode,
    messageCount: group.messages.length,
    lastMessage: group.messages.at(-1) ?? null,
  }));
  return { bots, groups };
}

export function createDashboardServer({ store, bots, groups, approvals } = {}) {
  if (!store?.read || !bots?.sendMessage || !bots?.readMessages || !groups?.sendMessage || !approvals?.decide) {
    throw new TypeError("Dashboard requires the Codex-BOT state, Bot, group, and approval services.");
  }

  let server;
  let url;
  let opening;

  async function dispatch(request, response, context) {
    if (!isLoopback(request.socket.remoteAddress)) {
      json(response, 403, { error: "Dashboard accepts connections from this computer only." });
      return;
    }
    if (request.headers.host !== context.host && request.headers.host !== context.localhostHost) {
      json(response, 421, { error: "Invalid dashboard host." });
      return;
    }
    if (request.headers.origin && request.headers.origin !== context.origin) {
      json(response, 403, { error: "Cross-origin dashboard requests are not allowed." });
      return;
    }

    const requestUrl = new URL(request.url, context.origin);
    if (request.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/index.html")) {
      const html = await readFile(UI_FILE, "utf8");
      const nonce = randomBytes(18).toString("base64url");
      const page = html
        .replaceAll("__CODEX_BOT_TOKEN__", context.token)
        .replaceAll("__CODEX_BOT_NONCE__", nonce);
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      response.end(page);
      return;
    }

    if (!requestUrl.pathname.startsWith("/api/")) {
      json(response, 404, { error: "Not found." });
      return;
    }
    if (request.headers.authorization !== `Bearer ${context.token}`) {
      json(response, 401, { error: "Dashboard authorization required." });
      return;
    }

    try {
      if (request.method === "GET" && requestUrl.pathname === "/api/state") {
        json(response, 200, publicState(await store.read()));
        return;
      }
      if (request.method === "GET" && requestUrl.pathname === "/api/approvals") {
        json(response, 200, { approvals: approvals.listPending() });
        return;
      }
      const groupOperationsMatch = requestUrl.pathname.match(/^\/api\/groups\/([^/]+)\/operations$/);
      if (groupOperationsMatch && request.method === "GET") {
        const groupId = decodeURIComponent(groupOperationsMatch[1]);
        const state = await store.read();
        if (!state.groups.some((group) => group.id === groupId)) throw new Error(`Unknown group: ${groupId}`);
        json(response, 200, { operations: approvals.listGroupOperations({ groupId }) });
        return;
      }
      const botMatch = requestUrl.pathname.match(/^\/api\/bots\/([^/]+)\/messages$/);
      if (botMatch && request.method === "GET") {
        const result = await bots.readMessages({
          botId: decodeURIComponent(botMatch[1]),
          cursor: requestUrl.searchParams.get("cursor") ?? undefined,
          limit: safeNumber(requestUrl.searchParams.get("limit"), 30, 100),
        });
        json(response, 200, result);
        return;
      }
      if (botMatch && request.method === "POST") {
        const { message } = await readJson(request);
        json(response, 200, await bots.sendMessage({
          botId: decodeURIComponent(botMatch[1]),
          message,
        }));
        return;
      }
      const groupMatch = requestUrl.pathname.match(/^\/api\/groups\/([^/]+)\/messages$/);
      if (groupMatch && request.method === "GET") {
        const groupId = decodeURIComponent(groupMatch[1]);
        const state = await store.read();
        const group = state.groups.find((entry) => entry.id === groupId);
        if (!group) throw new Error(`Unknown group: ${groupId}`);
        const limit = safeNumber(requestUrl.searchParams.get("limit"), 50, 200);
        const beforeValue = requestUrl.searchParams.get("before");
        const before = beforeValue === null ? group.messages.length : Number(beforeValue);
        if (!Number.isSafeInteger(before) || before < 0 || before > group.messages.length) {
          throw new TypeError("Group history cursor is invalid.");
        }
        const start = Math.max(0, before - limit);
        json(response, 200, {
          messages: group.messages.slice(start, before),
          nextCursor: start > 0 ? String(start) : null,
        });
        return;
      }
      if (groupMatch && request.method === "POST") {
        const { message } = await readJson(request);
        json(response, 200, await groups.sendMessage({
          groupId: decodeURIComponent(groupMatch[1]),
          message,
        }));
        return;
      }
      const operationMatch = requestUrl.pathname.match(/^\/api\/operations\/([^/]+)$/);
      if (operationMatch && request.method === "GET") {
        json(response, 200, approvals.getOperation({ operationId: decodeURIComponent(operationMatch[1]) }));
        return;
      }
      if (request.method === "POST" && requestUrl.pathname === "/api/approval") {
        const { requestId, decision } = await readJson(request);
        json(response, 200, await approvals.decide({ requestId, decision }));
        return;
      }
      json(response, 404, { error: "Not found." });
    } catch (error) {
      fail(response, error);
    }
  }

  return Object.freeze({
    async open() {
      if (url) return { url };
      if (opening) return opening;
      opening = (async () => {
        const token = randomBytes(32).toString("base64url");
        const instance = createServer((request, response) => {
          const address = instance.address();
          const port = typeof address === "object" && address ? address.port : 0;
          const context = {
            token,
            port,
            host: `127.0.0.1:${port}`,
            localhostHost: `localhost:${port}`,
            origin: `http://127.0.0.1:${port}`,
          };
          void dispatch(request, response, context).catch((error) => {
            if (!response.headersSent) fail(response, error);
            else response.destroy();
          });
        });
        await new Promise((resolve, reject) => {
          instance.once("error", reject);
          instance.listen(0, "127.0.0.1", resolve);
        });
        const address = instance.address();
        if (!address || typeof address === "string") throw new Error("Could not determine the dashboard address.");
        server = instance;
        url = `http://127.0.0.1:${address.port}/`;
        return { url };
      })();
      try {
        return await opening;
      } finally {
        opening = null;
      }
    },
    async close() {
      const current = server;
      server = undefined;
      url = undefined;
      if (!current) return;
      current.closeAllConnections?.();
      await new Promise((resolve) => current.close(() => resolve()));
    },
  });
}
