import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent, createServer, request } from 'node:http';
import { createManagementBridge, createManagementProxy, MANAGEMENT_TOOL_NAMES } from '../plugin/server/management-bridge.mjs';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';
import { createRuntime } from '../plugin/server/main.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const unpack = result => JSON.parse(result.content[0].text);
function services(sendMessage = async () => ({})) {
  return { bots: { listBots: async () => [{ id: 'chief' }], createBot: async args => args, archiveBot: async args => args }, groups: { listGroups: async () => [], createGroup: async args => args, sendMessage } };
}
async function setup(t, handlers) {
  const bridge = createManagementBridge(handlers || services());
  t.after(() => bridge.close());
  const descriptor = await bridge.open();
  const proxy = createManagementProxy(descriptor);
  t.after(() => proxy.close());
  return { bridge, proxy, descriptor };
}
function raw({ url, token }, tool, { method = 'POST', extraHeaders = {}, body = '{}', agent } = {}) {
  return new Promise((resolve, reject) => {
    // Node does not automatically frame a GET body. Without a byte length,
    // those bytes can corrupt the next request on a reused keep-alive socket.
    const req = request(new URL(`tools/${tool}`, url), { method, agent, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...extraHeaders } }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text }));
    });
    req.on('error', reject); req.end(body);
  });
}

test('raw HTTP helper frames GET and UTF-8 bodies on a reused keep-alive connection', async t => {
  const received = [];
  const sockets = [];
  const server = createServer((req, response) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      received.push({ method: req.method, length: req.headers['content-length'], body: Buffer.concat(chunks).toString('utf8') });
      sockets.push(req.socket);
      response.writeHead(req.method === 'GET' ? 404 : 400, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(async () => { agent.destroy(); await new Promise(resolve => server.close(resolve)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const descriptor = { url: `http://127.0.0.1:${server.address().port}/`, token: 'test-only' };
  const body = '["中文"]';
  assert.equal((await raw(descriptor, 'bot_list', { method: 'GET', agent })).status, 404);
  assert.equal((await raw(descriptor, 'bot_list', { body, agent })).status, 400);
  assert.deepEqual(received, [
    { method: 'GET', length: '2', body: '{}' },
    { method: 'POST', length: String(Buffer.byteLength(body)), body },
  ]);
  assert.equal(sockets[0], sockets[1], 'the framing regression must exercise the same connection');
});

test('only six management tools are proxied; no state or approval runtime exists in the child', async t => {
  const { descriptor, proxy } = await setup(t);
  assert.deepEqual(unpack(await proxy.bots.listBots()), [{ id: 'chief' }]);
  const runtime = createRuntime({ managementOnly: true, env: { CODEX_BOT_MANAGEMENT_BRIDGE_URL: descriptor.url, CODEX_BOT_MANAGEMENT_BRIDGE_TOKEN: descriptor.token } });
  t.after(() => runtime.close());
  assert.equal(runtime.services, undefined);
  assert.deepEqual(runtime.registry.listTools().map(x => x.name).sort(), [...MANAGEMENT_TOOL_NAMES].sort());
  assert.deepEqual(unpack(await runtime.registry.callTool('bot_list')), [{ id: 'chief' }]);
  assert.equal((await runtime.registry.callTool('approval_decide', {})).isError, true);
  for (const name of ['approval_decide', 'approval_list', 'operation_get', 'bot_send_message', 'memory_read', 'dashboard_open']) {
    await assert.rejects(proxy.call(name), /Unknown management tool/);
    assert.equal((await raw(descriptor, name)).status, 404);
  }
});

test('outsiders, browser origins, hostile hosts, malformed bodies and methods are rejected', async t => {
  const { descriptor } = await setup(t);
  assert.equal((await raw({ ...descriptor, token: 'wrong' }, 'bot_list')).status, 401);
  assert.equal((await raw(descriptor, 'bot_list', { extraHeaders: { Origin: 'https://example.test' } })).status, 403);
  assert.equal((await raw(descriptor, 'bot_list', { extraHeaders: { Host: 'evil.test' } })).status, 403);
  assert.equal((await raw(descriptor, 'bot_list', { method: 'GET' })).status, 404);
  assert.equal((await raw(descriptor, 'bot_list', { body: '[]' })).status, 400);
  assert.equal((await raw(descriptor, 'bot_list', { body: '{broken' })).status, 400);
  assert.equal((await raw(descriptor, 'bot_list', { extraHeaders: { 'Content-Type': 'text/plain' } })).status, 400);
});

test('delegated member approval remains parent-owned and only explicit parent denial resumes it', async t => {
  const done = deferred(), calls = [];
  const client = { async respondToApproval(value) { calls.push(value); done.resolve('denied'); } };
  const approvals = createApprovalManager({ appServer: client });
  t.after(() => approvals.close());
  const { proxy, descriptor } = await setup(t, services(async () => approvals.runOperation({ kind: 'group_message', context: { groupId: 'group-test' }, execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 8, method: 'item/commandExecution/requestApproval', params: { command: 'fake-command' } });
    return done.promise;
  } })));
  const pending = unpack(await proxy.groups.sendMessage({ groupId: 'group-test', message: 'task' }));
  assert.equal(pending.status, 'pending');
  assert.equal(approvals.listPending()[0].groupId, 'group-test');
  assert.equal(calls.length, 0);
  assert.equal((await raw(descriptor, 'approval_decide', { body: JSON.stringify({ requestId: pending.approvals[0].requestId, decision: 'accept' }) })).status, 404);
  assert.equal(calls.length, 0);
  const result = await approvals.decide({ requestId: pending.approvals[0].requestId, decision: 'decline' });
  assert.equal(result.status, 'accepted');
  assert.equal((await approvals.waitForOperation(result.operationId)).result, 'denied');
  assert.deepEqual(calls[0].response, { decision: 'decline' });
  assert.equal(approvals.listPending().length, 0);
});

test('proxy disconnect cannot approve or replay a parent-owned pending task', async t => {
  const entered = deferred(), release = deferred(), done = deferred();
  let invocations = 0;
  const calls = [];
  const client = { async respondToApproval(value) { calls.push(value); done.resolve(); } };
  const approvals = createApprovalManager({ appServer: client });
  t.after(() => approvals.close());
  const { proxy } = await setup(t, services(async () => {
    invocations++;
    const pending = await approvals.runOperation({ kind: 'group_message', execute: async ({ onApprovalRequest }) => {
      onApprovalRequest({ requestId: 1, method: 'item/commandExecution/requestApproval' });
      return done.promise;
    } });
    entered.resolve(); await release.promise; return pending;
  }));
  const outcome = proxy.groups.sendMessage({ message: 'one task' });
  const failed = assert.rejects(outcome, /outcome may be unknown/);
  await entered.promise;
  proxy.close(); await failed; release.resolve();
  assert.equal(invocations, 1);
  assert.equal(calls.length, 0);
  assert.equal(approvals.listPending().length, 1);
  const decision = approvals.decide({ requestId: approvals.listPending()[0].requestId, decision: 'decline' });
  await decision;
  assert.equal(calls.length, 1);
});

test('parent cancellation expires pending approvals, closes capability and does not autoapprove', async t => {
  const done = deferred(), calls = [];
  const client = { async respondToApproval(value) { calls.push(value); } };
  const approvals = createApprovalManager({ appServer: client });
  const { proxy, bridge, descriptor } = await setup(t, services(async () => approvals.runOperation({ kind: 'group_message', execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 1, method: 'item/commandExecution/requestApproval' });
    return done.promise;
  } })));
  const pending = unpack(await proxy.groups.sendMessage({ message: 'task' }));
  approvals.close('parent shutdown'); await bridge.close(); done.resolve();
  assert.equal(approvals.listPending().length, 0);
  assert.equal(calls.length, 0);
  await assert.rejects(approvals.decide({ requestId: pending.approvals[0].requestId, decision: 'accept' }), /expired/);
  await assert.rejects(proxy.bots.listBots(), /interrupted/);
  await assert.rejects(bridge.open(), /closed/);
  assert.equal((await createManagementBridge(services()).close()), undefined);
});

