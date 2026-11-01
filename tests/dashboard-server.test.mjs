import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createDashboardServer } from '../plugin/server/dashboard-server.mjs';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';

async function fixture(t, approvals) {
  const server = createDashboardServer({
    store: { read: async () => ({ bots: [], groups: [] }) },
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
  assert.equal((await response.json()).status, 'completed');
  assert.deepEqual(calls, [{ requestId: 42, method: 'item/permissions/requestApproval', response: { permissions, scope: 'turn' } }]);
  const stale = await fetch(new URL('api/approval', url), { method: 'POST', headers, body: JSON.stringify({ requestId: listed.approvals[0].requestId, decision: 'accept' }) });
  assert.notEqual(stale.status, 200);
  assert.equal(calls.length, 1);
});
