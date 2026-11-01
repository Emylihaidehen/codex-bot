import { randomUUID } from "node:crypto";
import { open, mkdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { createLockManager } from "./lock.mjs";
import { assertSafeId, ensureDataDirectories, resolveDataPaths } from "./paths.mjs";

const STATE_VERSION = 1;

export class InvalidStateError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "InvalidStateError";
    this.code = "CODEX_BOT_INVALID_STATE";
  }
}

export class UnsupportedStateVersionError extends Error {
  constructor(version) {
    super(`Codex-BOT state version ${version} is newer than supported version ${STATE_VERSION}.`);
    this.name = "UnsupportedStateVersionError";
    this.code = "CODEX_BOT_UNSUPPORTED_STATE_VERSION";
    this.version = version;
  }
}

export async function atomicWriteFile(filePath, contents, { mode = 0o600 } = {}) {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle;

  try {
    handle = await open(temporaryPath, "wx", mode);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function makeDefaultState(paths) {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    bots: [{
      id: "chief",
      name: "Chief",
      role: "主协调者",
      instructions: "你是 Chief，Codex-BOT 团队的默认协调者。用户始终拥有团队的最终决定权。",
      model: null,
      workspace: paths.botWorkspace("chief"),
      dmThreadId: null,
      groupThreadIds: {},
      createdAt: now,
      updatedAt: now,
    }],
    archivedBots: [],
    groups: [],
  };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    throw new InvalidStateError(`Codex-BOT state has an invalid ${label}.`);
  }
}

function validateState(state, paths) {
  if (!isRecord(state) || !Number.isSafeInteger(state.version)) {
    throw new InvalidStateError("Codex-BOT state has an invalid root object or version.");
  }
  if (state.version > STATE_VERSION) throw new UnsupportedStateVersionError(state.version);
  if (state.version !== STATE_VERSION) {
    throw new InvalidStateError(`Codex-BOT state version ${state.version} is not supported.`);
  }
  if (!Array.isArray(state.bots) || !Array.isArray(state.archivedBots) || !Array.isArray(state.groups)) {
    throw new InvalidStateError("Codex-BOT state must contain bots, archivedBots, and groups arrays.");
  }

  const botIds = new Set();
  const botNames = new Set();
  for (const bot of state.bots) {
    if (!isRecord(bot)) throw new InvalidStateError("Codex-BOT state contains an invalid Bot record.");
    try {
      assertSafeId(bot.id, "Bot id");
    } catch (error) {
      throw new InvalidStateError(error.message, error);
    }
    requireString(bot.name, "Bot name");
    requireString(bot.role, "Bot role", { allowEmpty: true });
    requireString(bot.instructions, "Bot instructions", { allowEmpty: true });
    requireString(bot.workspace, "Bot workspace");
    if (!path.isAbsolute(bot.workspace) && !path.win32.isAbsolute(bot.workspace)) {
      throw new InvalidStateError(`Bot ${bot.id} has a non-absolute workspace path.`);
    }
    if (bot.model !== undefined && bot.model !== null && typeof bot.model !== "string") {
      throw new InvalidStateError(`Bot ${bot.id} has an invalid model override.`);
    }
    if (typeof bot.model === "string" && bot.model.trim().length === 0) {
      throw new InvalidStateError(`Bot ${bot.id} has an empty model override.`);
    }
    if (bot.dmThreadId !== null && typeof bot.dmThreadId !== "string") {
      throw new InvalidStateError(`Bot ${bot.id} has an invalid private thread ID.`);
    }
    if (!isRecord(bot.groupThreadIds)) {
      throw new InvalidStateError(`Bot ${bot.id} has an invalid group thread map.`);
    }
    if (!Object.values(bot.groupThreadIds).every((threadId) => typeof threadId === "string" && threadId.length > 0)) {
      throw new InvalidStateError(`Bot ${bot.id} has an invalid group thread ID.`);
    }
    if (botIds.has(bot.id)) throw new InvalidStateError(`Duplicate Bot ID: ${bot.id}.`);
    const normalizedName = bot.name.trim().toLowerCase();
    if (!normalizedName || botNames.has(normalizedName)) {
      throw new InvalidStateError(`Duplicate or empty Bot name: ${bot.name}.`);
    }
    botIds.add(bot.id);
    botNames.add(normalizedName);
  }
  if (!botIds.has("chief")) {
    throw new InvalidStateError("Codex-BOT state must keep the Chief Bot active.");
  }

  const archivedIds = new Set();
  for (const bot of state.archivedBots) {
    if (!isRecord(bot)) throw new InvalidStateError("Codex-BOT state contains an invalid archived Bot record.");
    try {
      assertSafeId(bot.id, "archived Bot id");
    } catch (error) {
      throw new InvalidStateError(error.message, error);
    }
    requireString(bot.name, "archived Bot name");
    requireString(bot.archivedAt, "Bot archive timestamp");
    requireString(bot.archivePath, "Bot archive path");
    if (path.resolve(bot.archivePath) !== paths.archivedBotDir(bot.id)) {
      throw new InvalidStateError(`Archived Bot ${bot.id} has an invalid archive path.`);
    }
    if (botIds.has(bot.id) || archivedIds.has(bot.id)) {
      throw new InvalidStateError(`Duplicate Bot ID: ${bot.id}.`);
    }
    archivedIds.add(bot.id);
  }

  const knownBotIds = new Set([...botIds, ...archivedIds]);
  const groupIds = new Set();
  for (const group of state.groups) {
    if (!isRecord(group)) throw new InvalidStateError("Codex-BOT state contains an invalid group record.");
    try {
      assertSafeId(group.id, "group id");
    } catch (error) {
      throw new InvalidStateError(error.message, error);
    }
    requireString(group.name, "group name");
    if (!Array.isArray(group.memberBotIds) || !Array.isArray(group.adminBotIds) || !Array.isArray(group.messages)) {
      throw new InvalidStateError(`Group ${group.id} has invalid membership or message data.`);
    }
    if (!group.memberBotIds.every((id) => typeof id === "string" && knownBotIds.has(id)) ||
        !group.adminBotIds.every((id) => typeof id === "string" && knownBotIds.has(id))) {
      throw new InvalidStateError(`Group ${group.id} has invalid Bot IDs.`);
    }
    if (new Set(group.memberBotIds).size !== group.memberBotIds.length ||
        new Set(group.adminBotIds).size !== group.adminBotIds.length) {
      throw new InvalidStateError(`Group ${group.id} has duplicate Bot IDs.`);
    }
    if (!group.adminBotIds.every((id) => group.memberBotIds.includes(id))) {
      throw new InvalidStateError(`Group ${group.id} has an admin who is not a member.`);
    }
    if (!["admin_priority", "all_sequential", "all_parallel"].includes(group.replyMode)) {
      throw new InvalidStateError(`Group ${group.id} has an unsupported reply mode.`);
    }
    if (group.replyMode === "all_parallel" ? ![2, 3].includes(group.maxConcurrency) : group.maxConcurrency !== undefined) {
      throw new InvalidStateError(`Group ${group.id} has an invalid concurrency limit.`);
    }
    if (groupIds.has(group.id)) throw new InvalidStateError(`Duplicate group ID: ${group.id}.`);
    groupIds.add(group.id);
  }
  for (const bot of state.bots) {
    for (const [groupId, threadId] of Object.entries(bot.groupThreadIds)) {
      try {
        assertSafeId(groupId, "groupId");
      } catch (error) {
        throw new InvalidStateError(error.message, error);
      }
      if (!groupIds.has(groupId) || typeof threadId !== "string" || threadId.length === 0) {
        throw new InvalidStateError(`Bot ${bot.id} has a group thread for an unknown group.`);
      }
    }
  }
  return state;
}

