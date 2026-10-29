import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "./state-store.mjs";

function memoryTarget(paths, scope, botId, archived = false) {
  if (scope === "team") return join(paths.memoriesDir, "team.md");
  if (scope !== "bot") throw new Error("scope must be 'team' or 'bot'");
  if (typeof botId !== "string" || !/^[\w-]{1,80}$/.test(botId)) {
    throw new Error("botId is required for Bot memory");
  }
  if (archived) return join(paths.archivedBotDir(botId), "memory.md");
  return join(paths.memoriesDir, "bots", `${botId}.md`);
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

export function createMemoryService({ paths, store }) {
  if (!paths?.memoriesDir || !store?.read || !store?.withLock) {
    throw new TypeError("paths and state store are required");
  }

  return {
    async read({ scope, botId } = {}) {
      if (scope !== "bot") {
        const target = memoryTarget(paths, scope, botId);
        return { scope, content: await readOptional(target) };
      }
      memoryTarget(paths, scope, botId);

      return store.withLock(`memory:bot:${botId}`, async () => {
        const state = await store.read();
        const active = state.bots.some((bot) => bot.id === botId);
        const archived = state.archivedBots.some((bot) => bot.id === botId);
        if (!active && !archived) throw new Error(`Unknown Bot: ${botId}`);
        const target = memoryTarget(paths, scope, botId, !active);
        return { scope, botId, content: await readOptional(target) };
      });
    },

    async update({ scope, botId, content, mode } = {}) {
      if (typeof content !== "string") throw new Error("content must be a string");
      if (mode !== "append" && mode !== "replace") throw new Error("mode must be 'append' or 'replace'");
      memoryTarget(paths, scope, botId);
      const lockKey = scope === "team" ? "memory:team" : `memory:bot:${botId}`;
      const save = async () => {
        if (scope === "bot") {
          const state = await store.read();
          if (!state.bots.some((bot) => bot.id === botId)) throw new Error(`Unknown active Bot: ${botId}`);
        }
        const target = memoryTarget(paths, scope, botId);
        const existing = await readOptional(target);
        const next = mode === "replace" || !existing
          ? content
          : `${existing}${existing.endsWith("\n") ? "" : "\n"}${content}`;
        await atomicWriteFile(target, next);
        return { scope, botId: scope === "bot" ? botId : undefined, content: next };
      };

      return store.withLock(lockKey, save);
    },
  };
}
