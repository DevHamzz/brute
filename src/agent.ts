import OpenAI from "openai";
import type { Config } from "./config.js";
import { readMemory } from "./memory.js";
import type { ToolHost } from "./tools/host.js";

type Msg = OpenAI.Chat.ChatCompletionMessageParam;

export type Decision = "yes" | "always" | "no";

export type AgentEvent =
  | { type: "thinking" }
  | { type: "assistant"; text: string }
  | { type: "tool_call"; name: string; args: string }
  | { type: "tool_result"; name: string; output: string; ok: boolean }
  | { type: "error"; text: string };

const MAX_STEPS = Number(process.env.BRUTE_MAX_STEPS) || 25;
const MAX_TOOL_OUTPUT = 6000;

function systemPrompt(): string {
  const memory = readMemory();
  return [
    "You are BRUTE, a general-purpose agent running in the user's terminal, on the user's own computer, acting on their behalf.",
    `Platform: ${process.platform}. Working directory: ${process.cwd()}. Now: ${new Date().toString()}.`,
    "",
    "Your reach, from simplest to most powerful:",
    "1. Built-in tools: system control, files, web, WhatsApp, desktop keyboard/mouse, memory.",
    "2. A real browser (browser_* tools): use it for ANYTHING on a website: look things up, fill forms, shop, book, post, read email, check accounts.",
    "3. Shell and code: run_shell can run any program or script. Write a script with write_file and run it for anything computational.",
    "4. MCP tools (names like server__tool) connect to external services when the user has configured them.",
    "5. create_plugin: when no tool fits and code could do it, write yourself a new reusable tool, then use it.",
    "",
    "How to work:",
    "- Be resourceful. Do not say you cannot do something until you have tried the route above that fits. Chain tools over many steps.",
    "- Prefer acting over describing. Be brief; report what you did and what tools actually returned. Never invent results.",
    "- Browsing loop: browser_open, read the numbered elements, browser_click / browser_type by number, read the fresh snapshot, repeat.",
    "- Dangerous tools ask the user for confirmation automatically; do not ask twice in chat. If the user denies, stop and ask what they want.",
    "- For anything irreversible or public (sending messages, paying, posting, deleting), state exactly what you are about to do in the tool call so the user can judge it.",
    "- Never enter passwords or payment details yourself; if a login or payment is needed, tell the user to complete that step in the browser window, then continue.",
    "- If a request is ambiguous in a way that could cause harm (who to message, what to delete), ask ONE short question first.",
    "- Use `remember` for lasting facts the user tells you (preferences, names, paths).",
    memory ? `\nThings you know about the user (saved notes):\n${memory}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

function describeError(e: unknown): string {
  const err = e as any;
  const status = err?.status;
  const msg = err?.error?.message ?? err?.message ?? String(e);
  if (status === 401 || status === 403) return `API key rejected (${status}). Check API_KEY in your .env.`;
  if (status === 429) return "Rate limited by the provider. Wait a bit and try again (free tiers are strict).";
  return status ? `API error ${status}: ${msg}` : `Error: ${msg}`;
}

export class Agent {
  private client: OpenAI;
  private messages: Msg[] = [];
  private always = new Set<string>();

  constructor(
    private cfg: Config,
    private host: ToolHost,
    private confirm: (question: string) => Promise<Decision>,
    private emit: (e: AgentEvent) => void,
  ) {
    this.client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL });
    this.reset();
  }

  reset() {
    this.messages = [{ role: "system", content: systemPrompt() }];
    this.always.clear();
  }

  private trim() {
    if (this.messages.length <= 80) return;
    // Drop oldest turns but keep the system prompt and start on a user message,
    // so a tool result is never orphaned from its tool call.
    let cut = this.messages.length - 50;
    while (cut < this.messages.length && this.messages[cut].role !== "user") cut++;
    this.messages = [this.messages[0], ...this.messages.slice(cut)];
  }

  async send(text: string): Promise<void> {
    // Refresh the system prompt each turn so new memory notes and the clock are current.
    this.messages[0] = { role: "system", content: systemPrompt() };
    this.messages.push({ role: "user", content: text });
    this.trim();

    for (let step = 0; step < MAX_STEPS; step++) {
      this.emit({ type: "thinking" });

      // Plugins and MCP tools can appear mid-conversation, so rebuild the list every step.
      const toolDefs: OpenAI.Chat.ChatCompletionTool[] = this.host.all().map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));

      let msg: OpenAI.Chat.ChatCompletionMessage | undefined;
      try {
        const res = await this.client.chat.completions.create({
          model: this.cfg.model,
          messages: this.messages,
          tools: toolDefs,
          tool_choice: "auto",
        });
        msg = res.choices[0]?.message;
      } catch (e) {
        this.emit({ type: "error", text: describeError(e) });
        return;
      }
      if (!msg) {
        this.emit({ type: "error", text: "The model returned an empty response." });
        return;
      }

      const calls = msg.tool_calls ?? [];
      // Rebuild the assistant message with only standard fields; some providers reject extras.
      this.messages.push({
        role: "assistant",
        content: msg.content ?? null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });

      if (msg.content?.trim()) this.emit({ type: "assistant", text: msg.content.trim() });
      if (!calls.length) return;

      for (const call of calls) {
        if (call.type !== "function") continue;
        const name = call.function.name;
        const rawArgs = call.function.arguments || "{}";
        this.emit({ type: "tool_call", name, args: rawArgs });

        let output: string;
        let ok = true;
        const tool = this.host.get(name);

        if (!tool) {
          output = `Unknown tool: ${name}`;
          ok = false;
        } else {
          let args: any;
          try {
            args = JSON.parse(rawArgs);
          } catch {
            args = undefined;
          }
          if (args === undefined) {
            output = "Tool arguments were not valid JSON. Retry with valid JSON.";
            ok = false;
          } else {
            let allowed = true;
            if (tool.dangerous && !this.cfg.yolo && !this.always.has(name)) {
              const what = tool.describe ? tool.describe(args) : `${name} ${JSON.stringify(args)}`;
              const decision = await this.confirm(what);
              if (decision === "always") this.always.add(name);
              allowed = decision !== "no";
            }
            if (!allowed) {
              output = "The user denied this action. Do not retry it; ask what they want instead.";
              ok = false;
            } else {
              try {
                output = await tool.run(args);
              } catch (e) {
                output = `Tool error: ${(e as Error).message}`;
                ok = false;
              }
            }
          }
        }

        if (output.length > MAX_TOOL_OUTPUT) {
          output = output.slice(0, MAX_TOOL_OUTPUT) + `\n…[truncated ${output.length - MAX_TOOL_OUTPUT} chars]`;
        }
        this.emit({ type: "tool_result", name, output, ok });
        this.messages.push({ role: "tool", tool_call_id: call.id, content: output });
      }
    }

    this.emit({ type: "error", text: `Stopped after ${MAX_STEPS} steps. Say "continue" if it isn't done.` });
  }
}
