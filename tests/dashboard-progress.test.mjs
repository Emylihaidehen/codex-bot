import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../plugin/dashboard/index.html', import.meta.url), 'utf8');
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
const definitions = script.slice(0, script.indexOf('    $("botSearch").addEventListener'));
class Element {
  children = []; textContent = ''; hidden = false;
  classList = { toggle() {} };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  set innerHTML(_) { throw new Error('No HTML interpretation allowed'); }
}
const textTree = element => [element.textContent, ...element.children.map(textTree)].join('\n');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { resolve, reject, promise }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function operation(extra = {}) {
  return { operationId: 'task-1', kind: 'group_message', groupId: 'group-1', status: 'running', progress: {
    stage: 'running', currentBotId: 'bot-1', queuedBotIds: ['bot-2', 'unknown-bot'], completedBotIds: [], failedBotIds: [],
    lastActivity: 'command', updatedAt: '2026-11-01T06:00:00Z',
  }, ...extra };
}
function harness(reply = () => ({ operations: [operation()] }), timers = { setTimeout, clearTimeout }) {
  const elements = new Map(), requests = [];
  const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const context = vm.createContext({
    AbortController, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    document: { getElementById: get, createElement: () => new Element() },
    fetch: async (path, options) => {
      requests.push({ path, options });
      const result = await reply(path, options);
      return { ok: true, json: async () => result };
    },
  });
  vm.runInContext(definitions, context);
  vm.runInContext(`state.kind = 'group'; state.selectedId = 'group-1'; state.groups = [{id:'group-1'}, {id:'group-2'}];
    state.bots = [{id:'bot-1',name:'甲'}, {id:'bot-2',name:'乙'}];
    renderList = () => {}; renderMessages = () => {}; loadMessages = async () => {}; refreshApprovals = async () => {};
  `, context);
  return { context, requests, host: get('groupProgress') };
}

test('progress displays current member, sequential queue, counts and activity using read-only requests', async () => {
  const { context, requests, host } = harness();
  await vm.runInContext('refreshGroupProgress()', context);
  const text = textTree(host);
  for (const part of ['成员依次执行', '当前成员：甲', '待执行（依次）：乙 → unknown-bot', '已完成：0 位 · 失败：0 位', '命令执行活动', '最近活动时间：']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('%'));
  assert.equal(host.hidden, false);
  assert.equal(requests[0].path, '/api/groups/group-1/operations');
  assert.equal(requests[0].options.method, undefined);
});

test('multiple tasks, approvals and terminal snapshots cannot falsely appear active', async () => {
  const active = operation();
  const { context, host } = harness(() => ({ operations: [
    operation({ status: 'pending' }),
    operation({ status: 'failed' }),
    operation({ status: 'completed', progress: { ...active.progress, completedBotIds: ['bot-1'], failedBotIds: ['bot-2'] } }),
    operation({ status: 'failed', progress: undefined }),
    operation({ status: 'completed', progress: { ...active.progress, completedBotIds: [], failedBotIds: ['bot-1'] } }),
  ] }));
  await vm.runInContext('refreshGroupProgress()', context);
  assert.equal(host.children.length, 5);
  assert.ok(textTree(host.children[0]).includes('等待用户审批'));
  for (const card of host.children.slice(1)) {
    const text = textTree(card);
    assert.ok(!text.includes('当前成员：甲'));
    assert.ok(!text.includes('待执行（依次）'));
    assert.ok(!text.includes('阶段：成员处理中'));
  }
  assert.ok(textTree(host.children[2]).includes('部分成员失败'));
  assert.ok(textTree(host.children[3]).includes('没有成员进度记录'));
  assert.ok(textTree(host.children[4]).includes('所有成员失败'));
});

test('only safe allowlisted activity fields render; cross-group records and results stay hidden', async () => {
  const hostileName = '<img onerror="private()">';
  const item = operation({ result: 'PRIVATE_RESULT', error: 'PRIVATE_ERROR', args: 'PRIVATE_ARGS' });
  item.progress.stage = 'SECRET_STAGE'; item.progress.lastActivity = 'SECRET_ACTIVITY'; item.progress.updatedAt = 'SECRET_TIME';
  item.progress.command = 'SECRET_COMMAND';
  const { context, host } = harness(() => ({ operations: [item, operation({ groupId: 'group-2', result: 'OTHER_GROUP' }), operation({ kind: 'bot_message' })] }));
  context.hostileName = hostileName;
  vm.runInContext('state.bots[0].name = hostileName', context);
  await vm.runInContext('refreshGroupProgress()', context);
  assert.equal(host.children.length, 1);
  const text = textTree(host);
  assert.ok(text.includes(hostileName), 'name must be literal text');
  for (const forbidden of ['PRIVATE_', 'SECRET_', 'OTHER_GROUP']) assert.ok(!text.includes(forbidden));
  assert.ok(text.includes('最近活动：未知'));
  assert.ok(text.includes('最近活动时间：未知'));
});

