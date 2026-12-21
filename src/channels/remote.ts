import { EventEmitter } from "node:events";
import { formatAudit, tailAudit } from "../data/audit.js";
import type { Agent, AgentEvent, ConfirmRequest, Decision } from "../core/agent.js";
import type { RunQueue } from "../core/queue.js";
import { digitsOnly, getSettings, updateSettings } from "../config/settings.js";
import type { InboundMessage } from "./whatsapp.js";
import { usageReport } from "../core/usage.js";
import { listUndo } from "../data/undo.js";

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
  sendVoice?(jid: string, path: string, mime: string, ptt: boolean): Promise<void>;
}

/** A command arriving from any chat app, after the transport has decided who sent it. */
export interface RemoteInbound {
  id: string;
  /** Chat to reply to. */
  chat: string;
  text: string;
  /** Unix seconds. */
  ts: number;
  /** owner = you; allowed = an allow-listed number; undefined = nobody we answer. */
  who: "owner" | "allowed" | undefined;
  /** Present for voice notes (text is empty until they are transcribed). */
  voice?: { download(): Promise<{ buffer: Buffer; mime: string }>; seconds?: number };
}

/** A chat app BRUTE can be driven from (WhatsApp, Telegram). */
export interface Transport {
  readonly name: string;
  /** Prefix on everything BRUTE sends, so echoes can be recognised. */
  readonly prefix: string;
  /** Connected and able to send. */
  readonly ready: boolean;
  /** The owner's own chat: where approvals and job results go. */
  ownerChat(): string | undefined;
  /** Turn a raw event from this app into a RemoteInbound. */
  parse(raw: any): RemoteInbound;
  subscribe(handler: (raw: any) => void): () => void;
  sendText(chat: string, text: string): Promise<void>;
  sendFile(chat: string, path: string, caption?: string): Promise<void>;
  /** Send an audio file as a voice note. Absent if the app can't. */
  sendVoice?(chat: string, path: string, mime: string, ptt: boolean): Promise<void>;
}

/** WhatsApp as a Transport. Owner = a message you typed in your own chat ("Message yourself"). */
export function waTransport(wa: WAPort): Transport {
  const isSelf = (jid: string) => wa.ownJids().includes(jid);
  return {
    name: "whatsapp",
    prefix: PREFIX,
    get ready() {
      return wa.status === "open";
    },
    ownerChat: () => wa.ownJids()[0],
    parse(m: InboundMessage): RemoteInbound {
      let who: RemoteInbound["who"];
      if (m.isGroup) who = undefined;
      else if (isSelf(m.jid)) who = m.fromMe ? "owner" : undefined;
      else if (m.fromMe) who = undefined; // the owner typing to someone else is not a command
      else who = getSettings().remote.allow.includes(digitsOnly(m.jid.split("@")[0])) ? "allowed" : undefined;
      return { id: m.id, chat: m.jid, text: m.text, ts: m.ts, who, voice: m.voice ? { download: m.voice.download, seconds: m.voice.seconds } : undefined };
    },
    subscribe(handler) {
      wa.on("inbound", handler);
      return () => void wa.off("inbound", handler);
    },
    async sendText(chat, text) {
      await wa.sendText(chat, text);
    },
    sendFile: (chat, path, caption) => wa.sendFile(chat, path, caption),
    ...(wa.sendVoice ? { sendVoice: (chat: string, path: string, mime: string, ptt: boolean) => wa.sendVoice!(chat, path, mime, ptt) } : {}),
  };
}

export interface RemoteDeps {
  /** WhatsApp (kept for convenience): wrapped with waTransport. Give either this or `transport`. */
  wa?: WAPort;
  transport?: Transport;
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
  /** Runs the self-check and returns a printable report. */
  doctor?: () => Promise<string>;
  /** Text to a voice file for spoken replies. Absent = no voice replies. */
  synthesize?: (text: string) => Promise<{ path: string; mime: string; ptt: boolean; cleanup: () => void } | null>;
  /** Speech-to-text for voice notes. Without it, voice notes get a "can't transcribe" reply. */
  transcribe?: (audio: Buffer, mime: string) => Promise<string>;
  /** For /usage: the daily token budget. */
  cfgBudget?: { dailyTokenBudget: number };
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
  "/usage - tokens used today",
  "/voice on|off - answer voice notes with a voice note",
  "/doctor - check that everything is working",
  "/undo - put back the last file change",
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
  private unsubscribe?: () => void;
  private t: Transport;

  constructor(private d: RemoteDeps) {
    if (d.transport) this.t = d.transport;
    else if (d.wa) this.t = waTransport(d.wa);
    else throw new Error("RemoteController needs a transport or a WhatsApp client");
  }

  get transport(): Transport {
    return this.t;
  }

  attach() {
    this.unsubscribe?.();
    this.unsubscribe = this.t.subscribe((raw) => void this.onInbound(raw));
  }

