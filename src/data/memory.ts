import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { memoryFile } from "../config/paths.js";

/** Long-term notes the agent (or you) can edit. One bullet per line in ~/.brute/memory.md */
export function readMemory(): string {
  const f = memoryFile();
  return existsSync(f) ? readFileSync(f, "utf8").trim() : "";
}

export function addMemory(note: string): void {
  const clean = note.replace(/\s+/g, " ").trim();
  if (!clean) return;
  appendFileSync(memoryFile(), `- ${clean}\n`, "utf8");
}

/** Remove every note line containing the text. Returns how many were removed. */
export function forgetMemory(match: string): number {
  const f = memoryFile();
  if (!existsSync(f)) return 0;
  const m = match.toLowerCase();
  const lines = readFileSync(f, "utf8").split("\n");
  const kept = lines.filter((l) => !l.toLowerCase().includes(m));
  const removed = lines.filter((l) => l.trim()).length - kept.filter((l) => l.trim()).length;
  writeFileSync(f, kept.join("\n"), "utf8");
  return removed;
}