function fakeTimers() {
  let clock = 0, next = 0;
  const pending = new Map();
  return {
    setTimeout(callback, delay) { const id = ++next; pending.set(id, { callback, at: clock + delay }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) { clock += ms; for (const [id, timer] of [...pending]) if (timer.at <= clock) { pending.delete(id); timer.callback(); } },
  };
}

test('slow progress read survives multiple five-second polls with one inflight request', async () => {
  const reply = deferred(), timers = fakeTimers();
  const { context, host, requests } = harness(() => reply.promise, timers);
  const first = vm.runInContext('refreshGroupProgress()', context);
  timers.advance(5000);
  const second = vm.runInContext('refreshGroupProgress()', context);
  timers.advance(5000);
  const third = vm.runInContext('refreshGroupProgress()', context);
  assert.equal(requests.length, 1);
  reply.resolve({ operations: [operation({ status: 'completed' })] });
  await Promise.all([first, second, third]);
  assert.ok(textTree(host).includes('本轮处理已结束'));
  assert.equal(requests[0].options.signal.aborted, false);
});

test('hung progress times out, clears active details, and a later poll recovers', async () => {
  const hung = deferred(), timers = fakeTimers(); let calls = 0;
  const { context, host, requests } = harness(() => {
    calls++;
    if (calls === 2) return hung.promise;
    return { operations: [operation({ status: calls === 1 ? 'running' : 'completed' })] };
  }, timers);
  await vm.runInContext('refreshGroupProgress()', context);
  const pending = vm.runInContext('refreshGroupProgress()', context);
  timers.advance(12000); await pending;
  assert.equal(requests[1].options.signal.aborted, true);
  assert.ok(textTree(host).includes('无法获取群聊任务状态'));
  assert.ok(!textTree(host).includes('当前成员：甲'));
  await vm.runInContext('refreshGroupProgress()', context);
  assert.ok(textTree(host).includes('本轮处理已结束'));
  hung.resolve({ operations: [operation()] }); await tick();
  assert.ok(textTree(host).includes('本轮处理已结束'));
});

test('switching groups or private chat clears previous panel and ignores pending old response', async () => {
  const old = deferred();
  const { context, host, requests } = harness(path => path.includes('group-1') ? old.promise : { operations: [operation({ groupId: 'group-2', status: 'completed' })] });
  const first = vm.runInContext('refreshGroupProgress()', context);
  await vm.runInContext('select("group-2")', context); await tick();
  assert.ok(textTree(host).includes('本轮处理已结束'));
  old.resolve({ operations: [operation()] }); await first;
  assert.ok(!textTree(host).includes('处理中（成员依次执行）'));
  const count = requests.length;
  vm.runInContext('state.kind = "bot"; state.selectedId = "bot-1"', context);
  await vm.runInContext('refreshGroupProgress()', context);
  assert.equal(host.hidden, true); assert.equal(host.children.length, 0); assert.equal(requests.length, count);
});

test('failed refresh removes stale running details and does not show raw errors or retry', async () => {
  let calls = 0;
  const { context, host, requests } = harness(() => { if (++calls === 1) return { operations: [operation()] }; throw new Error('SECRET_NETWORK_ERROR'); });
  await vm.runInContext('refreshGroupProgress()', context);
  await vm.runInContext('refreshGroupProgress()', context);
  assert.ok(textTree(host).includes('无法获取群聊任务状态'));
  assert.ok(!textTree(host).includes('成员处理中'));
  assert.ok(!textTree(host).includes('SECRET_NETWORK_ERROR'));
  assert.equal(requests.length, 2);
});

test('state refresh queries selected group and existing five-second polling refreshes state', async () => {
  const { context, requests } = harness(path => path === '/api/state'
    ? { bots: [], groups: [{ id: 'group-1' }] }
    : { operations: [] });
  await vm.runInContext('refreshState()', context); await tick();
  assert.ok(requests.some(({ path }) => path === '/api/groups/group-1/operations'));
  assert.match(script, /setInterval\(async \(\) => \{ await refreshState\(\);[\s\S]*?\}, 5000\)/);
  assert.doesNotThrow(() => new vm.Script(script));
});

test('failed state refresh reuses an inflight progress read rather than starving it', async () => {
  const late = deferred(); let progressCalls = 0;
  const { context, host } = harness(path => {
    if (path === '/api/state') throw new Error('state unavailable');
    progressCalls++;
    return late.promise;
  });
  vm.runInContext('notice = () => {}', context);
  const pending = vm.runInContext('refreshGroupProgress()', context);
  await vm.runInContext('refreshState()', context); await tick();
  assert.equal(progressCalls, 1);
  late.resolve({ operations: [operation({ status: 'completed' })] }); await pending;
  assert.ok(textTree(host).includes('本轮处理已结束'));
});

test('state and progress network failures remove old active progress without auto-resending work', async () => {
  let failed = false;
  const { context, host, requests } = harness(() => { if (failed) throw new Error('offline'); return { operations: [operation()] }; });
  vm.runInContext('notice = () => {}', context);
  await vm.runInContext('refreshGroupProgress()', context);
  failed = true;
  await vm.runInContext('refreshState()', context); await tick();
  assert.ok(textTree(host).includes('无法获取群聊任务状态'));
  assert.ok(!textTree(host).includes('当前成员：甲'));
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ options }) => options.method === undefined));
});