test('configuration fails closed; each bridge has distinct ephemeral credentials', async t => {
  assert.throws(() => createRuntime({ managementOnly: true, env: {} }), /parent management bridge/);
  for (const url of ['https://127.0.0.1:123/', 'http://example.test:123/', 'http://127.0.0.1:123/?secret=x']) {
    assert.throws(() => createManagementProxy({ url, token: 'x'.repeat(43) }), /Invalid parent/);
  }
  const a = await setup(t), b = await setup(t);
  assert.notEqual(a.descriptor.token, b.descriptor.token);
  assert.equal((await raw({ url: b.descriptor.url, token: a.descriptor.token }, 'bot_list')).status, 401);
  const opened = await Promise.all([a.bridge.open(), a.bridge.open()]);
  assert.deepEqual(opened[0], opened[1]);
});

test('real group service approvals reach the real parent Dashboard through the management proxy', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createGroupService } = await import('../plugin/server/group-service.mjs');
  const { createDashboardServer } = await import('../plugin/server/dashboard-server.mjs');
  const workspace = await mkdtemp(join(tmpdir(), 'codex-bot-bridge-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const state = { bots: [{ id: 'member', name: 'Member', workspace, groupThreadIds: {} }], groups: [{ id: 'group-test', name: 'Group', memberBotIds: ['member'], adminBotIds: ['member'], replyMode: 'all_sequential', messages: [] }] };
  const store = { read: async () => structuredClone(state), update: async fn => fn(state), withLock: async (_, fn) => fn() };
  const done = deferred(), calls = [];
  const appServer = {
    start: async () => {}, startThread: async () => ({ threadId: 'fake-group-thread' }), resumeThread: async () => {},
    runTurn: async ({ onApprovalRequest }) => {
      onApprovalRequest({ requestId: 81, method: 'item/commandExecution/requestApproval', params: { command: 'fake-group-action' } });
      await done.promise;
      return { status: 'completed', text: 'User decision received.' };
    },
    respondToApproval: async value => { calls.push(value); done.resolve(); },
  };
  const approvals = createApprovalManager({ appServer });
  t.after(() => approvals.close());
  const groups = createGroupService({ store, paths: { botWorkspace: () => workspace }, appServer, approvalManager: approvals });
  const handlers = { ...services(), groups };
  const { proxy } = await setup(t, handlers);
  const bots = { ...handlers.bots, sendMessage: async () => {}, readMessages: async () => ({ messages: [] }) };
  const dashboard = createDashboardServer({ store, bots, groups, approvals });
  const { url } = await dashboard.open();
  t.after(() => dashboard.close());
  const html = await (await fetch(url)).text();
  const token = html.match(/const TOKEN = "([^"]+)"/)[1];
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const pending = unpack(await proxy.groups.sendMessage({ groupId: 'group-test', message: 'Do the delegated task.' }));
  assert.equal(pending.status, 'pending');
  const progressUrl = new URL('api/groups/group-test/operations', url);
  const discovered = await (await fetch(progressUrl, { headers })).json();
  assert.equal(discovered.operations.length, 1);
  assert.equal(discovered.operations[0].status, 'pending');
  assert.equal(discovered.operations[0].progress.currentBotId, 'member');
  assert.deepEqual(discovered.operations[0].progress.queuedBotIds, []);
  assert.equal('approvals' in discovered.operations[0], false);
  const visible = await (await fetch(new URL('api/approvals', url), { headers })).json();
  assert.equal(visible.approvals.length, 1);
  assert.equal(visible.approvals[0].requestId, pending.approvals[0].requestId);
  assert.equal(visible.approvals[0].botId, 'member');
  assert.equal(visible.approvals[0].groupId, 'group-test');
  assert.equal(calls.length, 0);
  const decision = await fetch(new URL('api/approval', url), { method: 'POST', headers, body: JSON.stringify({ requestId: visible.approvals[0].requestId, decision: 'decline' }) });
  assert.equal(decision.status, 200);
  const acknowledged = await decision.json();
  assert.equal(acknowledged.status, 'accepted');
  await approvals.waitForOperation(acknowledged.operationId);
  const completed = await (await fetch(new URL(`api/operations/${acknowledged.operationId}`, url), { headers })).json();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result.replies.length, 1);
  const finalProgress = await (await fetch(progressUrl, { headers })).json();
  assert.equal(finalProgress.operations[0].status, 'completed');
  assert.deepEqual(finalProgress.operations[0].progress.completedBotIds, ['member']);
  assert.equal('result' in finalProgress.operations[0], false);
  assert.deepEqual(calls, [{ requestId: 81, method: 'item/commandExecution/requestApproval', response: { decision: 'decline' } }]);
  assert.equal(state.groups[0].messages.length, 2);
  assert.equal(approvals.listPending().length, 0);
});

