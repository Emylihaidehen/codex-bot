import { randomUUID } from "node:crypto";

const requestKey = (id) => `${typeof id}:${String(id)}`;

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function approvalSummary(method, params = {}) {
  if (method === "item/commandExecution/requestApproval") {
    return params.command || params.reason || "Codex requests permission to run a command.";
  }
  if (method === "item/fileChange/requestApproval") {
    return params.reason || (params.grantRoot ? `Write access requested for ${params.grantRoot}` : "Codex requests permission to change files.");
  }
  if (method === "item/permissions/requestApproval") {
    const requested = [];
    for (const entry of params.permissions?.fileSystem?.entries ?? []) {
      const path = entry.path?.path ?? entry.path?.pattern ?? entry.path?.value ?? entry.path?.kind;
      if (path) requested.push(`${entry.access} ${path}`);
    }
    if (params.permissions?.network?.enabled === true) requested.push("network access");
    return params.reason || `Additional permissions requested for ${params.cwd || "the workspace"}: ${requested.join(", ") || "unspecified scope"}.`;
  }
  if (method === "execCommandApproval") {
    return Array.isArray(params.command) ? params.command.join(" ") : "Codex requests permission to run a command.";
  }
  if (method === "applyPatchApproval") {
    const paths = Object.keys(params.fileChanges ?? {});
    return paths.length ? `Codex requests permission to change: ${paths.join(", ")}` : "Codex requests permission to change files.";
  }
  return `Approval requested for ${method}.`;
}

function clipSummary(summary) {
  return typeof summary === "string" && summary.length > 600
    ? `${summary.slice(0, 597)}...`
    : summary;
}

function responseFor(request, decision) {
  const { method, params = {} } = request;
  if (decision !== "accept" && decision !== "decline") {
    throw new Error("decision must be 'accept' or 'decline'");
  }

  if (method === "item/commandExecution/requestApproval") {
    const value = decision === "accept" ? "accept" : "decline";
    if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes(value)) {
      throw new Error(`Codex does not allow the '${value}' decision for this request.`);
    }
    return { decision: value };
  }
  if (method === "item/fileChange/requestApproval") {
    return { decision: decision === "accept" ? "accept" : "decline" };
  }
  if (method === "item/permissions/requestApproval") {
    return decision === "accept"
      ? { permissions: params.permissions, scope: "turn" }
      : { permissions: {}, scope: "turn" };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return {
      decision: decision === "accept"
        ? "approved"
        : { denied: { rejection: "Denied by the user through Codex-BOT." } },
    };
  }
  throw new Error(`Unsupported Codex approval method: ${method}`);
}

function publicApproval(approval) {
  const params = approval.params ?? {};
  const details = {};
  if (params.command) details.command = clipSummary(params.command);
  if (Array.isArray(params.command) && params.command.length) details.command = clipSummary(params.command.join(" "));
  if (params.cwd) details.cwd = params.cwd;
  if (params.reason) details.reason = clipSummary(params.reason);
  if (params.grantRoot) details.grantRoot = params.grantRoot;
  if (params.permissions) details.permissions = params.permissions;
  if (params.fileChanges && typeof params.fileChanges === "object") details.files = Object.keys(params.fileChanges);
  return {
    requestId: approval.requestId,
    operationId: approval.operationId,
    kind: approval.kind,
    botId: approval.botId,
    groupId: approval.groupId,
    threadId: approval.threadId,
    method: approval.method,
    summary: approval.summary,
    details,
    createdAt: approval.createdAt,
  };
}

