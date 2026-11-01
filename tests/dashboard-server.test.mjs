import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createDashboardServer } from '../plugin/server/dashboard-server.mjs';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';

async function fixture(t, approvals, state = { bots: [], groups: [] }) {
  const server = createDashboardServer({
    store: { read: async () => state },
    bots: { sendMessage: async () => {}, readMessages: async () => ({ messages: [] }) },
    groups: { sendMessage: async () => {} }, approvals,
  });
  const { url } = await server.open();
  t.after(() => server.close());
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const text = await page.text();
  const token = text.match(/const TOKEN = "([^"]+)"/)[1];
  assert.notEqual(token, '__CODEX_BOT_TOKEN__');
  return { url, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

test('Dashboard authentication and cross-origin guards protect approval writes', async t => {
  let decisions = 0;
  const { url, headers } = await fixture(t, { listPending: () => [], decide: async () => { decisions++; return {}; } });
  const body = JSON.stringify({ requestId: 'example', decision: 'accept' });
  assert.equal((await fetch(new URL('api/approval', url), { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).status, 401);
  assert.equal((await fetch(new URL('api/approval', url), { method: 'POST', body, headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 403);
  // fetch normalizes Host; use the HTTP client to exercise an actual hostile header.
  const invalidHostStatus = await new Promise((resolve, reject) => {
    const req = request(new URL('api/approval', url), { method: 'POST', headers: { ...headers, Host: 'untrusted.example' } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    req.on('error', reject); req.end(body);
  });
  assert.equal(invalidHostStatus, 421);
  assert.equal(decisions, 0);
});

test('Dashboard lists full scope and routes the explicit public ID to original client ID', async t => {
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const calls = [];
  const client = { async respondToApproval(value) { calls.push(value); finish('approved'); } };
  const manager = createApprovalManager({ appServer: client });
  t.after(() => manager.close());
  const permissions = { network: { enabled: true }, fileSystem: { entries: [{ access: 'write', path: { path: '/fake-only' } }] } };
  const result = await manager.runOperation({ kind: 'test', execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 42, method: 'item/permissions/requestApproval', params: { permissions, reason: 'r'.repeat(1000) } });
    return done;
  } });
  const { url, headers } = await fixture(t, manager);
  const listed = await (await fetch(new URL('api/approvals', url), { headers })).json();
  assert.equal(listed.approvals[0].requestId, result.approvals[0].requestId);
  assert.equal(listed.approvals[0].details.reason.length, 1000);
  assert.deepEqual(listed.approvals[0].details.permissions, permissions);
  assert.equal(calls.length, 0);
  const response = await fetch(new URL('api/approval', url), { method: 'POST', headers, body: JSON.stringify({ requestId: listed.approvals[0].requestId, decision: 'accept' }) });
  assert.equal(response.status, 200);
  const acknowledgement = await response.json();
  assert.equal(acknowledgement.status, 'accepted');
  await manager.waitForOperation(acknowledgement.operationId);
  const polled = await (await fetch(new URL(`api/operations/${acknowledgement.operationId}`, url), { headers })).json();
  assert.equal(polled.status, 'completed');
  assert.equal(polled.result, 'approved');
  assert.deepEqual(calls, [{ requestId: 42, method: 'item/permissions/requestApproval', response: { permissions, scope: 'turn' } }]);
  const stale = await fetch(new URL('api/approval', url), { method: 'POST', headers, body: JSON.stringify({ requestId: listed.approvals[0].requestId, decision: 'accept' }) });
  assert.notEqual(stale.status, 200);
  assert.equal(calls.length, 1);
});

test('operation polling is authenticated, context-specific, read-only and returns expiry', async t => {
  const client = { respondToApproval: async () => { throw new Error('polling must not submit decisions'); } };
  const manager = createApprovalManager({ appServer: client });
  t.after(() => manager.close());
  const bot = await manager.runOperation({ kind: 'bot_message', context: { botId: 'private-bot' }, execute: async () => ({ text: 'private result' }) });
  const group = await manager.runOperation({ kind: 'group_message', context: { groupId: 'public-group' }, execute: async () => ({ replies: ['group result'] }) });
  const { url, headers } = await fixture(t, manager);
  assert.equal((await fetch(new URL(`api/operations/${bot.operationId}`, url))).status, 401);
  assert.equal((await fetch(new URL(`api/operations/${bot.operationId}`, url), { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  const snapshot = await (await fetch(new URL(`api/operations/${group.operationId}`, url), { headers })).json();
  assert.equal(snapshot.groupId, 'public-group');
  assert.equal(snapshot.botId, undefined);
  assert.deepEqual(snapshot.result, { replies: ['group result'] });
  assert.equal(JSON.stringify(snapshot).includes('private result'), false);
  assert.equal((await fetch(new URL('api/operations/not-existing', url), { headers })).status, 404);
  assert.equal((await fetch(new URL(`api/operations/${group.operationId}`, url), { method: 'POST', headers, body: '{}' })).status, 404);
});


test('group progress discovery is authenticated, read-only and strictly group-scoped', async t => {
  const manager = createApprovalManager({ appServer: { respondToApproval: async () => assert.fail('no decisions') } });
  t.after(() => manager.close());
  await manager.runOperation({ kind: 'group_message', context: { groupId: 'g' }, execute: async ({ onProgress }) => {
    onProgress({ stage: 'finished', lastActivity: 'finished' }); return { text: 'sensitive result' };
  } });
  await manager.runOperation({ kind: 'bot_message', context: { botId: 'private' }, execute: async () => 'private result' });
  const { url, headers } = await fixture(t, manager, { bots: [], groups: [{ id: 'g' }, { id: 'other' }] });
  const endpoint = new URL('api/groups/g/operations', url);
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(endpoint, { headers, method: 'POST', body: '{}' })).status, 404);
  const data = await (await fetch(endpoint, { headers })).json();
  assert.equal(data.operations.length, 1);
  assert.equal(data.operations[0].groupId, 'g');
  assert.equal(data.operations[0].status, 'completed');
  assert.equal(/sensitive|private|result/.test(JSON.stringify(data)), false);
  assert.deepEqual(await (await fetch(new URL('api/groups/other/operations', url), { headers })).json(), { operations: [] });
  assert.equal((await fetch(new URL('api/groups/missing/operations', url), { headers })).status, 404);
});
