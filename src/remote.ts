import { EventEmitter } from "node:events";
import { formatAudit, tailAudit } from "./audit.js";
import type { Agent, AgentEvent, ConfirmRequest, Decision } from "./agent.js";
import type { RunQueue } from "./queue.js";
import { digitsOnly, getSettings, updateSettings } from "./settings.js";
import type { InboundMessage } from "./whatsapp.js";

/** Everything BRUTE sends to the phone starts with this, so it can recognise (and ignore) its own echoes. */
export const PREFIX = "🤖 ";

export interface ActivityEvent {
  source: "phone" | "job" | "system";
  kind: "user" | "assistant" | "tool" | "result" | "error" | "info";
  text: string;
  ok?: boolean;
}

/** The slice of the WhatsApp client the controller needs (lets tests use a fake). */
export interface WAPort extends EventEmitter {
  status: string;
  ownJids(): string[];
  sendText(jid: string, text: string): Promise<string | undefined>;
  sendFile(jid: string, path: string, caption?: string): Promise<void>;
}

export interface RemoteDeps {
  wa: WAPort;
  queue: RunQueue;
  /** Build the phone's agent. Called once, lazily. */
  makeAgent: (hooks: {
    confirm: (req: ConfirmRequest) => Promise<Decision>;
    emit: (e: AgentEvent) => void;
    sendFile: (path: string, caption?: string) => Promise<string>;
  }) => Agent;
  log: (e: ActivityEvent) => void;
  /** Extra summary lines for /status. */
  statusLines?: () => string[];
  now?: () => number;
  approvalTimeoutMs?: number;
}

const FRESH_MS = 120_000;
const IDLE_RESET_MS = 3 * 60 * 60_000;
const RATE_LIMIT = 12; // commands per minute
const MAX_REPLY = 3800;

const YES = /^(y|yes|yep|yeah|ok|okay|approve|allow|go|do it)$/i;
const ALWAYS = /^(a|always)$/i;
const NO = /^(n|no|nope|deny|cancel|stop)$/i;

const HELP = [
  "BRUTE remote. Just write what you want, or use:",
  "/lock - lock the laptop",
  "/screenshot - send a screenshot",
  "/status - battery, uptime, jobs",
  "/jobs - list schedules and triggers",
  "/audit [n] - recent actions",
  "/stop - cancel what I'm doing",
  "/clear - forget this conversation",
  "/off - turn remote control off (re-enable from the laptop)",
].join("\n");

export class RemoteController {
  private agent?: Agent;
  private seen = new Set<string>();
  private recent: number[] = [];
  private lastActivity = 0;
  private currentChat = "";
  private pending?: { resolve: (d: Decision) => void; timer: NodeJS.Timeout };
  private listener = (m: InboundMessage) => void this.onInbound(m);

  constructor(private d: RemoteDeps) {}

  attach() {
    this.d.wa.on("inbound", this.listener);
  }

  detach() {
    this.d.wa.off("inbound", this.listener);
    this.dropPending("no");
  }

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** The owner's own chat: where approvals go and where job results are delivered. */
  ownerChat(): string | undefined {
    return this.d.wa.ownJids()[0];
  }

  private isSelfChat(jid: string): boolean {
    return this.d.wa.ownJids().includes(jid);
  }

  /** Who may command BRUTE: the owner's own chat, plus any allow-listed numbers (never groups). */
  private authorize(m: InboundMessage): "owner" | "allowed" | undefined {
    if (m.isGroup) return undefined;
    if (this.isSelfChat(m.jid)) return m.fromMe ? "owner" : undefined;
    if (m.fromMe) return undefined; // the owner typing to someone else is not a command
    const digits = digitsOnly(m.jid.split("@")[0]);
    return getSettings().remote.allow.includes(digits) ? "allowed" : undefined;
  }

