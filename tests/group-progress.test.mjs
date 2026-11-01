import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';
import { createGroupService } from '../plugin/server/group-service.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };
async function setup(t, { failStart = false } = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'codex-progress-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const state = { bots: ['a', 'b', 'c'].map(id => ({ id, name: id, workspace, groupThreadIds: {} })), groups: [{ id: 'g', name: 'test', memberBotIds: ['a', 'b', 'c'], adminBotIds: ['a'], replyMode: 'all_sequential', messages: [] }] };
  const turns = [], entered = [deferred(), deferred(), deferred()];
  const client = {
    start: async () => { if (failStart) throw new Error('sensitive startup error'); },
    startThread: async () => ({ threadId: `thread-${turns.length}` }), resumeThread: async () => {},
    runTurn: async options => { const done = deferred(); turns.push({ options, done }); entered[turns.length - 1].resolve(); return done.promise; },
    respondToApproval: async () => {},
  };
  const manager = createApprovalManager({ appServer: client });
  t.after(() => manager.close());
  const store = { read: async () => structuredClone(state), update: async fn => fn(state), withLock: async (_, fn) => fn() };
  const groups = createGroupService({ store, paths: { botWorkspace: () => workspace }, appServer: client, approvalManager: manager });
  return { manager, groups, turns, entered, state };
}

test('real group execution publishes sequential current/queued state, approval priority and partial failures', async t => {
  const { manager, groups, turns, entered } = await setup(t);
  const task = groups.sendMessage({ groupId: 'g', message: 'do not expose this task text' });
  await entered[0].promise;
  let summary = manager.listGroupOperations({ groupId: 'g' })[0];
  assert.equal(summary.status, 'running');
  assert.equal(summary.progress.currentBotId, 'a');
  assert.deepEqual(summary.progress.queuedBotIds, ['b', 'c']);
  assert.equal(turns.length, 1);
  turns[0].options.onActivity('command');
  assert.equal(manager.listGroupOperations({ groupId: 'g' })[0].progress.lastActivity, 'command');
  turns[0].options.onActivity('SECRET RAW TOOL');
  assert.equal(manager.listGroupOperations({ groupId: 'g' })[0].progress.lastActivity, 'command');
  turns[0].options.onApprovalRequest({ requestId: 1, method: 'item/commandExecution/requestApproval', params: { command: 'secret command' } });
  const pending = await task;
  assert.equal(manager.listGroupOperations({ groupId: 'g' })[0].status, 'pending');
  await manager.decide({ requestId: pending.approvals[0].requestId, decision: 'decline' });
  turns[0].done.resolve({ status: 'completed', text: 'secret reply' });
  await entered[1].promise;
  summary = manager.listGroupOperations({ groupId: 'g' })[0];
  assert.equal(summary.progress.currentBotId, 'b');
  assert.deepEqual(summary.progress.completedBotIds, ['a']);
  assert.deepEqual(summary.progress.queuedBotIds, ['c']);
  turns[1].done.resolve({ status: 'failed', error: 'secret failure detail' });
  await entered[2].promise;
  assert.deepEqual(manager.listGroupOperations({ groupId: 'g' })[0].progress.failedBotIds, ['b']);
  turns[2].done.resolve({ status: 'completed', text: 'last reply' });
  await manager.waitForOperation(pending.operationId);
  summary = manager.listGroupOperations({ groupId: 'g' })[0];
  assert.equal(summary.status, 'completed');
  assert.equal(summary.progress.stage, 'finished');
  assert.equal(summary.progress.currentBotId, null);
  assert.deepEqual(summary.progress.queuedBotIds, []);
  assert.deepEqual(summary.progress.completedBotIds, ['a', 'c']);
  assert.deepEqual(summary.progress.failedBotIds, ['b']);
  assert.equal(/secret|reply text|result|approvals/.test(JSON.stringify(summary)), false);
  summary.progress.failedBotIds.push('mutated');
  assert.deepEqual(manager.listGroupOperations({ groupId: 'g' })[0].progress.failedBotIds, ['b']);
});

test('early failure is terminal without exposing error detail', async t => {
  const { groups, manager } = await setup(t, { failStart: true });
  await assert.rejects(groups.sendMessage({ groupId: 'g', message: 'test' }), /startup/);
  const summary = manager.listGroupOperations({ groupId: 'g' })[0];
  assert.equal(summary.status, 'failed');
  assert.equal(JSON.stringify(summary).includes('sensitive'), false);
});

test('group summaries never include private or other-group operations; refresh is read-only', async () => {
  const manager = createApprovalManager({ appServer: { respondToApproval: async () => assert.fail('no decisions') } });
  for (const [kind, context] of [['bot_message', { botId: 'private', groupId: 'g' }], ['group_message', { groupId: 'other' }], ['group_message', { groupId: 'g' }]]) {
    await manager.runOperation({ kind, context, execute: async ({ onProgress }) => { onProgress({ stage: 'finished', lastActivity: 'finished', secret: 'hidden' }); return { secret: 'private result' }; } });
  }
  const first = manager.listGroupOperations({ groupId: 'g' });
  assert.equal(first.length, 1);
  assert.equal(JSON.stringify(first).includes('secret'), false);
  assert.deepEqual(manager.listGroupOperations({ groupId: 'g' }), first);
  assert.throws(() => manager.listGroupOperations({}), /groupId/);
  manager.close();
});

test('disconnect terminal status wins; late progress cannot resurrect a failed operation', async t => {
  const { groups, manager, entered, turns } = await setup(t);
  const task = groups.sendMessage({ groupId: 'g', message: 'test' });
  const rejected = assert.rejects(task, /disconnected/);
  await entered[0].promise;
  manager.close('disconnected');
  await rejected;
  const snapshot = manager.listGroupOperations({ groupId: 'g' });
  assert.equal(snapshot[0].status, 'failed');
  turns[0].options.onActivity('reply');
  assert.deepEqual(manager.listGroupOperations({ groupId: 'g' }), snapshot);
});

test('all members failing retains truthful terminal failure counts without retry', async t => {
  const { manager, groups, turns, entered } = await setup(t);
  const task = groups.sendMessage({ groupId: 'g', message: 'test' });
  for (let index = 0; index < 3; index++) {
    await entered[index].promise;
    turns[index].done.resolve({ status: 'failed', error: 'do not render' });
  }
  await task;
  const summary = manager.listGroupOperations({ groupId: 'g' })[0];
  assert.equal(summary.status, 'completed', 'group scheduler itself completed despite per-member failures');
  assert.deepEqual(summary.progress.completedBotIds, []);
  assert.deepEqual(summary.progress.failedBotIds, ['a', 'b', 'c']);
  assert.equal(turns.length, 3);
});

test('summary expiry and process restart do not pretend to recover running tasks', async () => {
  let time = 100;
  const client = { respondToApproval: async () => {} };
  const manager = createApprovalManager({ appServer: client, now: () => time, completedRetentionMs: 10 });
  await manager.runOperation({ kind: 'group_message', context: { groupId: 'g' }, execute: async () => 'done' });
  assert.equal(manager.listGroupOperations({ groupId: 'g' }).length, 1);
  time = 110;
  assert.deepEqual(manager.listGroupOperations({ groupId: 'g' }), []);
  const restarted = createApprovalManager({ appServer: client });
  assert.deepEqual(restarted.listGroupOperations({ groupId: 'g' }), []);
  manager.close(); restarted.close();
});
