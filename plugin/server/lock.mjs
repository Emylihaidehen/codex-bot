import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export class LockBusyError extends Error {
  constructor(key, owner = null) {
    const detail = owner?.pid ? ` (held by process ${owner.pid})` : "";
    super(`Codex-BOT is already using ${key}${detail}. Try again when that operation finishes.`);
    this.name = "LockBusyError";
    this.code = "CODEX_BOT_LOCK_BUSY";
    this.key = key;
    this.owner = owner;
  }
}

async function readRecord(filePath) {
  try {
    const contents = await readFile(filePath, "utf8");
    const record = JSON.parse(contents);
    if (
      !record ||
      typeof record !== "object" ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 0 ||
      typeof record.token !== "string"
    ) {
      return { state: "unknown", record: null };
    }
    return { state: "record", record };
  } catch (error) {
    if (error.code === "ENOENT") return { state: "missing", record: null };
    if (error instanceof SyntaxError) return { state: "unknown", record: null };
    throw error;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    return null;
  }
}

async function tryAcquireExclusive(filePath, record) {
  let handle;
  try {
    handle = await open(filePath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
    return handle;
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(filePath).catch(() => {});
    }
    if (error.code === "EEXIST") return null;
    throw error;
  }
}

async function tryReapDeadOwner(lockPath, expectedToken) {
  const claimPath = `${lockPath}.reap`;
  const claimToken = randomUUID();
  let claim;

  try {
    claim = await open(claimPath, "wx", 0o600);
    await claim.writeFile(JSON.stringify({ pid: process.pid, token: claimToken }), "utf8");
    await claim.sync();
  } catch (error) {
    if (claim) {
      await claim.close().catch(() => {});
      await unlink(claimPath).catch(() => {});
    }
    if (error.code === "EEXIST") return false;
    throw error;
  }

  try {
    const current = await readRecord(lockPath);
    if (current.state !== "record" || current.record.token !== expectedToken) return false;
    if (processIsAlive(current.record.pid) !== false) return false;
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  } finally {
    await claim.close().catch(() => {});
    const currentClaim = await readRecord(claimPath).catch(() => ({ state: "unknown" }));
    if (currentClaim.state === "record" && currentClaim.record.token === claimToken) {
      await unlink(claimPath).catch(() => {});
    }
  }
}

export function createLockManager(lockDirectory, { defaultWaitMs = 500, pollMs = 40 } = {}) {
  if (typeof lockDirectory !== "string" || lockDirectory.length === 0) {
    throw new TypeError("lockDirectory must be a non-empty path.");
  }

  async function withLock(key, operation, { waitMs = defaultWaitMs } = {}) {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("Lock key must be a non-empty string.");
    }
    if (typeof operation !== "function") {
      throw new TypeError("Lock operation must be a function.");
    }
    if (!Number.isFinite(waitMs) || waitMs < 0) {
      throw new TypeError("Lock waitMs must be a non-negative number.");
    }
    if (!Number.isFinite(pollMs) || pollMs <= 0) {
      throw new TypeError("Lock pollMs must be a positive number.");
    }

    await mkdir(lockDirectory, { recursive: true });
    const digest = createHash("sha256").update(key).digest("hex");
    const lockPath = path.join(lockDirectory, `${digest}.lock`);
    const token = randomUUID();
    const record = { pid: process.pid, token, key, createdAt: new Date().toISOString() };
    const deadline = Date.now() + Math.max(0, waitMs);
    let handle;

    while (!handle) {
      handle = await tryAcquireExclusive(lockPath, record);
      if (handle) break;

      const existing = await readRecord(lockPath);
      if (existing.state === "missing") continue;

      if (existing.state === "record" && processIsAlive(existing.record.pid) === false) {
        const reaped = await tryReapDeadOwner(lockPath, existing.record.token);
        if (!reaped) {
          if (Date.now() >= deadline) throw new LockBusyError(key, existing.record);
          await sleep(pollMs);
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new LockBusyError(key, existing.record);
      }
      await sleep(pollMs);
    }

    try {
      return await operation();
    } finally {
      await handle.close().catch(() => {});
      const current = await readRecord(lockPath).catch(() => ({ state: "unknown" }));
      if (current.state === "record" && current.record.token === token) {
        await unlink(lockPath).catch(() => {});
      }
    }
  }

  return Object.freeze({ withLock });
}
