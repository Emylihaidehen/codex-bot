import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CodexAppServer } from "../plugin/server/codex-app-server.mjs";

const URL_ENV = "CODEX_BOT_MANAGEMENT_BRIDGE_URL";
const TOKEN_ENV = "CODEX_BOT_MANAGEMENT_BRIDGE_TOKEN";

function fakeSpawn() {
  const calls = [];
  const spawnProcess = (command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null,
    });
    let buffer = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (message.method === "initialize") {
          queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`));
        }
      }
    });
    child.stdin.on("finish", () => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.kill = () => { child.signalCode = "SIGTERM"; child.emit("close", null, "SIGTERM"); };
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawnProcess };
}

test("ordinary App Server strips inherited bridge credentials and never invokes provider", async (t) => {
  const fake = fakeSpawn();
  const env = { PATH: "/test-only", [URL_ENV]: "http://127.0.0.1:3456", [TOKEN_ENV]: "inherited-secret", codex_bot_management_bridge_token: "case-insensitive-secret" };
  const server = new CodexAppServer({ env, spawnProcess: fake.spawnProcess, managementBridge: () => { throw new Error("must not call"); } });
  t.after(() => server.close());
  await server.start();
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0].options.env, { PATH: "/test-only" });
  assert.equal(env[TOKEN_ENV], "inherited-secret", "must not mutate parent environment");
  assert.ok(!fake.calls[0].args.join(" ").includes("codex_bot_manager"));
});

test("Chief requires a bridge before spawning; inherited credentials do not bypass it", async () => {
  const fake = fakeSpawn();
  const server = new CodexAppServer({ botManagementMcp: true, spawnProcess: fake.spawnProcess, env: { [URL_ENV]: "http://127.0.0.1:3456", [TOKEN_ENV]: "inherited-secret" } });
  await assert.rejects(server.start(), /parent-owned management bridge/);
  assert.equal(fake.calls.length, 0);
});

test("Chief awaits bridge and passes credentials only through environment", async (t) => {
  const fake = fakeSpawn();
  let resolveBridge;
  const bridge = new Promise((resolve) => { resolveBridge = resolve; });
  let providerCalls = 0;
  const server = new CodexAppServer({ botManagementMcp: true, spawnProcess: fake.spawnProcess, env: { KEEP: "yes", [TOKEN_ENV]: "stale" }, managementBridge: () => { providerCalls++; return bridge; } });
  t.after(() => server.close());
  const started = server.start();
  const alsoStarted = server.start();
  assert.equal(fake.calls.length, 0);
  resolveBridge({ url: "http://127.0.0.1:3456/", token: "fresh-test-only-token" });
  await Promise.all([started, alsoStarted]);
  assert.equal(providerCalls, 1);
  assert.equal(fake.calls.length, 1);
  const { args, options } = fake.calls[0];
  assert.equal(options.env[TOKEN_ENV], "fresh-test-only-token");
  assert.equal(options.env[URL_ENV], "http://127.0.0.1:3456/");
  assert.equal(options.env.KEEP, "yes");
  assert.ok(!args.join(" ").includes("fresh-test-only-token"));
  assert.ok(!args.join(" ").includes("http://127.0.0.1:3456/"));
  assert.ok(args.includes(`mcp_servers.codex_bot_manager.env_vars=["${URL_ENV}", "${TOKEN_ENV}"]`));
  assert.ok(args.includes('mcp_servers.codex_bot_manager.enabled_tools=["bot_list", "bot_create", "bot_archive", "group_list", "group_create", "group_send_message"]'));
  assert.ok(!args.join(" ").includes("approval_decide"));
});

test("bridge provider failure prevents Chief process startup", async () => {
  const fake = fakeSpawn();
  const server = new CodexAppServer({ botManagementMcp: true, spawnProcess: fake.spawnProcess, managementBridge: async () => { throw new Error("bridge unavailable"); } });
  await assert.rejects(server.start(), /bridge unavailable/);
  assert.equal(fake.calls.length, 0);
});

test("malformed or non-loopback bridge settings fail closed", async () => {
  for (const bridge of [undefined, {}, { url: "https://example.com", token: "test" }, { url: "http://127.0.0.1:3456", token: "" }, { url: "http://user:pass@127.0.0.1:3456", token: "test" }]) {
    const fake = fakeSpawn();
    const server = new CodexAppServer({ botManagementMcp: true, spawnProcess: fake.spawnProcess, managementBridge: async () => bridge });
    await assert.rejects(server.start(), /loopback HTTP URL and token/);
    assert.equal(fake.calls.length, 0);
  }
});

test("closing while bridge starts does not spawn an orphan Chief process", async () => {
  const fake = fakeSpawn();
  let resolveBridge;
  const bridge = new Promise((resolve) => { resolveBridge = resolve; });
  const server = new CodexAppServer({ botManagementMcp: true, spawnProcess: fake.spawnProcess, managementBridge: () => bridge });
  const started = server.start();
  await server.close();
  resolveBridge({ url: "http://127.0.0.1:3456/", token: "test-only-token" });
  await assert.rejects(started, /has been closed/);
  assert.equal(fake.calls.length, 0);
});
