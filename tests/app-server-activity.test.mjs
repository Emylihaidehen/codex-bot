import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CodexAppServer } from "../plugin/server/codex-app-server.mjs";

function fixture() {
  let child;
  const server = new CodexAppServer({ env: {}, spawnProcess() {
    child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    let buffer = "";
    child.stdin.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (message.id !== undefined) {
          const result = message.method === "turn/start" ? { turn: { id: `turn-${message.params.threadId}` } } : {};
          queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
        }
      }
    });
    child.stdin.on("finish", () => { child.exitCode = 0; queueMicrotask(() => child.emit("close", 0, null)); });
    child.kill = () => { child.signalCode = "SIGTERM"; child.emit("close", null, "SIGTERM"); };
    return child;
  } });
  return {
    server,
    notify(method, params) { child.stdout.write(`${JSON.stringify({ method, params })}\n`); },
    complete(threadId) { child.stdout.write(`${JSON.stringify({ method: "turn/completed", params: { threadId, turn: { id: `turn-${threadId}`, status: "completed", items: [] } } })}\n`); },
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("activity reports only fixed allowlisted labels while preserving reply collection", async (t) => {
  const f = fixture(); t.after(() => f.server.close());
  const seen = [];
  const result = f.server.runTurn({ threadId: "group-a", input: "test", onActivity: (...args) => seen.push(args) });
  await flush();
  const common = { threadId: "group-a", turnId: "turn-group-a" };
  f.notify("turn/started", { ...common, turn: { id: common.turnId, secret: "never disclose" } });
  for (const type of ["commandExecution", "fileChange", "mcpToolCall", "reasoning", "unknown"]) {
    f.notify("item/started", { ...common, item: { type, command: "secret", arguments: "secret", text: "secret", name: "secret" } });
  }
  f.notify("item/reasoning/textDelta", { ...common, delta: "secret" });
  f.notify("item/agentMessage/delta", { ...common, itemId: "answer", delta: "answer" });
  f.notify("agentMessage/delta", { ...common, itemId: "answer", delta: " text" });
  f.complete("group-a");
  assert.equal((await result).text, "answer text");
  assert.deepEqual(seen, [["running"], ["command"], ["file_change"], ["tool"], ["reply"], ["reply"]]);
  f.notify("item/started", { ...common, item: { type: "commandExecution" } });
  await flush();
  assert.equal(seen.length, 6, "completed turns cannot emit activity");
});

test("activity remains scoped to matching thread and compatible turn", async (t) => {
  const f = fixture(); t.after(() => f.server.close());
  const a = [], b = [];
  const resultA = f.server.runTurn({ threadId: "group-a", input: "test", onActivity: (label) => a.push(label) });
  const resultB = f.server.runTurn({ threadId: "private-b", input: "test", onActivity: (label) => b.push(label) });
  await flush();
  f.notify("item/started", { threadId: "absent", turnId: "turn-group-a", item: { type: "commandExecution" } });
  f.notify("item/started", { threadId: "group-a", turnId: "stale", item: { type: "commandExecution" } });
  f.notify("turn/started", { threadId: "group-a", turn: { id: "stale" } });
  f.notify("item/agentMessage/delta", { threadId: "group-a", turnId: "stale", delta: "secret" });
  f.notify("item/started", { threadId: "private-b", turnId: "turn-private-b", item: { type: "fileChange" } });
  f.notify("item/started", { threadId: "group-a", item: { type: "mcpToolCall" } });
  f.complete("group-a"); f.complete("private-b");
  const [replyA] = await Promise.all([resultA, resultB]);
  assert.equal(replyA.text, "");
  assert.deepEqual(a, ["tool"]); assert.deepEqual(b, ["file_change"]);
});

test("synchronous and asynchronous activity observer failures cannot fail the turn", async (t) => {
  const f = fixture(); t.after(() => f.server.close());
  let calls = 0;
  const result = f.server.runTurn({ threadId: "a", input: "test", onActivity() {
    calls++;
    if (calls === 1) throw new Error("private error");
    return Promise.reject(new Error("private async error"));
  } });
  await flush();
  for (let i = 0; i < 2; i++) f.notify("item/started", { threadId: "a", turnId: "turn-a", item: { type: "commandExecution" } });
  f.complete("a");
  assert.equal((await result).status, "completed");
  await flush();
  assert.equal(calls, 2);
});
