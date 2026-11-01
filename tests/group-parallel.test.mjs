import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApprovalManager } from '../plugin/server/approval-manager.mjs';
import { createGroupService } from '../plugin/server/group-service.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(r => setImmediate(r));
async function until(predicate) { const deadline = Date.now() + 5000; while (Date.now() < deadline) { if (predicate()) return; await new Promise(r => setTimeout(r, 1)); } assert.fail('Expected deterministic fake execution event'); }
async function setup(t, mode = 'all_parallel', maxConcurrency = 2) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-parallel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bots = await Promise.all(['a','b','c','d'].map(async id => { const workspace = path.join(root, id); await mkdir(workspace); return { id, name: id, workspace, privateThreadId: `PRIVATE-${id}`, groupThreadIds: {} }; }));
  const state = { bots, groups: [{ id:'g', name:'group', memberBotIds:bots.map(b=>b.id), adminBotIds:['a'], replyMode:mode, ...(mode==='all_parallel' ? {maxConcurrency}:{}), messages: [{id:'old',role:'user',content:'public history'}] }] };
  const calls = [], decisions = [], locks = new Map();
  let active = 0, peak = 0;
  const client = {
    start: async()=>{}, resumeThread:async()=>{},
    startThread:async({cwd})=>({threadId:`group-thread-${path.basename(cwd)}`}),
    runTurn: async options => { const done = deferred(); active++; peak=Math.max(peak,active); calls.push({options,done, id:path.basename(options.cwd)}); try {return await done.promise;} finally { active--; } },
    respondToApproval: async decision=>{decisions.push(decision);},
  };
  let writeGate = null;
  const store = { read:async()=>structuredClone(state), update:async fn=>{ if(writeGate) await writeGate.promise; return fn(state); }, withLock:async(key,fn)=>{
    const before=locks.get(key)??Promise.resolve(); const released=deferred(); const tail=before.then(()=>released.promise); locks.set(key,tail);
    await before; try{return await fn();} finally{released.resolve();if(locks.get(key)===tail)locks.delete(key);}
  } };
  const manager=createApprovalManager({appServer:client}); t.after(()=>manager.close());
  const service=createGroupService({store,paths:{botWorkspace:()=>root},appServer:client,approvalManager:manager});
  return {state,manager,service,calls,decisions, pauseWrites(){writeGate=deferred();return ()=>{writeGate.resolve();writeGate=null;};},get peak(){return peak;}};
}
const finish=(call,text=`reply-${call.id}`)=>call.done.resolve({status:'completed',text});

test('parallel defaults/validation are explicit and sequential modes cannot receive a concurrency field',async t=>{
  const f=await setup(t);
  const args={name:'new',memberBotIds:['a','b'],adminBotIds:['a'],replyMode:'all_parallel'};
  assert.equal((await f.service.createGroup(args)).maxConcurrency,2);
  assert.equal((await f.service.createGroup({...args,name:'three',maxConcurrency:3})).maxConcurrency,3);
  for(const value of [null,1,4,2.5,'2']) await assert.rejects(f.service.createGroup({...args,maxConcurrency:value}),/maxConcurrency/);
  for(const mode of ['all_sequential','admin_priority']) {
    await assert.rejects(f.service.createGroup({...args,replyMode:mode,maxConcurrency:2}),/only allowed/);
    const group=await f.service.createGroup({...args,name:mode,replyMode:mode});
    assert.equal(Object.hasOwn(group,'maxConcurrency'),false);
  }
});

test('bounded two-worker execution uses a fixed public snapshot and persists deterministic target order',async t=>{
  const f=await setup(t);const task=f.service.sendMessage({groupId:'g',message:'round'});
  await until(()=>f.calls.length===2); assert.equal(f.peak,2);
  assert.deepEqual(f.calls.map(c=>c.id).sort(),['a','b']);
  const progress=f.manager.listGroupOperations({groupId:'g'})[0].progress;
  assert.deepEqual(progress.runningBotIds,['a','b']); assert.equal(progress.currentBotId,null); assert.deepEqual(progress.queuedBotIds,['c','d']);
  finish(f.calls.find(c=>c.id==='b'));await until(()=>f.calls.length===3);
  finish(f.calls[2]);await until(()=>f.calls.length===4);
  finish(f.calls[3]);await tick();assert.equal(f.state.groups[0].messages.filter(m=>m.role==='bot').length,0);
  finish(f.calls.find(c=>c.id==='a'));const result=(await task).result;
  assert.equal(f.peak,2); assert.deepEqual(result.replies.map(r=>r.botId),['a','b','c','d']);
  assert.deepEqual(f.state.groups[0].messages.filter(m=>m.role==='bot').map(m=>m.botId),['a','b','c','d']);
  const transcripts=f.calls.map(c=>c.options.input[0].text.split('Public group transcript:\n\n')[1]);
  assert.equal(new Set(transcripts).size,1);assert.ok(transcripts[0].includes('round'));
  assert.ok(f.calls.every(c=>!c.options.input[0].text.includes('PRIVATE-')&&!c.options.input[0].text.includes('reply-')));
  assert.equal(new Set(f.calls.map(c=>c.options.threadId)).size,4); assert.equal(new Set(f.calls.map(c=>c.options.cwd)).size,4);
});

