import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMemory, forgetMemory, readMemory } from "../data/memory.js";
import { pluginDir } from "../config/paths.js";
import type { ToolHost } from "./host.js";
import { str, type Tool } from "./types.js";

/** Tools that let BRUTE remember things and extend itself. */
export function selfTools(host: ToolHost): Tool[] {
  return [
    {
      name: "remember",
      description:
        "Save a durable note about the user or their setup (preferences, names, paths, routines) so it is available in future sessions.",
      parameters: {
        type: "object",
        properties: { note: { type: "string", description: "One short fact, written as a plain sentence" } },
        required: ["note"],
      },
      async run(a) {
        addMemory(str(a, "note"));
        return "Saved.";
      },
    },
    {
      name: "recall",
      description: "Show all saved notes.",
      parameters: { type: "object", properties: {} },
      async run() {
        return readMemory() || "(no notes saved yet)";
      },
    },
    {
      name: "forget",
      description: "Delete saved notes that contain the given text.",
      parameters: {
        type: "object",
        properties: { match: { type: "string" } },
        required: ["match"],
      },
      dangerous: true,
      describe: (a) => `FORGET every saved note containing "${a?.match}"`,
      async run(a) {
        return `Removed ${forgetMemory(str(a, "match"))} note(s).`;
      },
    },
    {
      name: "create_plugin",
      description:
        "Teach yourself a NEW tool by writing a plugin. Use this when no existing tool can do what the user wants and it can be done with code (Node.js built-ins, fetch, child_process, or npm packages already installed). " +
        "`code` must be a complete ES module with a default export: " +
        "export default { name: 'tool_name', description: '...', parameters: { type: 'object', properties: {...}, required: [...] }, async run(args) { return 'string result'; } }. " +
        "The plugin loads immediately and appears as a tool you can call right away. Keep it small and focused.",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "File name slug, letters/digits/dash/underscore, e.g. 'weather'" },
          code: { type: "string", description: "Complete ES module source" },
        },
        required: ["file", "code"],
      },
      dangerous: true,
      describe: (a) => {
        const code = String(a?.code ?? "");
        const shown = code.split("\n").slice(0, 40).join("\n");
        const more = code.split("\n").length > 40 ? "\n… (more lines)" : "";
        return `CREATE PLUGIN "${a?.file}" (code that will run on your machine):\n${shown}${more}`;
      },
      async run(a) {
        const slug = str(a, "file");
        if (!/^[a-zA-Z0-9_-]{2,40}$/.test(slug)) throw new Error("file must be 2-40 chars: letters, digits, - or _");
        const code = str(a, "code");
        if (!/export\s+default/.test(code)) throw new Error("code must contain `export default`");
        writeFileSync(join(pluginDir(), `${slug}.mjs`), code, "utf8");
        const { count, errors } = await host.reloadPlugins();
        const mine = errors.filter((e) => e.startsWith(`${slug}.mjs`));
        if (mine.length) return `Plugin written but failed to load: ${mine.join("; ")}. Fix the code and call create_plugin again.`;
        return `Plugin "${slug}" created. ${count} plugin tool(s) loaded: ${host.pluginNames().join(", ")}. You can call it now.`;
      },
    },
    {
      name: "reload_plugins",
      description: "Reload all plugins from ~/.brute/plugins (after editing them).",
      parameters: { type: "object", properties: {} },
      async run() {
        const { count, errors } = await host.reloadPlugins();
        return `${count} plugin tool(s) loaded.${errors.length ? ` Errors: ${errors.join("; ")}` : ""}`;
      },
    },
  ];
}
