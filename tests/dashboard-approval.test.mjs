import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const html = await readFile(new URL("../plugin/dashboard/index.html", import.meta.url), "utf8");
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
// Define the real UI functions without starting polling or attaching page handlers.
const definitions = script.slice(0, script.indexOf('    $("botSearch").addEventListener'));

class Element {
  children = [];
  listeners = new Map();
  textContent = "";
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  set innerHTML(_) { throw new Error("Approval content must never be interpreted as HTML"); }
}

function harness(approvals = []) {
  const host = new Element();
  const requests = [];
  const context = vm.createContext({
    document: {
      createElement: () => new Element(),
      getElementById: (id) => {
        assert.equal(id, "approvalList");
        return host;
      },
    },
    fetch: async (path, options) => {
      requests.push({ path, options });
      return { ok: true, json: async () => ({ approvals }) };
    },
  });
  vm.runInContext(definitions, context);
  vm.runInContext('state.selectedId = "chief"', context);
  return { host, context, requests };
}

function textTree(element) {
  return [element.textContent, ...element.children.map(textTree)].join("\n");
}

function approval(details) {
  return { requestId: "opaque-id", botId: "chief", summary: "需要审批", method: "item/permissions/requestApproval", details };
}

test("shows complete permission scope, command, paths and reason together as text", async () => {
  const hostile = '<img src=x onerror="alert(1)">';
  const command = `echo ${"x".repeat(1800)} ${hostile}`;
  const reason = `原因 ${"y".repeat(1600)}`;
  const permissions = {
    network: { enabled: true },
    fileSystem: { entries: [{ access: "write", path: { path: `/tmp/${hostile}` } }] },
    futureField: { mustRemainVisible: true },
  };
  const { context, host, requests } = harness([approval({
    command, reason, cwd: "C:\\project", grantRoot: "C:\\other", files: ["one.txt", hostile], permissions,
  })]);
  await vm.runInContext("refreshApprovals()", context);
  assert.equal(host.children.length, 1);
  const text = textTree(host);
  for (const expected of [command, reason, "C:\\project", "C:\\other", "one.txt", hostile, JSON.stringify(permissions, null, 2)]) {
    assert.ok(text.includes(expected), `Missing complete detail: ${expected.slice(0, 80)}`);
  }
  assert.ok(text.includes("请求权限（完整范围）"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/approvals");
  assert.equal(requests[0].options.method, undefined, "rendering must not approve or decline anything");
  const buttons = host.children[0].children[0].children[1].children;
  assert.deepEqual(buttons.map((button) => button.textContent), ["批准", "拒绝"]);
  assert.ok(buttons.every((button) => button.listeners.has("click")));
});

test("handles absent details and displays denied/empty permission scopes accurately", async () => {
  const { context, host } = harness([approval(undefined), approval({ permissions: { network: { enabled: false }, fileSystem: {} } })]);
  await vm.runInContext("refreshApprovals()", context);
  assert.equal(host.children.length, 2);
  assert.equal(host.children[0].children.length, 2);
  assert.ok(textTree(host.children[1]).includes('"enabled": false'));
  assert.ok(textTree(host.children[1]).includes('"fileSystem": {}'));
});

test("legacy command arrays and file lists are both visible", async () => {
  const { context, host } = harness([approval({ command: ["echo", "literal <script>"], files: ["a", "b"] })]);
  await vm.runInContext("refreshApprovals()", context);
  const text = textTree(host);
  assert.ok(text.includes("命令：\necho literal <script>"));
  assert.ok(text.includes("文件：\na\nb"));
});

test("inline script remains syntactically valid", () => {
  assert.doesNotThrow(() => new vm.Script(script));
});
