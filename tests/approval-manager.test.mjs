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
  assert.equal((await decision).status, 'accepted');
  assert.equal((await manager.waitForOperation(second.result.operationId)).result, 'b complete');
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

test('decision acknowledges before long-running work completes and retained result is queryable', { timeout: 1000 }, async t => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client);
  t.after(() => { manager.close(); pending.done.resolve(); });
  const ack = await manager.decide({ requestId: pending.id, decision: 'accept' });
  assert.equal(ack.status, 'accepted');
  assert.equal(ack.decision, 'accept');
  assert.equal(ack.operationId, pending.result.operationId);
  assert.equal(ack.operation.status, 'running');
  assert.equal(manager.getOperation({ operationId: ack.operationId }).status, 'running');
  assert.equal(client.calls.length, 1);
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'accept' }), /missing or expired/);
  assert.equal(client.calls.length, 1);
  pending.done.resolve({ value: 'finished later' });
  await manager.waitForOperation(ack.operationId);
  const snapshot = manager.getOperation({ operationId: ack.operationId });
  assert.equal(snapshot.status, 'completed');
  assert.deepEqual(snapshot.result, { value: 'finished later' });
  snapshot.result.value = 'mutated by caller';
  assert.equal(manager.getOperation({ operationId: ack.operationId }).result.value, 'finished later');
});

test('next approval is separately discoverable and never autoapproved', { timeout: 1000 }, async t => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client);
  t.after(() => { manager.close(); pending.done.resolve(); });
  const first = await manager.decide({ requestId: pending.id, decision: 'accept' });
  pending.report({ requestId: 2, method: 'item/fileChange/requestApproval', params: { reason: 'second distinct request' } });
  const status = manager.getOperation({ operationId: first.operationId });
  assert.equal(status.status, 'pending');
  assert.equal(status.approvals.length, 1);
  assert.notEqual(status.approvals[0].requestId, pending.id);
  assert.equal(client.calls.length, 1);
  const second = await manager.decide({ requestId: status.approvals[0].requestId, decision: 'decline' });
  assert.equal(second.status, 'accepted');
  assert.equal(second.operation.status, 'running');
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls[1].response, { decision: 'decline' });
});

test('failure after acknowledgement is a failed operation, not a second decision', { timeout: 1000 }, async t => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  let fail;
  const work = new Promise((_, reject) => { fail = reject; });
  const pending = await manager.runOperation({ kind: 'test', execute: async ({ onApprovalRequest }) => {
    onApprovalRequest({ requestId: 1, method: 'item/commandExecution/requestApproval' });
    return work;
  } });
  t.after(() => manager.close());
  const ack = await manager.decide({ requestId: pending.approvals[0].requestId, decision: 'accept' });
  assert.equal(ack.status, 'accepted');
  const completion = manager.waitForOperation(ack.operationId);
  fail(new Error('later tool failed'));
  await assert.rejects(completion, /later tool failed/);
  assert.equal(manager.getOperation({ operationId: ack.operationId }).status, 'failed');
  assert.equal(manager.getOperation({ operationId: ack.operationId }).error, 'later tool failed');
  assert.equal(client.calls.length, 1);
});

test('uncertain submission never reports accepted or retries the upstream decision', async t => {
  const client = fakeClient();
  client.respondToApproval = async value => { client.calls.push(value); throw new Error('connection lost'); };
  const manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client);
  t.after(() => { manager.close(); pending.done.resolve(); });
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'accept' }), /outcome is unknown/);
  const snapshot = manager.getOperation({ operationId: pending.result.operationId });
  assert.equal(snapshot.status, 'pending');
  assert.equal(snapshot.approvals[0].decisionState, 'unknown');
  await assert.rejects(manager.decide({ requestId: pending.id, decision: 'accept' }), /outcome is unknown/);
  assert.equal(client.calls.length, 1);
});

