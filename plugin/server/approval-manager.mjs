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
  if (params.command) details.command = params.command;
  if (Array.isArray(params.command) && params.command.length) details.command = params.command.join(" ");
  if (params.cwd) details.cwd = params.cwd;
  if (params.reason) details.reason = params.reason;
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
    decisionState: approval.decisionState ?? "pending",
  };
}

export function createApprovalManager({ appServer, completedRetentionMs = 15 * 60_000, maxCompletedOperations = 100, now = Date.now }) {
  if (!appServer || typeof appServer.respondToApproval !== "function") {
    throw new TypeError("An App Server client with respondToApproval() is required.");
  }

  if (!Number.isFinite(completedRetentionMs) || completedRetentionMs < 0 || !Number.isInteger(maxCompletedOperations) || maxCompletedOperations < 1 || typeof now !== "function") {
    throw new TypeError("Invalid operation retention settings.");
  }
  const operations = new Map();
  const requests = new Map();
  // Upstream JSON-RPC IDs are unique only within a single App Server connection.
  const upstreamRequests = new WeakMap();
  let closed = false;

  function pruneCompleted() {
    const completed = [...operations.values()].filter((operation) => operation.done)
      .sort((left, right) => left.completedAt - right.completedAt);
    const expiry = now() - completedRetentionMs;
    let remaining = completed.length;
    for (const operation of completed) {
      if (operation.completedAt <= expiry || remaining > maxCompletedOperations) {
        operations.delete(operation.id);
        remaining--;
      }
    }
  }

  function operationSnapshot(operation) {
    const approvals = [...operation.requestIds].map((id) => requests.get(id)).filter(Boolean).map(publicApproval);
    const snapshot = {
      operationId: operation.id,
      kind: operation.kind,
      botId: operation.context.botId,
      groupId: operation.context.groupId,
      status: operation.done ? (operation.error ? "failed" : "completed") : approvals.length ? "pending" : "running",
    };
    if (operation.progress) snapshot.progress = operation.progress;
    if (approvals.length) snapshot.approvals = approvals;
    if (operation.done) {
      if (operation.error) snapshot.error = operation.error.message;
      else snapshot.result = operation.result;
    }
    return structuredClone(snapshot);
  }

  // Presentation is an allowlisted projection, never upstream payloads or task results.
  function updateProgress(operation, update = {}) {
    if (operation.done || closed) return;
    const previous = operation.progress ?? {};
    const next = { ...previous };
    if (["starting", "waiting", "preparing", "running", "finished"].includes(update.stage)) next.stage = update.stage;
    if (update.currentBotId === null || typeof update.currentBotId === "string") next.currentBotId = update.currentBotId;
    for (const key of ["queuedBotIds", "completedBotIds", "failedBotIds", "runningBotIds"]) {
      if (Array.isArray(update[key])) next[key] = update[key].filter((id) => typeof id === "string").slice(0, 6);
    }
    if (["starting", "waiting", "preparing", "running", "command", "file_change", "tool", "reply", "member_completed", "member_failed", "finished"].includes(update.lastActivity)) next.lastActivity = update.lastActivity;
    if (["all_parallel", "all_sequential", "admin_priority"].includes(update.executionMode)) next.executionMode = update.executionMode;
    if ([1, 2, 3].includes(update.maxConcurrency)) next.maxConcurrency = update.maxConcurrency;
    next.updatedAt = new Date(now()).toISOString();
    operation.progress = next;
  }

  function signal(operation) {
    const previous = operation.changed;
    operation.changed = deferred();
    previous.resolve();
  }

  function removeApproval(approval) {
    requests.delete(approval.requestId);
    const pending = upstreamRequests.get(approval.appServer);
    if (pending?.get(requestKey(approval.upstreamRequestId)) === approval.requestId) {
      pending.delete(requestKey(approval.upstreamRequestId));
    }
  }

  function removeOperationApprovals(operation) {
    for (const requestId of operation.requestIds) {
      const approval = requests.get(requestId);
      if (approval) removeApproval(approval);
    }
    operation.requestIds.clear();
  }

  function recordApproval(operation, request) {
    if (closed || operation.done) return;
    const upstreamRequestId = request.requestId ?? request.id;
    if (upstreamRequestId === undefined || upstreamRequestId === null) {
      throw new Error("Codex approval request did not include a request ID.");
    }
    const owner = operation.context.appServer ?? appServer;
    let pending = upstreamRequests.get(owner);
    if (!pending) {
      pending = new Map();
      upstreamRequests.set(owner, pending);
    }
    const upstreamKey = requestKey(upstreamRequestId);
    if (pending.has(upstreamKey)) return;
    const requestId = randomUUID();

    const approval = {
      appServer: owner,
      requestId,
      upstreamRequestId,
      deciding: false,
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
    requests.set(requestId, approval);
    pending.set(upstreamKey, requestId);
    operation.requestIds.add(requestId);
    signal(operation);
  }

  async function waitForStatus(operation) {
    while (true) {
      if (operation.done) {
        removeOperationApprovals(operation);
        if (operation.error) throw operation.error;
        return { status: "completed", operationId: operation.id, result: operation.result };
      }
      for (const requestId of operation.requestIds) {
        const approval = requests.get(requestId);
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

      pruneCompleted();
      const operation = {
        id: randomUUID(),
        kind,
        context: { ...context },
        requestIds: new Set(),
        changed: deferred(),
        finished: deferred(),
        controller: new AbortController(),
        done: false,
        result: undefined,
        error: undefined,
      };
      operations.set(operation.id, operation);

      operation.promise = Promise.resolve()
        .then(() => {
          operation.controller.signal.throwIfAborted();
          return execute({ onApprovalRequest: (request) => recordApproval(operation, request), onProgress: (update) => updateProgress(operation, update), signal: operation.controller.signal });
        })
        .then(
          (result) => {
            if (operation.done) return;
            operation.result = result;
            operation.done = true;
            operation.completedAt = now();
            removeOperationApprovals(operation);
            operation.finished.resolve();
            signal(operation);
            pruneCompleted();
          },
          (error) => {
            if (operation.done) return;
            operation.error = error instanceof Error ? error : new Error(String(error));
            operation.done = true;
            operation.completedAt = now();
            removeOperationApprovals(operation);
            operation.finished.resolve();
            signal(operation);
            pruneCompleted();
          },
        );

      return waitForStatus(operation);
    },

    // App Server may resolve/cancel a request without a Dashboard decision.
    // This only expires local presentation; it never sends an approval response.
    expireRequest({ appServer: owner = appServer, requestId } = {}) {
      const publicId = upstreamRequests.get(owner)?.get(requestKey(requestId));
      const approval = requests.get(publicId);
      if (!approval) return false;
      removeApproval(approval);
      const operation = operations.get(approval.operationId);
      if (operation) {
        operation.requestIds.delete(publicId);
        signal(operation);
      }
      return true;
    },

    listPending() {
      return [...requests.values()]
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map(publicApproval);
    },

    listGroupOperations({ groupId } = {}) {
      if (typeof groupId !== "string" || !groupId) throw new TypeError("groupId is required.");
      pruneCompleted();
      return [...operations.values()]
        .filter((operation) => operation.kind === "group_message" && operation.context.groupId === groupId)
        .map((operation) => ({
          operationId: operation.id,
          kind: operation.kind,
          groupId,
          status: operation.done ? (operation.error ? "failed" : "completed") : operation.requestIds.size ? "pending" : "running",
          ...(operation.progress ? { progress: structuredClone(operation.progress) } : {}),
        }));
    },

    getOperation({ operationId } = {}) {
      if (typeof operationId !== "string" || !operationId) throw new TypeError("operationId is required.");
      pruneCompleted();
      const operation = operations.get(operationId);
      if (!operation) throw new Error(`Unknown or expired operation: ${operationId}`);
      return operationSnapshot(operation);
    },

    async waitForOperation(operationId) {
      const operation = operations.get(operationId);
      if (!operation) throw new Error(`Unknown or expired operation: ${operationId}`);
      await operation.finished.promise;
      if (operation.error) {
        removeOperationApprovals(operation);
        throw operation.error;
      }
      return { status: "completed", operationId, result: operation.result };
    },

    async decide({ requestId, decision } = {}) {
      const approval = requests.get(requestId);
      if (!approval) throw new Error(`Approval request is missing or expired: ${requestId}`);
      const operation = operations.get(approval.operationId);
      if (!operation || operation.done) {
        removeApproval(approval);
        throw new Error(`Approval request is missing or expired: ${requestId}`);
      }

      if (approval.decisionState === "unknown") throw new Error("Approval submission outcome is unknown; query the operation instead of resubmitting.");
      if (approval.deciding) throw new Error("An approval decision is already being submitted.");
      const response = responseFor(approval, decision);
      approval.deciding = true;
      approval.decisionState = "submitting";
      try {
        await approval.appServer.respondToApproval({
          requestId: approval.upstreamRequestId,
          method: approval.method,
          response,
        });
      } catch (error) {
        approval.decisionState = "unknown";
        signal(operation);
        throw new Error(`Approval submission outcome is unknown; query operation ${operation.id} instead of resubmitting.`, { cause: error });
      }
      removeApproval(approval);
      operation.requestIds.delete(approval.requestId);
      signal(operation);
      return {
        status: "accepted",
        requestId: approval.requestId,
        decision,
        operationId: operation.id,
        operation: operationSnapshot(operation),
      };
    },

    close(reason = "Codex App Server stopped; pending approvals have expired.") {
      closed = true;
      for (const operation of operations.values()) {
        if (operation.done) continue;
        operation.done = true;
        operation.completedAt = now();
        operation.error = new Error(reason);
        operation.controller.abort(operation.error);
        operation.finished.resolve();
        signal(operation);
        removeOperationApprovals(operation);
      }
      requests.clear();
      pruneCompleted();
    },
  });
}
