import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../plugin/server/main.mjs';
import { createStateStore } from '../plugin/server/state-store.mjs';
import { createManagementBridge, createManagementProxy, MANAGEMENT_TOOL_NAMES } from '../plugin/server/management-bridge.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-parallel-config-'));
  const runtime = createRuntime({ env: { CODEX_BOT_HOME: home } });
  t.after(async () => { await runtime.close(); await rm(home, { recursive: true, force: true }); });
  // Creating and validating configuration must never start the real upstream.
  runtime.services.appServer.start = async () => assert.fail('No upstream for config tests');
  return runtime;
}
const input = (name, extra = {}) => ({ name, memberBotIds: ['chief'], adminBotIds: ['chief'], replyMode: 'all_parallel', ...extra });

test('parallel mode is explicit, bounded, persisted and old sequential records remain readable', async t => {
  const runtime = await fixture(t);
  const { groups, store, paths } = runtime.services;
  await groups.createGroup(input('legacy', { replyMode: 'all_sequential' }));
  const parallel = await groups.createGroup(input('two'));
  assert.equal(parallel.maxConcurrency, 2);
  const three = await groups.createGroup(input('three', { maxConcurrency: 3 }));
  assert.equal(three.maxConcurrency, 3);
  const reloaded = await createStateStore({ paths }).read();
  assert.equal(reloaded.groups.find(g => g.name === 'legacy').maxConcurrency, undefined);
  assert.equal(reloaded.groups.find(g => g.name === 'two').maxConcurrency, 2);
  const before = JSON.stringify(await store.read());
  for (const maxConcurrency of [0, 1, 4, 2.5, '2', null, true]) {
    await assert.rejects(groups.createGroup(input(`bad-${String(maxConcurrency)}`, { maxConcurrency })), /concurrency|Concurrency/i);
  }
  await assert.rejects(groups.createGroup(input('bad-seq', { replyMode: 'all_sequential', maxConcurrency: 2 })), /concurrency|Concurrency/i);
  await assert.rejects(groups.createGroup(input('bad-mode', { replyMode: 'parallel' })), /replyMode/);
  assert.equal(JSON.stringify(await store.read()), before);
  for (const maxConcurrency of [undefined, 1, 4, '2']) {
    await assert.rejects(store.update(state => { state.groups.find(g => g.id === parallel.id).maxConcurrency = maxConcurrency; }), /concurrency/i);
  }
  assert.equal(JSON.stringify(await store.read()), before, 'failed validation cannot mutate on-disk state');
});

test('Chief existing group_create accepts opt-in parallel without new capabilities', async t => {
  const runtime = await fixture(t);
  const { bots, groups } = runtime.services;
  const bridge = createManagementBridge({ bots, groups });
  t.after(() => bridge.close());
  const descriptor = await bridge.open();
  const proxy = createManagementProxy(descriptor);
  t.after(() => proxy.close());
  const response = await proxy.groups.createGroup(input('via-chief'));
  const result = JSON.parse(response.content[0].text);
  assert.equal(result.replyMode, 'all_parallel');
  assert.equal(result.maxConcurrency, 2);
  const tools = runtime.registry.listTools();
  const schema = tools.find(tool => tool.name === 'group_create').inputSchema;
  assert.ok(schema.properties.replyMode.enum.includes('all_parallel'));
  assert.deepEqual(schema.properties.maxConcurrency.enum, [2, 3]);
  assert.equal(schema.required.includes('maxConcurrency'), false);
  assert.deepEqual([...MANAGEMENT_TOOL_NAMES], ['bot_list', 'bot_create', 'bot_archive', 'group_list', 'group_create', 'group_send_message']);
  for (const name of ['approval_decide', 'operation_get', 'bot_send_message', 'memory_read']) await assert.rejects(proxy.call(name), /Unknown management tool/);
});
