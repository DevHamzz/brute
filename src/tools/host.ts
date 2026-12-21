import { loadPlugins } from "../automation/plugins.js";
import { closeBrowser } from "./browser.js";
import type { Tool } from "./types.js";

/** Holds every tool the agent can use. Plugins and MCP tools can change at runtime. */
export class ToolHost {
  private builtin: Tool[] = [];
  private plugins: Tool[] = [];
  private mcp: Tool[] = [];
  private mcpClose: () => Promise<void> = async () => {};

  setBuiltin(tools: Tool[]) {
    this.builtin = tools;
  }

  setMcp(tools: Tool[], close: () => Promise<void>) {
    this.mcp = tools;
    this.mcpClose = close;
  }

  /** All tools, de-duplicated by name (built-ins win). */
  all(): Tool[] {
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const t of [...this.builtin, ...this.plugins, ...this.mcp]) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }

  get(name: string): Tool | undefined {
    return this.all().find((t) => t.name === name);
  }

  pluginNames(): string[] {
    return this.plugins.map((t) => t.name);
  }

  async reloadPlugins(): Promise<{ count: number; errors: string[] }> {
    const { tools, errors } = await loadPlugins();
    this.plugins = tools;
    return { count: tools.length, errors };
  }

  async shutdown() {
    await this.mcpClose().catch(() => {});
    await closeBrowser().catch(() => {});
  }
}