export function createApprovalManager({ appServer }) {
  if (!appServer || typeof appServer.respondToApproval !== "function") {
    throw new TypeError("An App Server client with respondToApproval() is required.");
  }

  const operations = new Map();
  const requests = new Map();
  let closed = false;

  function signal(operation) {
    const previous = operation.changed;
    operation.changed = deferred();
    previous.resolve();
  }

  function removeOperationApprovals(operation) {
    for (const requestId of operation.requestIds) requests.delete(requestKey(requestId));
    operation.requestIds.clear();
  }

  function recordApproval(operation, request) {
    const requestId = request.requestId ?? request.id;
    if (requestId === undefined || requestId === null) {
      throw new Error("Codex approval request did not include a request ID.");
    }
    const key = requestKey(requestId);
    if (requests.has(key)) return;

    const approval = {
      appServer: operation.context.appServer ?? appServer,
      requestId,
      operationId: operation.id,
      kind: operation.kind,
      botId: request.botId ?? operation.context.botId,
      groupId: request.groupId ?? operation.context.groupId,
      threadId: request.threadId ?? request.params?.threadId ?? operation.context.threadId,
      method: request.method,
      params: request.params ?? {},
      summary: clipSummary(approvalSummary(request.method, request.params)),
      createdAt: new Date().toISOString(),
    };
    requests.set(key, approval);
    operation.requestIds.add(requestId);
    signal(operation);
  }

  async function waitForStatus(operation) {
    while (true) {
      if (operation.done) {
        operations.delete(operation.id);
        removeOperationApprovals(operation);
        if (operation.error) throw operation.error;
        return { status: "completed", operationId: operation.id, result: operation.result };
      }
      for (const requestId of operation.requestIds) {
        const approval = requests.get(requestKey(requestId));
        if (approval) {
          return {
            status: "pending",
            operationId: operation.id,
            approvals: [publicApproval(approval)],
          };
        }
      }
      const change = operation.changed.promise;
      await change;
    }
  }

  return Object.freeze({
    async runOperation({ kind, context = {}, execute } = {}) {
      if (closed) throw new Error("The Codex-BOT approval manager has been closed.");
      if (typeof kind !== "string" || !kind) throw new TypeError("kind is required");
      if (typeof execute !== "function") throw new TypeError("execute must be a function");

      const operation = {
        id: randomUUID(),
        kind,
        context: { ...context },
        requestIds: new Set(),
        changed: deferred(),
        finished: deferred(),
        done: false,
        result: undefined,
        error: undefined,
      };
      operations.set(operation.id, operation);

      operation.promise = Promise.resolve()
        .then(() => execute({ onApprovalRequest: (request) => recordApproval(operation, request) }))
        .then(
          (result) => {
            operation.result = result;
            operation.done = true;
            operation.finished.resolve();
            signal(operation);
          },
          (error) => {
            operation.error = error instanceof Error ? error : new Error(String(error));
            operation.done = true;
            operation.finished.resolve();
            signal(operation);
          },
        );

      return waitForStatus(operation);
    },

    listPending() {
      return [...requests.values()]
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map(publicApproval);
    },

    async waitForOperation(operationId) {
      const operation = operations.get(operationId);
      if (!operation) throw new Error(`Unknown or expired operation: ${operationId}`);
      await operation.finished.promise;
      if (operation.error) {
        operations.delete(operation.id);
        removeOperationApprovals(operation);
        throw operation.error;
      }
      return { status: "completed", operationId, result: operation.result };
    },

    async decide({ requestId, decision } = {}) {
      const key = requestKey(requestId);
      const approval = requests.get(key);
      if (!approval) throw new Error(`Approval request is missing or expired: ${requestId}`);
      const operation = operations.get(approval.operationId);
      if (!operation || operation.done) {
        requests.delete(key);
        throw new Error(`Approval request is missing or expired: ${requestId}`);
      }

      const response = responseFor(approval, decision);
      await approval.appServer.respondToApproval({
        requestId: approval.requestId,
        method: approval.method,
        response,
      });
      requests.delete(key);
      operation.requestIds.delete(approval.requestId);
      signal(operation);
      return waitForStatus(operation);
    },

    close(reason = "Codex App Server stopped; pending approvals have expired.") {
      closed = true;
      for (const operation of operations.values()) {
        operation.done = true;
        operation.error = new Error(reason);
        operation.finished.resolve();
        signal(operation);
        removeOperationApprovals(operation);
      }
      requests.clear();
    },
  });
}
