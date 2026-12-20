import { existsSync, statSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { str, type Tool } from "./types.js";

function expand(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return resolve(p);
}

/** Where `from` ends up: inside `to` if that is an existing folder, otherwise exactly `to`. */
function moveDest(from: string, to: string): string {
  try {
    if (statSync(to).isDirectory()) return join(to, basename(from));
  } catch {
    /* does not exist: it is the new name */
  }
  return to;
}

export const fileTools: Tool[] = [
  {
    name: "read_file",
    description: "Read a text file (first 20000 characters).",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    async run(a) {
      const p = expand(str(a, "path"));
      const s = await stat(p);
      if (s.isDirectory()) return "That is a directory. Use list_dir.";
      const text = await readFile(p, "utf8");
      return text.length > 20000 ? text.slice(0, 20000) + `\n…[file is ${text.length} chars, truncated]` : text;
    },
  },
  {
    name: "list_dir",
    description: "List the files and folders in a directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory path (default: current folder)" } },
    },
    async run(a) {
      const p = expand(str(a, "path", "."));
      const entries = await readdir(p, { withFileTypes: true });
      if (!entries.length) return "(empty)";
      return entries
        .slice(0, 200)
        .map((e) => `${e.name}${e.isDirectory() ? "/" : ""}`)
        .join("\n");
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a text file (or append to it). Creates parent folders as needed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        append: { type: "boolean", description: "Append instead of overwrite" },
      },
      required: ["path", "content"],
    },
    dangerous: true,
    touches: (a) => [expand(String(a?.path ?? ""))],
    describe: (a) => `${a?.append ? "APPEND to" : "WRITE"} file ${a?.path} (${String(a?.content ?? "").length} chars)`,
    async run(a) {
      const p = expand(str(a, "path"));
      const content = typeof a?.content === "string" ? a.content : "";
      await mkdir(dirname(p), { recursive: true });
      if (a?.append) await appendFile(p, content, "utf8");
      else await writeFile(p, content, "utf8");
      return `${a?.append ? "Appended to" : "Wrote"} ${p}`;
    },
  },
  {
    name: "delete_path",
    description: "Delete a file or folder (recursive). A copy is kept for 14 days so the user can /undo it (not for very large folders).",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    dangerous: true,
    touches: (a) => [expand(String(a?.path ?? ""))],
    describe: (a) => `DELETE ${a?.path} (a copy is kept for /undo unless it is very large)`,
    async run(a) {
      const p = expand(str(a, "path"));
      if (p === resolve("/") || p === homedir()) return "Refusing to delete a root or home directory.";
      await rm(p, { recursive: true, force: false });
      return `Deleted ${p}`;
    },
  },
  {
    name: "move_path",
    description: "Move or rename a file or folder. Refuses to overwrite an existing destination unless overwrite is true.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["from", "to"],
    },
    dangerous: true,
    touches: (a) => [expand(String(a?.from ?? "")), moveDest(expand(String(a?.from ?? "")), expand(String(a?.to ?? "")))],
    describe: (a) => `MOVE ${a?.from} -> ${a?.to}${a?.overwrite ? " (overwrite)" : ""}`,
    async run(a) {
      const from = expand(str(a, "from"));
      const to = expand(str(a, "to"));
      if (from === homedir() || from === resolve("/")) return "Refusing to move a root or home directory.";
      const dest = moveDest(from, to);
      if (existsSync(dest) && !a?.overwrite) return `${dest} already exists. Pass overwrite=true to replace it.`;
      if (existsSync(dest)) await rm(dest, { recursive: true });
      await mkdir(dirname(dest), { recursive: true });
      try {
        await rename(from, dest);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
        await cp(from, dest, { recursive: true });
        await rm(from, { recursive: true });
      }
      return `Moved ${from} -> ${dest}`;
    },
  },
];
