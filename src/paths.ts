import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