test('three workers are opt-in, member failure does not stop siblings or reorder errors',async t=>{
  const f=await setup(t,'all_parallel',3); const task=f.service.sendMessage({groupId:'g',message:'round'});
  await until(()=>f.calls.length===3);assert.equal(f.peak,3);
  f.calls.find(c=>c.id==='b').done.resolve({status:'failed',error:'failed b'});await until(()=>f.calls.length===4);
  f.calls.find(c=>c.id==='a').done.resolve({status:'failed',error:'failed a'});finish(f.calls.find(c=>c.id==='d'));finish(f.calls.find(c=>c.id==='c'));
  const result=(await task).result;assert.deepEqual(result.errors.map(e=>e.botId),['a','b']);assert.deepEqual(result.replies.map(r=>r.botId),['c','d']);assert.equal(f.peak,3);
});

test('simultaneous approvals have distinct public IDs and require separate explicit decisions',async t=>{
  const f=await setup(t);const task=f.service.sendMessage({groupId:'g',message:'round'});
  await until(()=>f.calls.length===2);
  for(const [i,call]of f.calls.entries()) call.options.onApprovalRequest({requestId:100+i,method:'item/commandExecution/requestApproval',params:{command:`test-${call.id}`}});
  const pending=await task;const approvals=f.manager.listPending();assert.equal(approvals.length,2);assert.equal(new Set(approvals.map(a=>a.requestId)).size,2);
  assert.deepEqual(approvals.map(a=>a.botId).sort(),['a','b']);assert.ok(approvals.every(a=>a.groupId==='g'));assert.equal(f.decisions.length,0);
  await f.manager.decide({requestId:approvals[0].requestId,decision:'accept'});assert.equal(f.manager.listPending().length,1);
  await f.manager.decide({requestId:approvals[1].requestId,decision:'decline'});assert.deepEqual(f.decisions.map(d=>d.response.decision),['accept','decline']);
  finish(f.calls[0]);finish(f.calls[1]);await until(()=>f.calls.length===4);finish(f.calls[2]);finish(f.calls[3]);await f.manager.waitForOperation(pending.operationId);
});

test('close cancels queued dispatch and discards late running replies',async t=>{
  const f=await setup(t);const task=f.service.sendMessage({groupId:'g',message:'round'});const rejection=assert.rejects(task,/closed/);
  await until(()=>f.calls.length===2);f.manager.close('closed');await rejection;
  finish(f.calls[0]);finish(f.calls[1]);await tick();await tick();
  assert.equal(f.calls.length,2);assert.deepEqual(f.state.groups[0].messages.filter(m=>m.role==='bot'),[]);
});

test('sequential mode remains one-at-a-time with incremental public transcript',async t=>{
  const f=await setup(t,'all_sequential');const task=f.service.sendMessage({groupId:'g',message:'round'});
  for(let i=0;i<4;i++){await until(()=>f.calls.length===i+1);assert.equal(f.peak,1);if(i)assert.ok(f.calls[i].options.input[0].text.includes(`reply-${f.calls[i-1].id}`));finish(f.calls[i]);}
  const result=(await task).result;assert.equal(result.replies.length,4);assert.equal(Object.hasOwn(result.group,'maxConcurrency'),false);
});

test('parallel rejects equal or nested workspaces before messages/turns; sequential remains compatible',async t=>{
  for(const nested of [false,true]) {
    const f=await setup(t);
    f.state.bots[1].workspace=nested?path.join(f.state.bots[0].workspace,'child'):f.state.bots[0].workspace;
    if(nested) await mkdir(f.state.bots[1].workspace);
    await assert.rejects(f.service.sendMessage({groupId:'g',message:'do not persist'}),/non-overlapping workspaces/);
    assert.equal(f.calls.length,0);assert.equal(f.state.groups[0].messages.length,1);
  }
  const f=await setup(t,'all_sequential');f.state.bots[1].workspace=f.state.bots[0].workspace;
  const task=f.service.sendMessage({groupId:'g',message:'allowed sequential'});
  for(let i=0;i<4;i++){await until(()=>f.calls.length===i+1);finish(f.calls[i]);}
  assert.equal((await task).result.replies.length,4);
});

test('missing parallel workspace fails before any member runs or message is appended',async t=>{
  const f=await setup(t);await rm(f.state.bots[1].workspace,{recursive:true});
  await assert.rejects(f.service.sendMessage({groupId:'g',message:'do not persist'}),/missing or is not an accessible/);
  assert.equal(f.calls.length,0);assert.equal(f.state.groups[0].messages.length,1);
});


test('cancellation while final write awaits the state lock prevents committing late replies',async t=>{
  const f=await setup(t);f.state.groups[0].memberBotIds=['a','b'];
  const task=f.service.sendMessage({groupId:'g',message:'round'});const rejection=assert.rejects(task,/closed/);
  await until(()=>f.calls.length===2);const release=f.pauseWrites();
  finish(f.calls[0]);finish(f.calls[1]);await tick();
  f.manager.close('closed');await rejection;release();await tick();await tick();
  assert.deepEqual(f.state.groups[0].messages.filter(m=>m.role==='bot'),[]);
});
