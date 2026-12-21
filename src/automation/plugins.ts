import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pluginDir } from "../config/paths.js";
import type { Tool } from "../tools/types.js";

/**
 * Plugins are plain ES modules in ~/.brute/plugins. Each exports a tool (or an array of tools):
 *
 *   export default {
 *     name: "word_count",
 *     description: "Count words in a text",
 *     parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
 *     async run({ text }) { return String(text.split(/\s+/).length); },
 *   };
 *
 * Plugin tools ALWAYS ask for confirmation before running, whatever the file says.
 */
export async function loadPlugins(): Promise<{ tools: Tool[]; errors: string[] }> {
  const dir = pluginDir();
  const tools: Tool[] = [];
  const errors: string[] = [];

  for (const file of readdirSync(dir).filter((f) => /\.(mjs|js)$/.test(f))) {
    try {
      const url = pathToFileURL(join(dir, file)).href + `?v=${Date.now()}`;
      const mod = await import(url);
      const exported = Array.isArray(mod.default) ? mod.default : [mod.default];
      for (const t of exported) {
        if (!t || typeof t.name !== "string" || typeof t.description !== "string" || typeof t.run !== "function") {
          throw new Error("must export default { name, description, parameters, run }");
        }
        const name = t.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
        tools.push({
          name,
          description: t.description,
          parameters: t.parameters?.type === "object" ? t.parameters : { type: "object", properties: {} },
          dangerous: true,
          describe: (a: unknown) => `PLUGIN ${name} ${JSON.stringify(a ?? {}).slice(0, 300)}`,
          run: async (a: unknown) => String(await t.run(a)),
        });
      }
    } catch (e) {
      errors.push(`${file}: ${(e as Error).message}`);
    }
  }
  return { tools, errors };
}