test('retention bounds completed results by age and count without expiring active work', async t => {
  let clock = 10;
  const client = fakeClient(), manager = createApprovalManager({ appServer: client, now: () => clock, completedRetentionMs: 100, maxCompletedOperations: 2 });
  const active = await pendingOperation(manager, client);
  t.after(() => { manager.close(); active.done.resolve(); });
  const completed = [];
  for (let value = 0; value < 3; value++) {
    clock++;
    completed.push(await manager.runOperation({ kind: 'test', execute: async () => value }));
  }
  assert.throws(() => manager.getOperation({ operationId: completed[0].operationId }), /expired/);
  assert.equal(manager.getOperation({ operationId: completed[1].operationId }).result, 1);
  assert.equal(manager.getOperation({ operationId: completed[2].operationId }).result, 2);
  clock += 101;
  assert.throws(() => manager.getOperation({ operationId: completed[2].operationId }), /expired/);
  assert.equal(manager.getOperation({ operationId: active.result.operationId }).status, 'pending');
});

test('closure cannot be overwritten by a late completion or resurrected approval', async () => {
  const client = fakeClient(), manager = createApprovalManager({ appServer: client });
  const pending = await pendingOperation(manager, client);
  manager.close('parent stopped');
  pending.report({ requestId: 2, method: 'item/commandExecution/requestApproval' });
  pending.done.resolve('late reply');
  await Promise.resolve(); await Promise.resolve();
  const snapshot = manager.getOperation({ operationId: pending.result.operationId });
  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.error, 'parent stopped');
  assert.equal(manager.listPending().length, 0);
  assert.equal(client.calls.length, 0);
});

test('early decision acknowledgement does not release the private-thread lifecycle lock', { timeout: 1000 }, async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createBotService } = await import('../plugin/server/bot-service.mjs');
  const workspace = await mkdtemp(join(tmpdir(), 'codex-bot-ack-lock-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const held = new Set(), unlocked = deferred(), done = deferred();
  const state = { bots: [{ id: 'member', name: 'Member', workspace, dmThreadId: 'fake-thread' }] };
  const paths = { botWorkspace: () => workspace };
  const store = {
    read: async () => structuredClone(state), update: async fn => fn(state), paths,
    withLock: async (key, fn) => {
      if (held.has(key)) throw new Error('busy');
      held.add(key);
      try { return await fn(); }
      finally { held.delete(key); if (key === 'thread:dm:member') unlocked.resolve(); }
    },
  };
  const client = { ...fakeClient(), start: async () => {}, startThread: async () => ({ threadId: 'fake-thread' }), resumeThread: async () => {},
    runTurn: async ({ onApprovalRequest }) => { onApprovalRequest({ requestId: 1, method: 'item/commandExecution/requestApproval' }); await done.promise; return { status: 'completed', text: 'done' }; },
  };
  const manager = createApprovalManager({ appServer: client });
  t.after(() => { manager.close(); done.resolve(); });
  const bots = createBotService({ store, paths, appServer: client, approvalManager: manager });
  const initial = await bots.sendMessage({ botId: 'member', message: 'fake test' });
  const ack = await manager.decide({ requestId: initial.approvals[0].requestId, decision: 'accept' });
  assert.equal(ack.status, 'accepted');
  assert.equal(held.has('thread:dm:member'), true);
  await assert.rejects(bots.sendMessage({ botId: 'member', message: 'second test' }), /busy/);
  done.resolve(); await unlocked.promise;
  assert.equal(held.has('thread:dm:member'), false);
  assert.equal(manager.getOperation({ operationId: initial.operationId }).status, 'completed');
});

test('close aborts active operation signals and blocks not-yet-started execution', async () => {
  const manager = createApprovalManager({ appServer: { respondToApproval: async () => {} } });
  let executed = 0;
  const queued = manager.runOperation({ kind: 'test', execute: async () => { executed++; } });
  manager.close('shutdown');
  await assert.rejects(queued, /shutdown/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executed, 0);
  const activeManager = createApprovalManager({ appServer: { respondToApproval: async () => {} } });
  let activeSignal;
  const task = activeManager.runOperation({ kind: 'test', execute: async ({ signal }) => {
    activeSignal = signal;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activeSignal.aborted, false);
  activeManager.close('stopped');
  await assert.rejects(task, /stopped/);
  assert.equal(activeSignal.aborted, true);
});
