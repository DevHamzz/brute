import OpenAI from "openai";
import type { Config } from "./config.js";
import type { Tool } from "./tools/types.js";

type Msg = OpenAI.Chat.ChatCompletionMessageParam;

export type AgentEvent =
  | { type: "thinking" }
  | { type: "assistant"; text: string }
  | { type: "tool_call"; name: string; args: string }
  | { type: "tool_result"; name: string; output: string; ok: boolean }
  | { type: "error"; text: string };

const MAX_STEPS = 12;
const MAX_TOOL_OUTPUT = 6000;

function systemPrompt(): string {
  return [
    "You are BRUTE, a terminal AI agent running on the user's own computer.",
    `Platform: ${process.platform}. Working directory: ${process.cwd()}. Now: ${new Date().toString()}.`,
    "You act through tools: system control (lock, volume, apps, screenshots, shell), files, web, and the user's WhatsApp.",
    "Rules:",
    "- Prefer calling a tool over describing what you would do. Chain tools when a task needs several steps.",
    "- Be brief. No filler. Report what you actually did and what the tool returned.",
    "- Never invent tool results. If a tool fails, say so plainly and try a sensible alternative.",
    "- Dangerous tools ask the user for confirmation automatically; do not ask twice in chat.",
    "- For WhatsApp: read first, and only send a message when the user clearly asked you to. Quote exact message text you are about to send.",
    "- If the user's request is ambiguous in a way that could cause harm (who to message, what to delete), ask one short question first.",
  ].join("\n");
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
  private byName = new Map<string, Tool>();
  private toolDefs: OpenAI.Chat.ChatCompletionTool[];

  constructor(
    private cfg: Config,
    tools: Tool[],
    private confirm: (question: string) => Promise<boolean>,
    private emit: (e: AgentEvent) => void,
  ) {
    this.client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL });
    for (const t of tools) this.byName.set(t.name, t);
    this.toolDefs = tools.map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    this.reset();
  }

  reset() {
    this.messages = [{ role: "system", content: systemPrompt() }];
  }

  private trim() {
    if (this.messages.length <= 80) return;
    // Drop oldest turns but always keep the system prompt and start on a user message
    // so we never orphan a tool result from its tool call.
    let cut = this.messages.length - 50;
    while (cut < this.messages.length && this.messages[cut].role !== "user") cut++;
    this.messages = [this.messages[0], ...this.messages.slice(cut)];
  }

  async send(text: string): Promise<void> {
    this.messages.push({ role: "user", content: text });
    this.trim();

    for (let step = 0; step < MAX_STEPS; step++) {
      this.emit({ type: "thinking" });

      let msg: OpenAI.Chat.ChatCompletionMessage | undefined;
      try {
        const res = await this.client.chat.completions.create({
          model: this.cfg.model,
          messages: this.messages,
          tools: this.toolDefs,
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
        const tool = this.byName.get(name);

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
            if (tool.dangerous && !this.cfg.yolo) {
              const what = tool.describe ? tool.describe(args) : `${name} ${JSON.stringify(args)}`;
              allowed = await this.confirm(what);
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

    this.emit({ type: "error", text: `Stopped after ${MAX_STEPS} steps. Ask me to continue if it isn't done.` });
  }
}
