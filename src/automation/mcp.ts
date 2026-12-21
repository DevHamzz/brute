import { existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mcpFile } from "../config/paths.js";
import type { Tool } from "../tools/types.js";

/**
 * MCP lets BRUTE plug into any of the hundreds of existing tool servers
 * (Gmail, Calendar, GitHub, Notion, databases, Slack, ...).
 * Configure them in ~/.brute/mcp.json:
 *
 *   { "servers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\me"] } } }
 */
interface ServerCfg {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
}

export interface McpResult {
  tools: Tool[];
  servers: string[];
  errors: string[];
  close: () => Promise<void>;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export async function connectMcp(): Promise<McpResult> {
  const result: McpResult = { tools: [], servers: [], errors: [], close: async () => {} };
  const file = mcpFile();
  if (!existsSync(file)) return result;

  let cfg: { servers?: Record<string, ServerCfg> };
  try {
    cfg = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    result.errors.push(`mcp.json is not valid JSON: ${(e as Error).message}`);
    return result;
  }

  const clients: Client[] = [];

  await Promise.all(
    Object.entries(cfg.servers ?? {}).map(async ([server, s]) => {
      if (s.disabled) return;
      try {
        const client = new Client({ name: "brute", version: "0.1.0" });
        const transport = new StdioClientTransport({
          command: s.command,
          args: s.args ?? [],
          env: { ...(process.env as Record<string, string>), ...(s.env ?? {}) },
          stderr: "ignore",
        });
        await withTimeout(client.connect(transport), 45_000, `Connecting to "${server}"`);
        clients.push(client);
        const { tools } = await withTimeout(client.listTools(), 15_000, `Listing tools of "${server}"`);

        for (const t of tools) {
          const name = `${server}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
          const readOnly = t.annotations?.readOnlyHint === true;
          const schema = (t.inputSchema ?? { type: "object", properties: {} }) as Tool["parameters"];
          result.tools.push({
            name,
            description: `[${server}] ${t.description ?? t.name}`,
            parameters: schema.type === "object" ? schema : { type: "object", properties: {} },
            // Anything that isn't explicitly read-only asks first.
            dangerous: !readOnly,
            describe: (a) => `MCP ${server}/${t.name} ${JSON.stringify(a ?? {}).slice(0, 300)}`,
            async run(args) {
              const res = await client.callTool({ name: t.name, arguments: args ?? {} });
              const content = (res.content ?? []) as { type: string; text?: string }[];
              const text = content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
              if (res.isError) throw new Error(text || "MCP tool reported an error");
              return text || "(no output)";
            },
          });
        }
        result.servers.push(server);
      } catch (e) {
        result.errors.push(`${server}: ${(e as Error).message}`);
      }
    }),
  );

  result.close = async () => {
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  };
  return result;
}