  detach() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.dropPending("no");
  }

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** The owner's own chat: where approvals go and where job results are delivered. */
  ownerChat(): string | undefined {
    return this.t.ownerChat();
  }

  /** Can this transport ask the owner something right now? */
  canAsk(): boolean {
    return getSettings().remote.enabled && !!this.t.ownerChat() && this.t.ready;
  }

  private async say(chat: string, text: string): Promise<void> {
    const body = text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY)}\n… (truncated)` : text;
    try {
      await this.t.sendText(chat, this.t.prefix + body);
    } catch (e) {
      this.d.log({ source: "system", kind: "error", text: `Could not reply on ${this.t.name}: ${(e as Error).message}` });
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
    if (!jid || !this.canAsk()) return Promise.resolve("no");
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

  async onInbound(raw: any): Promise<void> {
    if (!getSettings().remote.enabled) return;
    const m = this.t.parse(raw);
    const who = m.who;
    if (!who) return;
    let text = m.text.trim();
    if (!text && !m.voice) return;
    if (this.t.prefix && text.startsWith(this.t.prefix.trim())) return; // BRUTE's own reply echoing back
    if (Math.abs(this.now() - m.ts * 1000) > FRESH_MS) return; // stale or replayed
    if (this.seen.has(m.id)) return;
    this.seen.add(m.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);

    // Voice notes are never an approval, and never a slash command: mishearing "no" as "yes" must be impossible.
    if (m.voice) {
      if (this.pending && who === "owner") {
        await this.say(m.chat, "An approval is waiting. Please type YES or NO; voice notes can't approve actions.");
        return;
      }
      if (this.rateLimited()) return void (await this.say(m.chat, "Slow down: too many commands in the last minute."));
      const heard = await this.hear(m);
      if (!heard) return;
      await this.say(m.chat, `🎤 Heard: "${heard}"`);
      this.d.log({ source: "phone", kind: "user", text: `🎤 ${heard}` });
      this.currentChat = m.chat;
      await this.runAgent(m.chat, `[Voice note, transcribed automatically; it may contain mishearings, so if something risky is unclear, ask first] ${heard}`, true);
      return;
    }

    // An answer to a pending approval request (only the owner's own chat may answer).
    if (this.pending && who === "owner") {
      if (YES.test(text)) return this.dropPending("yes");
      if (ALWAYS.test(text)) return this.dropPending("always");
      if (NO.test(text)) return this.dropPending("no");
      this.dropPending("no"); // anything else counts as a no; the text is handled as a new command below
    }

    if (this.rateLimited()) {
      await this.say(m.chat, "Slow down: too many commands in the last minute.");
      return;
    }

    this.d.log({ source: "phone", kind: "user", text });
    this.currentChat = m.chat;
    if (text.startsWith("/")) return this.fastCommand(m.chat, text, who);
    await this.runAgent(m.chat, text);
  }

  /** Download and transcribe a voice note. Returns "" (after telling the user why) on failure. */
  private async hear(m: RemoteInbound): Promise<string> {
    if (!this.d.transcribe) {
      await this.say(m.chat, "Voice notes aren't set up. Set STT in .env (see the README), or type your command.");
      return "";
    }
    try {
      const { buffer, mime } = await m.voice!.download();
      const text = (await this.d.transcribe(buffer, mime)).trim();
      if (!text) {
        await this.say(m.chat, "I couldn't hear any words in that voice note.");
        return "";
      }
      return text;
    } catch (e) {
      await this.say(m.chat, `Couldn't transcribe that voice note: ${(e as Error).message}`);
      return "";
    }
  }

  private getAgent(): Agent {
    if (!this.agent) {
      this.agent = this.d.makeAgent({
        confirm: (req) => this.askOwner(req.summary, "BRUTE"),
        emit: (e) => this.forward(e),
        sendFile: async (path, caption) => {
          await this.t.sendFile(this.currentChat, path, caption);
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

  private async runAgent(jid: string, text: string, fromVoice = false): Promise<void> {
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
    if (fromVoice && !failed && reply) await this.speakBack(jid, reply);
  }

  /** Also send the answer as a voice note, when the user asked for that and this chat app can carry audio. */
  private async speakBack(jid: string, reply: string): Promise<void> {
    if (!getSettings().voiceReplies || !this.d.synthesize || !this.t.sendVoice) return;
    try {
      const v = await this.d.synthesize(reply);
      if (!v) return;
      try {
        await this.t.sendVoice(jid, v.path, v.mime, v.ptt);
      } finally {
        v.cleanup();
      }
    } catch (e) {
      this.d.log({ source: "phone", kind: "info", text: `Voice reply failed: ${(e as Error).message}` });
    }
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
        case "voice": {
          if (who !== "owner") return void (await this.say(jid, "Only the owner can do that."));
          const on = rest[0]?.toLowerCase();
          if (on !== "on" && on !== "off") return void (await this.say(jid, `Voice replies are ${getSettings().voiceReplies ? "ON" : "off"}. Use /voice on or /voice off.`));
          if (on === "on" && (!this.d.synthesize || !this.t.sendVoice)) return void (await this.say(jid, "This chat app or this computer can't send voice notes yet."));
          updateSettings((st) => {
            st.voiceReplies = on === "on";
          });
          return void (await this.say(jid, on === "on" ? "I'll answer your voice notes with a voice note (and the text)." : "Voice replies off."));
        }
        case "doctor": {
          if (!this.d.doctor) return void (await this.say(jid, "Doctor isn't available here."));
          await this.say(jid, "Checking…");
          return void (await this.say(jid, await this.d.doctor()));
        }
        case "jobs": {
          const r = await call("list_jobs");
          return void (await this.say(jid, r.output));
        }
        case "usage":
          return void (await this.say(jid, usageReport(this.d.cfgBudget ?? { dailyTokenBudget: 0 })));
        case "undo": {
          const last = listUndo(1)[0];
          if (!last) return void (await this.say(jid, "Nothing to undo."));
          const r = await call("undo_last");
          return void (await this.say(jid, r.ok ? r.output : r.output));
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
