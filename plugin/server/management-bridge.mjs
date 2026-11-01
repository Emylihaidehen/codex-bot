import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { createToolRegistry, registerCodexBotManagementTools } from './tool-registry.mjs';

// This capability deliberately cannot approve requests, read private chats, or edit memory.
export const MANAGEMENT_TOOL_NAMES = Object.freeze([
  'bot_list', 'bot_create', 'bot_archive', 'group_list', 'group_create', 'group_send_message',
]);
const ALLOWED = new Set(MANAGEMENT_TOOL_NAMES);
const MAX_BODY = 1_048_576;
const MAX_RESPONSE = 8 * 1_048_576;

function send(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}
function authorized(header, token) {
  if (typeof header !== 'string') return false;
  const a = Buffer.from(header), b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    throw new TypeError('Content-Type must be application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new TypeError('Management request exceeds 1 MiB.');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Tool arguments must be an object.');
  return value;
}

/** Parent-owned, ephemeral management-only capability. Never expose Dashboard credentials. */
export function createManagementBridge({ bots, groups }) {
  const registry = createToolRegistry();
  registerCodexBotManagementTools(registry, { bots, groups });
  let server, opening, descriptor;
  let closed = false;
  const sockets = new Set();

  return Object.freeze({
    async open() {
      if (closed) throw new Error('Management bridge is closed.');
      if (descriptor) return { ...descriptor };
      if (opening) return opening;
      opening = (async () => {
        const token = randomBytes(32).toString('base64url');
        const instance = createServer((request, response) => {
          void (async () => {
            const port = instance.address()?.port;
            if (closed) return send(response, 503, { error: 'Management bridge is closed.' });
            if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== `127.0.0.1:${port}`) {
              return send(response, 403, { error: 'Invalid management bridge peer.' });
            }
            // No browser caller, including the Dashboard, should use this capability.
            if (request.headers.origin) return send(response, 403, { error: 'Browser requests are not allowed.' });
            if (!authorized(request.headers.authorization, token)) return send(response, 401, { error: 'Management authorization required.' });
            const match = request.url?.match(/^\/tools\/([a-z_]+)$/);
            if (request.method !== 'POST' || !match || !ALLOWED.has(match[1])) {
              return send(response, 404, { error: 'Unknown management tool.' });
            }
            let args;
            try { args = await readBody(request); }
            catch { return send(response, 400, { error: 'Invalid management request body.' }); }
            if (closed) return send(response, 503, { error: 'Management bridge is closed.' });
            // Disconnecting the proxy must not approve, deny, or replay the operation.
            // The parent owns the operation and its user-visible pending approvals.
            const result = await registry.callTool(match[1], args);
            send(response, 200, result);
          })().catch(() => send(response, 500, { error: 'Management call failed.' }));
        });
        server = instance;
        instance.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
        await new Promise((resolve, reject) => {
          instance.once('error', reject);
          instance.listen(0, '127.0.0.1', resolve);
        });
        if (closed) {
          await new Promise(resolve => instance.close(resolve));
          throw new Error('Management bridge is closed.');
        }
        descriptor = { url: `http://127.0.0.1:${instance.address().port}/`, token };
        return { ...descriptor };
      })();
      try { return await opening; } finally { opening = null; }
    },
    async close() {
      closed = true;
      descriptor = null;
      for (const socket of sockets) socket.destroy();
      const current = server;
      if (current?.listening) await new Promise(resolve => current.close(resolve));
      if (opening) await opening.catch(() => {});
    },
  });
}

/** A management subprocess is only a proxy. It has no local approval manager or state store. */
export function createManagementProxy({ url, token, timeoutMs = 900_000 } = {}) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error('A parent management bridge is required.'); }
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password || !/^[A-Za-z0-9_-]{43}$/.test(token || '')) {
    throw new Error('Invalid parent management bridge configuration.');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid management timeout.');
  const pending = new Set();
  let closed = false;
  async function call(name, args = {}) {
    if (closed) throw new Error('Management proxy is closed.');
    if (!ALLOWED.has(name)) throw new Error('Unknown management tool.');
    const body = JSON.stringify(args);
    if (Buffer.byteLength(body) > MAX_BODY) throw new TypeError('Management request exceeds 1 MiB.');
    return new Promise((resolve, reject) => {
      const req = httpRequest(new URL(`tools/${name}`, endpoint), {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_RESPONSE) req.destroy(new Error('Management response is too large.'));
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new Error('Management connection interrupted; outcome may be unknown. Do not retry automatically.')));
        response.on('end', () => {
          if (response.statusCode !== 200) return reject(new Error(`Management request rejected (${response.statusCode}).`));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new Error('Invalid management response.')); }
        });
      });
      pending.add(req);
      const timer = setTimeout(() => req.destroy(new Error('Management request timed out; outcome may be unknown. Do not retry automatically.')), timeoutMs);
      req.on('error', () => reject(new Error('Management connection interrupted; outcome may be unknown. Do not retry automatically.')));
      req.on('close', () => { pending.delete(req); clearTimeout(timer); });
      req.end(body);
    });
  }
  return Object.freeze({
    call,
    bots: { listBots: args => call('bot_list', args), createBot: args => call('bot_create', args), archiveBot: args => call('bot_archive', args) },
    groups: { listGroups: args => call('group_list', args), createGroup: args => call('group_create', args), sendMessage: args => call('group_send_message', args) },
    close() { closed = true; for (const request of pending) request.destroy(); },
  });
}
