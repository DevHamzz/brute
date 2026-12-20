import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Everything BRUTE persists lives in ~/.brute. Paths are computed lazily so tests can point HOME elsewhere.
export const dataDir = () => {
  const d = join(homedir(), ".brute");
  mkdirSync(d, { recursive: true });
  return d;
};
export const pluginDir = () => {
  const d = join(dataDir(), "plugins");
  mkdirSync(d, { recursive: true });
  return d;
};
export const memoryFile = () => join(dataDir(), "memory.md");
export const mcpFile = () => join(dataDir(), "mcp.json");
export const settingsFile = () => join(dataDir(), "settings.json");
export const permissionsFile = () => join(dataDir(), "permissions.json");
export const auditFile = () => join(dataDir(), "audit.jsonl");
export const jobsFile = () => join(dataDir(), "jobs.json");
export const lockFile = () => join(dataDir(), "engine.lock");
export const daemonLogFile = () => join(dataDir(), "daemon.log");
export const usageFile = () => join(dataDir(), "usage.json");
export const historyFile = () => join(dataDir(), "history.jsonl");
export const undoDir = () => {
  const d = join(dataDir(), "undo");
  mkdirSync(d, { recursive: true });
  return d;
};