test('parent runtime respects injected isolated data paths and upstream resolution events', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'codex-bot-parent-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createRuntime({ env: { CODEX_BOT_HOME: home } });
  t.after(() => runtime.close());
  assert.equal(runtime.services.paths.home, home);
  assert.equal(runtime.services.appServer.env.CODEX_BOT_HOME, home);
  const done = deferred();
  const result = await runtime.services.approvals.runOperation({ kind: 'test', execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 71, method: 'item/commandExecution/requestApproval' });
    return done.promise;
  } });
  runtime.services.appServer.emit('notification', { method: 'serverRequest/resolved', params: { requestId: 71 } });
  assert.equal(runtime.services.approvals.listPending().length, 0);
  done.resolve();
  await runtime.services.approvals.waitForOperation(result.operationId);
});

test('operation_get is a read-only owner tool and is not installed in the management proxy', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'codex-bot-operation-get-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createRuntime({ env: { CODEX_BOT_HOME: home } });
  t.after(() => runtime.close());
  const operation = await runtime.services.approvals.runOperation({ kind: 'test', execute: async () => ({ value: 42 }) });
  const result = unpack(await runtime.registry.callTool('operation_get', { operationId: operation.operationId }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.result, { value: 42 });
  assert.equal((await runtime.registry.callTool('operation_get', {})).isError, true);
  const { descriptor } = await setup(t);
  const proxyRuntime = createRuntime({ managementOnly: true, env: { CODEX_BOT_MANAGEMENT_BRIDGE_URL: descriptor.url, CODEX_BOT_MANAGEMENT_BRIDGE_TOKEN: descriptor.token } });
  t.after(() => proxyRuntime.close());
  assert.equal(proxyRuntime.registry.listTools().some(tool => tool.name === 'operation_get'), false);
  assert.equal((await proxyRuntime.registry.callTool('operation_get', { operationId: operation.operationId })).isError, true);
});
