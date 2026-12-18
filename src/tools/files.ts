import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { str, type Tool } from "./types.js";

function expand(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return resolve(p);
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
        .map((e) => `${e.isDirectory() ? "[dir] " : "      "}${e.name}`)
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
    description: "Permanently delete a file or folder (recursive). Cannot be undone.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    dangerous: true,
    describe: (a) => `PERMANENTLY DELETE ${a?.path}`,
    async run(a) {
      const p = expand(str(a, "path"));
      if (p === resolve("/") || p === homedir()) return "Refusing to delete a root or home directory.";
      await rm(p, { recursive: true, force: false });
      return `Deleted ${p}`;
    },
  },
];