test('hung state endpoint cannot prevent progress timeout and recovery on later polling', async () => {
  const stuckState = deferred(), stuckProgress = deferred(), timers = fakeTimers();
  let progressCalls = 0;
  const { context, host, requests } = harness(path => {
    if (path === '/api/state') return stuckState.promise;
    progressCalls++;
    return progressCalls === 1 ? stuckProgress.promise : { operations: [operation({ status: 'completed' })] };
  }, timers);
  const firstPoll = vm.runInContext('refreshState()', context);
  timers.advance(5000);
  const secondPoll = vm.runInContext('refreshState()', context);
  assert.equal(progressCalls, 1, 'hung state must not prevent single-flight progress read');
  timers.advance(7000); await tick();
  assert.ok(textTree(host).includes('无法获取群聊任务状态'));
  const thirdPoll = vm.runInContext('refreshState()', context); await tick();
  assert.equal(progressCalls, 2);
  assert.ok(textTree(host).includes('本轮处理已结束'));
  assert.equal(requests.filter(({ path }) => path.endsWith('/operations')).length, 2);
  stuckState.resolve({ bots: [], groups: [{ id: 'group-1' }] });
  await Promise.all([firstPoll, secondPoll, thirdPoll]);
  stuckProgress.resolve({ operations: [operation()] }); await tick();
  assert.ok(textTree(host).includes('本轮处理已结束'));
});

test('navigation aborts old request, returning to same group permits a fresh request, old finally cannot clear it', async () => {
  const old = deferred(), fresh = deferred(); let calls = 0;
  const { context, host, requests } = harness(() => ++calls === 1 ? old.promise : fresh.promise);
  const first = vm.runInContext('refreshGroupProgress()', context);
  vm.runInContext('state.kind = "bot"; clearGroupProgress(); state.kind = "group";', context);
  const current = vm.runInContext('refreshGroupProgress()', context);
  await first;
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(requests[1].options.signal.aborted, false);
  const repeated = vm.runInContext('refreshGroupProgress()', context);
  assert.equal(requests.length, 2, 'old cleanup must not drop the new single-flight guard');
  old.resolve({ operations: [operation()] });
  fresh.resolve({ operations: [operation({ status: 'completed' })] });
  await Promise.all([current, repeated]);
  assert.ok(textTree(host).includes('本轮处理已结束'));
});

function parallelOperation(extra = {}) {
  return operation({ progress: {
    ...operation().progress, executionMode: 'all_parallel', maxConcurrency: 2,
    runningBotIds: ['bot-1', 'bot-2'], currentBotId: null, queuedBotIds: ['unknown-bot'],
  }, ...extra });
}

