import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config/config.js";
import type { InboundMessage } from "../src/channels/whatsapp.js";

/** Point HOME at a fresh temp dir so tests never touch the real ~/.brute. Call once at the top of each test file. */
export function isolateHome(): string {
  const home = mkdtempSync(join(tmpdir(), "brute-test-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return home;
}

/** Wipe persisted state between tests (permissions, audit, settings, jobs, memory). */
export function resetState(home: string) {
  for (const f of ["permissions.json", "audit.jsonl", "settings.json", "jobs.json", "memory.md", "engine.lock", "usage.json", "history.jsonl", "history.jsonl.1", "undo/journal.json"]) {
    const p = join(home, ".brute", f);
    if (existsSync(p)) rmSync(p);
  }
  rmSync(join(home, ".brute", "undo"), { recursive: true, force: true });
}

export interface Reply {
  content?: string;
  tool_calls?: { name: string; args: unknown }[];
  /** Respond with an HTTP error instead of a completion. */
  status?: number;
  headers?: Record<string, string>;
  errorMessage?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface MockLlm {
  baseURL: string;
  requests: any[];
  close(): Promise<void>;
}

/** A tiny OpenAI-compatible server. `handler` sees each request body and decides the reply. */
export async function mockLlm(handler: (body: any, n: number) => Reply | Promise<Reply>, delayMs = 0): Promise<MockLlm> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = JSON.parse(raw || "{}");
      const n = requests.length;
      requests.push(body);
      const r = await handler(body, n);
      if (delayMs) await new Promise((ok) => setTimeout(ok, delayMs));
      if (r.status) {
        res.statusCode = r.status;
        for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: r.errorMessage ?? `HTTP ${r.status}`, code: r.status } }));
        return;
      }
      const message = {
        role: "assistant",
        content: r.content ?? null,
        ...(r.tool_calls
          ? {
              tool_calls: r.tool_calls.map((c, i) => ({
                id: `call_${n}_${i}`,
                type: "function",
                function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) },
              })),
            }
          : {}),
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: body.model ?? "m", choices: [{ index: 0, finish_reason: "stop", message }], ...(r.usage ? { usage: { ...r.usage, total_tokens: r.usage.prompt_tokens + r.usage.completion_tokens } } : {}) }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as any).port;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((ok) => (server.closeAllConnections?.(), server.close(() => ok()))),
  };
}

export function cfgFor(baseURL: string, over: Partial<Config> = {}): Config {
  return {
    backups: [],
    strategy: "failover",
    provider: "mock",
    providerLabel: "Mock",
    apiKey: "k",
    baseURL,
    model: "m",
    yolo: false,
    dataDir: "/tmp",
    visionMode: "off",
    visionModel: "",
    visionApiKey: "k",
    visionBaseURL: baseURL,
    fallbackModel: "",
    fastModel: "",
    dailyTokenBudget: 0,
    telegramToken: "",
    stt: { kind: "off", model: "", apiKey: "k", baseURL },
    ...over,
  };
}

/** Stand-in for the WhatsApp client. */
export class FakeWA extends EventEmitter {
  status = "open";
  managedElsewhere?: number;
  readonly self = "2348000000001@s.whatsapp.net";
  sent: { jid: string; text: string }[] = [];
  files: { jid: string; path: string; caption?: string }[] = [];
  voices: { jid: string; path: string; mime: string; ptt: boolean }[] = [];
  private n = 0;
  async sendVoice(jid: string, path: string, mime: string, ptt: boolean) {
    this.voices.push({ jid, path, mime, ptt });
  }

  ownJids() {
    return [this.self, "99887766@lid"];
  }
  hasSession() {
    return false;
  }
  nameOf(jid: string) {
    return jid.split("@")[0];
  }
  unavailableReason() {
    return "fake wa unavailable";
  }
  async sendText(jid: string, text: string) {
    this.sent.push({ jid, text });
    return `fake-${this.sent.length}`;
  }
  async sendFile(jid: string, path: string, caption?: string) {
    this.files.push({ jid, path, caption });
  }
  close() {}

  /** Build an inbound message (defaults: a fresh message the owner typed in their own chat). */
  msg(p: Partial<InboundMessage> & { text: string }): InboundMessage {
    return {
      id: `m${++this.n}`,
      jid: this.self,
      fromMe: true,
      isGroup: false,
      ts: Math.floor(Date.now() / 1000),
      chatName: "me",
      ...p,
    };
  }
  lastText(): string {
    return this.sent[this.sent.length - 1]?.text ?? "";
  }
}

export async function waitFor(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 5));
  }
}
