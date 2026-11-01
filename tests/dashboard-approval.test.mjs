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

function decisionHarness(result, { approvals = [], requestError } = {}) {
  const fixture = harness(approvals);
  const { context, requests } = fixture;
  context.notices = [];
  context.messageRefreshes = 0;
  context.testButton = new Element();
  context.fetch = async (path, options) => {
    requests.push({ path, options });
    if (path === "/api/approval") {
      if (requestError) throw new Error(requestError);
      return { ok: true, json: async () => result };
    }
    assert.equal(path, "/api/approvals");
    return { ok: true, json: async () => ({ approvals }) };
  };
  vm.runInContext(`
    notice = (text, error = false) => notices.push({ text, error });
    loadMessages = async () => { messageRefreshes++; };
  `, context);
  return fixture;
}

const accepted = (status, extras = {}) => ({
  status: "accepted", requestId: "opaque-id", decision: "accept", operationId: "operation-id",
  operation: { status, operationId: "operation-id", ...extras },
});

test("accepted running acknowledgement does not claim task completion or resend decision", async () => {
  const { context, requests } = decisionHarness(accepted("running"));
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  assert.equal(context.notices.length, 1);
  assert.equal(context.notices[0].text, "批准决定已提交，任务仍在处理中，尚未完成。");
  assert.equal(context.notices[0].error, false);
  assert.equal(context.testButton.disabled, true);
  assert.equal(context.messageRefreshes, 1);
  const posts = requests.filter(({ options }) => options.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].options.body), { requestId: "opaque-id", decision: "accept" });
});

test("acknowledged next pending approval is refreshed without deciding it", async () => {
  const next = { ...approval({ command: "next command" }), requestId: "next-approval", summary: "下一项操作" };
  const { context, host, requests } = decisionHarness(accepted("pending", { approvals: [next] }), { approvals: [next] });
  await vm.runInContext('decide("opaque-id", "decline", testButton)', context);
  assert.equal(context.notices[0].text, "拒绝决定已提交，还有操作等待你的决定。");
  assert.ok(textTree(host).includes("下一项操作"));
  assert.ok(textTree(host).includes("next command"));
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
});

test("completed acknowledgement says processing ended without claiming success", async () => {
  const { context } = decisionHarness(accepted("completed", { result: { errors: [{ message: "partial failure" }] } }));
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  assert.equal(context.notices[0].text, "批准决定已提交，本轮处理已结束。");
  assert.ok(!context.notices[0].text.includes("成功"));
});

test("acknowledged failed operation reports failure, not a failed approval submission", async () => {
  const { context, requests } = decisionHarness(accepted("failed", { error: { message: "fake task error" } }));
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  assert.equal(context.notices[0].text, "批准决定已提交，但任务处理失败：fake task error");
  assert.equal(context.notices[0].error, true);
  assert.equal(context.testButton.disabled, true);
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
});

test("transport error never implies success and never resends automatically", async () => {
  const { context, requests } = decisionHarness(undefined, { requestError: "connection lost" });
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  assert.equal(context.notices[0].text, "connection lost");
  assert.equal(context.notices[0].error, true);
  assert.equal(context.testButton.disabled, true);
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
  assert.equal(context.messageRefreshes, 0);
});

test("unexpected response cannot be mistaken for acknowledged approval", async () => {
  const { context, requests } = decisionHarness({ status: "unknown" });
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  assert.equal(context.notices[0].text, "尚未确认审批决定是否已提交，请刷新审批状态后再操作。");
  assert.equal(context.notices[0].error, true);
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
});

test("unknown and submitting approvals disable both decisions and cannot be resent", async () => {
  for (const decisionState of ["unknown", "submitting"]) {
    const { context, host, requests } = harness([{ ...approval({}), decisionState }]);
    await vm.runInContext("refreshApprovals()", context);
    const buttons = host.children[0].children[0].children[1].children;
    assert.ok(buttons.every((button) => button.disabled));
    for (const button of buttons) button.listeners.get("click")();
    await Promise.resolve();
    assert.equal(requests.length, 1, "disabled callbacks must not submit requests even if invoked directly");
    assert.ok(textTree(host).includes(decisionState === "unknown" ? "查询任务状态，不要重复提交" : "审批决定正在提交"));
  }
});

test("uncertain submission refresh displays disabled unknown state without resending", async () => {
  const unknown = { ...approval({}), decisionState: "unknown" };
  const { context, host, requests } = decisionHarness(undefined, { requestError: "submission outcome unknown", approvals: [unknown] });
  await vm.runInContext('decide("opaque-id", "accept", testButton)', context);
  const buttons = host.children[0].children[0].children[1].children;
  assert.ok(buttons.every((button) => button.disabled));
  assert.ok(textTree(host).includes("不要重复提交"));
  assert.equal(requests.filter(({ options }) => options.method === "POST").length, 1);
});

test("approval completion from an old conversation cannot surface notice or results in a new one", async () => {
  for (const rejectRequest of [false, true]) {
    const { context, requests } = decisionHarness(accepted("running"));
    let settle;
    context.fetch = (path, options) => {
      requests.push({ path, options });
      return new Promise((resolve, reject) => {
        settle = () => rejectRequest
          ? reject(new Error("old conversation error"))
          : resolve({ ok: true, json: async () => accepted("failed", { error: "private old task result" }) });
      });
    };
    const pending = vm.runInContext('decide("opaque-id", "accept", testButton)', context);
    vm.runInContext('state.kind = "group"; state.selectedId = "new-group";', context);
    settle(); await pending;
    assert.equal(context.notices.length, 0);
    assert.equal(context.messageRefreshes, 0);
    assert.equal(requests.length, 1);
  }
});