  private async say(jid: string, text: string): Promise<void> {
    const body = text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY)}\n… (truncated)` : text;
    try {
      await this.d.wa.sendText(jid, PREFIX + body);
    } catch (e) {
      this.d.log({ source: "system", kind: "error", text: `Could not reply on WhatsApp: ${(e as Error).message}` });
    }
  }

  private dropPending(d: Decision) {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    const { resolve } = this.pending;
    this.pending = undefined;
    resolve(d);
  }

  /**
   * Ask the owner to approve an action. The request always goes to the owner's own chat and only their own chat can
   * answer it. Returns "no" straight away if remote control is off or WhatsApp is down.
   */
  askOwner(summary: string, label: string): Promise<Decision> {
    const jid = this.ownerChat();
    if (!getSettings().remote.enabled || !jid || this.d.wa.status !== "open") return Promise.resolve("no");
    this.dropPending("no");
    const ms = this.d.approvalTimeoutMs ?? 5 * 60_000;
    return new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        resolve("timeout");
        void this.say(jid, "Approval expired. The action was not performed.");
      }, ms);
      this.pending = { resolve, timer };
      void this.say(jid, `⚠️ ${label} wants to:\n${summary.slice(0, 700)}\n\nReply YES to allow, NO to deny, or ALWAYS to allow this tool for the session. (Expires in ${Math.round(ms / 60000)} min)`);
    });
  }

  private rateLimited(): boolean {
    const t = this.now();
    this.recent = this.recent.filter((x) => t - x < 60_000);
    if (this.recent.length >= RATE_LIMIT) return true;
    this.recent.push(t);
    return false;
  }

  async onInbound(m: InboundMessage): Promise<void> {
    if (!getSettings().remote.enabled) return;
    const text = m.text.trim();
    if (!text) return;
    if (text.startsWith(PREFIX.trim())) return; // BRUTE's own reply echoing back
    const who = this.authorize(m);
    if (!who) return;
    if (Math.abs(this.now() - m.ts * 1000) > FRESH_MS) return; // stale or replayed
    if (this.seen.has(m.id)) return;
    this.seen.add(m.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);

    // An answer to a pending approval request (only the owner's own chat may answer).
    if (this.pending && who === "owner") {
      if (YES.test(text)) return this.dropPending("yes");
      if (ALWAYS.test(text)) return this.dropPending("always");
      if (NO.test(text)) return this.dropPending("no");
      this.dropPending("no"); // anything else counts as a no; the text is handled as a new command below
    }

    if (this.rateLimited()) {
      await this.say(m.jid, "Slow down: too many commands in the last minute.");
      return;
    }

    this.d.log({ source: "phone", kind: "user", text });
    this.currentChat = m.jid;
    if (text.startsWith("/")) return this.fastCommand(m.jid, text, who);
    await this.runAgent(m.jid, text);
  }

  private getAgent(): Agent {
    if (!this.agent) {
      this.agent = this.d.makeAgent({
        confirm: (req) => this.askOwner(req.summary, "BRUTE"),
        emit: (e) => this.forward(e),
        sendFile: async (path, caption) => {
          await this.d.wa.sendFile(this.currentChat, path, caption);
          return "Sent to your phone.";
        },
      });
    }
    return this.agent;
  }

  private forward(e: AgentEvent) {
    if (e.type === "assistant") this.d.log({ source: "phone", kind: "assistant", text: e.text });
    else if (e.type === "tool_call") this.d.log({ source: "phone", kind: "tool", text: `${e.name} ${e.args.slice(0, 120)}` });
    else if (e.type === "tool_result") this.d.log({ source: "phone", kind: "result", text: e.output.slice(0, 300), ok: e.ok });
    else if (e.type === "error") this.d.log({ source: "phone", kind: "error", text: e.text });
    else if (e.type === "info") this.d.log({ source: "phone", kind: "info", text: e.text });
  }

  private async runAgent(jid: string, text: string): Promise<void> {
    const agent = this.getAgent();
    if (this.lastActivity && this.now() - this.lastActivity > IDLE_RESET_MS) agent.reset();
    this.lastActivity = this.now();

    // Acknowledge slow requests so the phone isn't left wondering.
    const ack = setTimeout(() => void this.say(jid, "On it…"), 4000);
    let reply = "";
    let failed = false;
    try {
      reply = await this.d.queue.run("phone", (signal) => agent.send(text, { signal }));
    } catch (e) {
      failed = true;
      reply = `Something went wrong: ${(e as Error).message}`;
    } finally {
      clearTimeout(ack);
    }
    await this.say(jid, reply || (failed ? "Failed." : "Done."));
  }

  /** Deterministic commands that work even when the LLM is rate-limited. They use the same permission + audit path. */
  private async fastCommand(jid: string, text: string, who: "owner" | "allowed"): Promise<void> {
    const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
    const name = cmd.toLowerCase();
    const agent = this.getAgent();
    const call = async (tool: string, args: Record<string, unknown> = {}) =>
      this.d.queue.run(`phone:/${name}`, (signal) => agent.callTool(tool, args, signal));

    try {
      switch (name) {
        case "help":
        case "?":
          return void (await this.say(jid, HELP));
        case "stop": {
          const n = this.d.queue.cancelAll();
          this.dropPending("no");
          return void (await this.say(jid, n ? "Stopped." : "Nothing is running."));
        }
        case "clear":
          agent.reset();
          return void (await this.say(jid, "Conversation cleared."));
        case "off":
          if (who !== "owner") return void (await this.say(jid, "Only the owner can do that."));
          updateSettings((s) => {
            s.remote.enabled = false;
          });
          return void (await this.say(jid, "Remote control is OFF. Turn it on again from the laptop with /remote on."));
        case "lock": {
          const r = await call("lock_screen");
          return void (await this.say(jid, r.ok ? "Laptop locked 🔒" : r.output));
        }
        case "screenshot": {
          const r = await call("screenshot_to_phone", {});
          return void (await this.say(jid, r.ok ? "Here's your screen." : r.output));
        }
        case "status": {
          const r = await call("system_info");
          const extra = this.d.statusLines?.() ?? [];
          return void (await this.say(jid, [r.output, ...extra].join("\n")));
        }
        case "jobs": {
          const r = await call("list_jobs");
          return void (await this.say(jid, r.output));
        }
        case "audit": {
          const n = Math.min(20, Math.max(1, Number(rest[0]) || 8));
          const lines = tailAudit(n).map(formatAudit);
          return void (await this.say(jid, lines.length ? lines.join("\n") : "Nothing logged yet."));
        }
        default:
          return void (await this.say(jid, `Unknown command /${name}.\n\n${HELP}`));
      }
    } catch (e) {
      await this.say(jid, `Failed: ${(e as Error).message}`);
    }
  }
}
