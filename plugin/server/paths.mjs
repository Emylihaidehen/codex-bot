import path from "node:path";
import { mkdir } from "node:fs/promises";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function assertSafeId(value, label = "id") {
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    throw new TypeError(`${label} must contain only letters, numbers, '_' or '-'.`);
  }
  return value;
}

export function resolveDataPaths({ env = process.env } = {}) {
  const configuredHome = typeof env.CODEX_BOT_HOME === "string"
    ? env.CODEX_BOT_HOME.trim()
    : "";
  const userProfile = env.USERPROFILE || env.HOME;

  if (!configuredHome && !userProfile) {
    throw new Error("Cannot determine the user profile directory; set CODEX_BOT_HOME.");
  }

  const home = path.resolve(configuredHome || path.join(userProfile, ".codex-bot"));
  const memoriesDir = path.join(home, "memories");
  const workspacesDir = path.join(home, "workspaces");
  const archivesDir = path.join(home, "archives");
  const locksDir = path.join(home, "locks");

  return Object.freeze({
    home,
    stateFile: path.join(home, "state.json"),
    memoriesDir,
    memoriesBotsDir: path.join(memoriesDir, "bots"),
    teamMemoryFile: path.join(memoriesDir, "team.md"),
    workspacesDir,
    botWorkspacesDir: path.join(workspacesDir, "bots"),
    archivesDir,
    locksDir,
    botWorkspace(botId) {
      return path.join(path.join(workspacesDir, "bots"), assertSafeId(botId, "botId"));
    },
    botMemoryFile(botId) {
      return path.join(path.join(memoriesDir, "bots"), `${assertSafeId(botId, "botId")}.md`);
    },
    archivedBotDir(botId) {
      return path.join(archivesDir, assertSafeId(botId, "botId"));
    },
  });
}

export async function ensureDataDirectories(paths) {
  await Promise.all([
    paths.home,
    paths.memoriesDir,
    paths.memoriesBotsDir,
    paths.botWorkspacesDir,
    paths.archivesDir,
    paths.locksDir,
  ].map((directory) => mkdir(directory, { recursive: true })));
}