test('bounded parallel mode shows two running members and queued work without sequential implication', async () => {
  const { context, host, requests } = harness(() => ({ operations: [parallelOperation()] }));
  await vm.runInContext('refreshGroupProgress()', context);
  const text = textTree(host);
  for (const part of ['处理中（有界并行）', '有界并行（上限 2）', '运行成员：甲、乙', '待执行：unknown-bot']) assert.ok(text.includes(part), part);
  for (const part of ['依次', '→', '当前成员：', '%']) assert.ok(!text.includes(part), part);
  assert.ok(requests.every(({ options }) => options.method === undefined));
});

test('one parallel approval does not imply that all other members have stopped', async () => {
  const { context, host } = harness(() => ({ operations: [parallelOperation({ status: 'pending' })] }));
  await vm.runInContext('refreshGroupProgress()', context);
  const text = textTree(host);
  assert.ok(text.includes('存在待用户审批（其他成员可能仍运行）'));
  assert.ok(text.includes('运行成员：甲、乙'));
  assert.ok(text.includes('待执行：unknown-bot'));
  assert.ok(!text.includes('成员依次执行'));
});

test('parallel terminal status hides stale running and queued members while retaining failure counts', async () => {
  const item = parallelOperation();
  item.progress.failedBotIds = ['bot-2'];
  item.progress.completedBotIds = ['bot-1'];
  const { context, host } = harness(() => ({ operations: [{ ...item, status: 'completed' }, { ...item, status: 'failed' }] }));
  await vm.runInContext('refreshGroupProgress()', context);
  assert.equal(host.children.length, 2);
  for (const card of host.children) {
    const text = textTree(card);
    assert.ok(text.includes('运行成员：无'));
    assert.ok(text.includes('待执行：无（本轮已结束）'));
    assert.ok(text.includes('已完成：1 位 · 失败：1 位'));
    assert.ok(!text.includes('甲'));
    assert.ok(!text.includes('乙'));
    assert.ok(!text.includes('unknown-bot'));
    assert.ok(!text.includes('阶段：成员处理中'));
  }
});

test('sequential and admin modes retain sequential labels and legacy data remains compatible', async () => {
  const base = operation();
  const { context, host } = harness(() => ({ operations: [base,
    { ...base, progress: { ...base.progress, executionMode: 'all_sequential', maxConcurrency: 1, runningBotIds: ['bot-1'] } },
    { ...base, progress: { ...base.progress, executionMode: 'admin_priority', maxConcurrency: 1, runningBotIds: ['bot-1'] } },
  ] }));
  await vm.runInContext('refreshGroupProgress()', context);
  for (const card of host.children) {
    const text = textTree(card);
    assert.ok(text.includes('成员依次执行'));
    assert.ok(text.includes('当前成员：甲'));
    assert.ok(text.includes('待执行（依次）：乙 → unknown-bot'));
    assert.ok(!text.includes('有界并行'));
  }
  assert.ok(textTree(host.children[2]).includes('管理员优先'));
});

test('parallel labels and limit use fixed allowlists and never expose raw results or object fields', async () => {
  const item = parallelOperation({ result: 'PRIVATE_RESULT', error: 'PRIVATE_ERROR', args: 'PRIVATE_ARGS' });
  item.progress.maxConcurrency = 'SECRET_LIMIT';
  item.progress.runningBotIds.push({ secret: 'SECRET_RUNNING_OBJECT' });
  item.progress.raw = 'SECRET_RAW';
  const { context, host } = harness(() => ({ operations: [item, { ...item, progress: { ...item.progress, executionMode: 'SECRET_MODE' } }] }));
  await vm.runInContext('refreshGroupProgress()', context);
  const text = textTree(host);
  assert.ok(text.includes('有界并行（上限 未知）'));
  assert.ok(!text.includes('PRIVATE_'));
  assert.ok(!text.includes('SECRET_'));
  assert.ok(textTree(host.children[1]).includes('成员依次执行'));
});

test('valid bounded concurrency values are shown exactly without coercion', async () => {
  const base = parallelOperation();
  const { context, host } = harness(() => ({ operations: [1, 2, 3].map(maxConcurrency => ({
    ...base, progress: { ...base.progress, maxConcurrency },
  })) }));
  await vm.runInContext('refreshGroupProgress()', context);
  for (let index = 0; index < 3; index++) assert.ok(textTree(host.children[index]).includes(`上限 ${index + 1}`));
});