async function readStateFile(filePath, paths) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const state = makeDefaultState(paths);
    await mkdir(paths.botWorkspace("chief"), { recursive: true });
    await atomicWriteFile(filePath, `${JSON.stringify(state, null, 2)}\n`);
    return state;
  }

  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    throw new InvalidStateError(
      `Codex-BOT state file is not valid JSON; it was preserved at ${filePath}.`,
      error,
    );
  }
  return validateState(state, paths);
}

async function ensureTeamMemory(paths) {
  let handle;
  try {
    handle = await open(paths.teamMemoryFile, "wx", 0o600);
    await handle.writeFile("# 团队记忆\n", "utf8");
    await handle.sync();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    if (handle) await handle.close();
  }
}

export function createStateStore({ paths = resolveDataPaths(), lockOptions } = {}) {
  const locks = createLockManager(paths.locksDir, lockOptions);

  async function read() {
    await ensureDataDirectories(paths);
    return locks.withLock("state", async () => {
      const state = await readStateFile(paths.stateFile, paths);
      await ensureTeamMemory(paths);
      return structuredClone(state);
    });
  }

  async function update(mutator) {
    if (typeof mutator !== "function") throw new TypeError("State mutator must be a function.");
    await ensureDataDirectories(paths);
    return locks.withLock("state", async () => {
      const current = await readStateFile(paths.stateFile, paths);
      const draft = structuredClone(current);
      await mutator(draft);
      validateState(draft, paths);
      await atomicWriteFile(paths.stateFile, `${JSON.stringify(draft, null, 2)}\n`);
      await ensureTeamMemory(paths);
      return structuredClone(draft);
    });
  }

  async function withLock(key, operation, options) {
    return locks.withLock(`resource:${key}`, operation, options);
  }

  return Object.freeze({ paths, read, update, withLock });
}
