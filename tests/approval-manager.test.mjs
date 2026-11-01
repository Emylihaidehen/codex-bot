import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fakeClient() {
  const calls = [];
  return { calls, async respondToApproval(request) { calls.push(request); } };
}
async function pendingOperation(manager, client, requestId = 1, params = {}, method = 'item/commandExecution/requestApproval') {
  const done = deferred();
  let report;
  const result = await manager.runOperation({
    kind: 'test', context: { appServer: client },
    execute: async ({ onApprovalRequest }) => {
      report = onApprovalRequest;
      report({ requestId, method, params });
      return done.promise;
    },
  });
  return { done, report, result, id: result.approvals[0].requestId };
}

test('identical upstream IDs on different clients retain independent approvals', async () => {
  const a = fakeClient(), b = fakeClient();
  const manager = createApprovalManager({ appServer: a });
  const first = await pendingOperation(manager, a, 7);
  const second = await pendingOperation(manager, b, 7);
  assert.notEqual(first.id, second.id);
  assert.equal(manager.listPending().length, 2);
  const decision = manager.decide({ requestId: second.id, decision: 'decline' });
  second.done.resolve('b complete');
  assert.equal((await decision).result, 'b complete');
  assert.deepEqual(b.calls, [{ requestId: 7, method: 'item/commandExecution/requestApproval', response: { decision: 'decline' } }]);
  assert.equal(a.calls.length, 0);
  assert.deepEqual(manager.listPending().map(x => x.requestId), [first.id]);
  const accept = manager.decide({ requestId: first.id, decision: 'accept' });
  first.done.resolve('a complete');
  await accept;
  assert.equal(a.calls[0].requestId, 7);
  assert.equal(manager.listPending().length, 0);
});

test('same-client duplicate notification is deduplicated; numeric and string IDs differ', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const first = await pendingOperation(manager, client, 1);
  first.report({ requestId: 1, method: 'item/commandExecution/requestApproval' });
  const second = await pendingOperation(manager, client, '1');
  assert.equal(manager.listPending().length, 2);
  manager.close(); first.done.resolve(); second.done.resolve();
  assert.equal(manager.listPending().length, 0);
});

test('public IDs do not accept upstream IDs and stale approvals cannot be decided', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client, 2);
  await assert.rejects(manager.decide({ requestId: 2, decision: 'accept' }), /missing or expired/);
  manager.close(); pending.done.resolve();
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'accept' }), /missing or expired/);
  assert.equal(client.calls.length, 0);
});

test('concurrent decisions cannot submit conflicting responses', async () => {
  const client = fakeClient(), gate = deferred();
  client.respondToApproval = async request => { client.calls.push(request); await gate.promise; };
  const manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client);
  const accepting = manager.decide({ requestId: pending.id, decision: 'accept' });
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'decline' }), /already being submitted/);
  assert.equal(client.calls.length, 1);
  gate.resolve(); pending.done.resolve(); await accepting;
});

test('permissions retain exact details and require explicit accept or decline', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const permissions = { network: { enabled: true }, fileSystem: { entries: [{ access: 'write', path: { path: '/test-only' } }] } };
  const params = { reason: 'r'.repeat(900), command: 'x'.repeat(900), cwd: '/test-only', grantRoot: '/test-only', permissions };
  const pending = await pendingOperation(manager, client, 1, params, 'item/permissions/requestApproval');
  assert.equal(client.calls.length, 0);
  const details = manager.listPending()[0].details;
  assert.equal(details.reason.length, 900);
  assert.equal(details.command.length, 900);
  assert.deepEqual(details.permissions, permissions);
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'automatic' }), /decision must/);
  assert.equal(client.calls.length, 0);
  const decision = manager.decide({ requestId: pending.id, decision: 'decline' });
  pending.done.resolve(); await decision;
  assert.deepEqual(client.calls[0].response, { permissions: {}, scope: 'turn' });
});

test('completed upstream IDs can be reused without reusing public approval IDs', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const a = await pendingOperation(manager, client, 3);
  const deciding = manager.decide({ requestId: a.id, decision: 'accept' });
  a.done.resolve(); await deciding;
  const b = await pendingOperation(manager, client, 3);
  assert.notEqual(a.id, b.id);
  assert.equal(manager.listPending().length, 1);
  manager.close(); b.done.resolve();
});

test('an externally completed operation expires approvals without a user decision', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client, 9);
  pending.done.resolve('cancelled upstream');
  await manager.waitForOperation(pending.result.operationId);
  assert.equal(manager.listPending().length, 0);
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'accept' }), /missing or expired/);
  const next = await pendingOperation(manager, client, 9);
  assert.notEqual(next.id, pending.id);
  assert.equal(manager.listPending().length, 1);
  assert.equal(client.calls.length, 0);
  manager.close(); next.done.resolve();
});

test('failed operations clean up pending approvals and upstream deduplication', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  let fail;
  const outcome = new Promise((_, reject) => { fail = reject; });
  const pending = await manager.runOperation({ kind: 'test', execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 9, method: 'item/commandExecution/requestApproval' });
    return outcome;
  } });
  const waiting = manager.waitForOperation(pending.operationId);
  fail(new Error('fake process exit'));
  await assert.rejects(waiting, /fake process exit/);
  assert.equal(manager.listPending().length, 0);
  const next = await pendingOperation(manager, client, 9);
  assert.equal(manager.listPending().length, 1);
  assert.equal(client.calls.length, 0);
  manager.close(); next.done.resolve();
});

test('upstream resolution expires only its originating client without sending any decision', async () => {
  const a = fakeClient(), b = fakeClient(), manager = createApprovalManager({ appServer: a });
  const first = await pendingOperation(manager, a, 4);
  const second = await pendingOperation(manager, b, 4);
  assert.equal(manager.expireRequest({ appServer: b, requestId: 4 }), true);
  assert.equal(manager.expireRequest({ appServer: b, requestId: 4 }), false);
  assert.deepEqual(manager.listPending().map(x => x.requestId), [first.id]);
  assert.equal(a.calls.length + b.calls.length, 0);
  await assert.rejects(manager.decide({ requestId: second.id, decision: 'accept' }), /missing or expired/);
  first.done.resolve(); second.done.resolve();
  await manager.waitForOperation(first.result.operationId);
  await manager.waitForOperation(second.result.operationId);
  manager.close();
});
