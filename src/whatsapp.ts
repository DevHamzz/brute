import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import pino from "pino";

// Baileys is CommonJS; loading it through require avoids ESM default-export quirks.
const require = createRequire(import.meta.url);
const baileys = require("@whiskeysockets/baileys") as typeof import("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;
type WASocket = ReturnType<typeof makeWASocket>;

export type WAStatus = "idle" | "connecting" | "qr" | "open" | "closed" | "logged_out";

export interface WAMessage {
  id: string;
  chat: string;
  chatName: string;
  fromMe: boolean;
  sender: string;
  text: string;
  ts: number;
}

const MAX_STORED = 1000;

function extractText(message: any): string {
  if (!message) return "";
  const caption =
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption;
  if (caption) return caption;
  if (message.imageMessage) return "[image]";
  if (message.audioMessage) return "[voice/audio]";
  if (message.videoMessage) return "[video]";
  if (message.stickerMessage) return "[sticker]";
  if (message.documentMessage) return "[document]";
  if (message.contactMessage) return "[contact]";
  if (message.locationMessage) return "[location]";
  return "";
}

export class WhatsApp extends EventEmitter {
  status: WAStatus = "idle";
  readonly authDir = join(homedir(), ".brute", "wa-auth");
  private sock?: WASocket;
  private names = new Map<string, string>();
  private msgs: WAMessage[] = [];

  hasSession(): boolean {
    return existsSync(join(this.authDir, "creds.json"));
  }

  private setStatus(s: WAStatus) {
    this.status = s;
    this.emit("status", s);
  }

  async connect(): Promise<void> {
    if (this.status === "open" || this.status === "connecting" || this.status === "qr") return;
    mkdirSync(this.authDir, { recursive: true });
    this.setStatus("connecting");

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const latest = await fetchLatestBaileysVersion().catch(() => undefined);

    const sock = makeWASocket({
      auth: state,
      version: latest?.version,
      logger: pino({ level: "silent" }) as any,
      browser: ["BRUTE", "Desktop", "1.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (u) => {
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        this.setStatus("qr");
        this.emit("qr", qr);
      }
      if (connection === "open") {
        this.setStatus("open");
        void this.loadGroups();
      }
      if (connection === "close") {
        const code = (lastDisconnect?.error as any)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          rmSync(this.authDir, { recursive: true, force: true });
          this.setStatus("logged_out");
        } else {
          // Includes the normal "restart required" right after scanning the QR code.
          this.status = "idle";
          this.emit("status", "closed");
          setTimeout(() => void this.connect().catch((e) => this.emit("error_msg", String(e))), 2000);
        }
      }
    });

    const learnContact = (c: { id?: string | null; name?: string | null; notify?: string | null }) => {
      if (!c.id) return;
      const n = c.name ?? c.notify;
      if (n) this.names.set(c.id, n);
    };
    sock.ev.on("contacts.upsert", (cs) => cs.forEach(learnContact));
    sock.ev.on("contacts.update", (cs) => cs.forEach(learnContact));
    sock.ev.on("chats.upsert", (cs) => cs.forEach((c) => c.id && c.name && this.names.set(c.id, c.name)));
    sock.ev.on("messaging-history.set", ({ contacts, chats, messages }) => {
      contacts?.forEach(learnContact);
      chats?.forEach((c) => c.id && c.name && this.names.set(c.id, c.name));
      messages?.forEach((m) => this.store(m, false));
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      for (const m of messages) this.store(m, type === "notify");
    });
  }

  private async loadGroups() {
    try {
      const groups = await this.sock?.groupFetchAllParticipating();
      for (const g of Object.values(groups ?? {})) this.names.set(g.id, g.subject);
    } catch {
      /* groups are optional */
    }
  }

  private store(m: any, announce: boolean) {
    const jid: string | undefined = m.key?.remoteJid;
    if (!jid || jid === "status@broadcast" || !m.message) return;
    const fromMe = !!m.key.fromMe;
    if (!fromMe && m.pushName && !jid.endsWith("@g.us")) this.names.set(jid, this.names.get(jid) ?? m.pushName);
    const text = extractText(m.message);
    if (!text) return;
    const sender = fromMe ? "me" : m.pushName ?? this.nameOf(m.key.participant ?? jid);
    const wam: WAMessage = {
      id: m.key.id ?? `${Date.now()}`,
      chat: jid,
      chatName: this.nameOf(jid),
      fromMe,
      sender,
      text,
      ts: Number(m.messageTimestamp ?? Date.now() / 1000),
    };
    if (this.msgs.some((x) => x.id === wam.id && x.chat === wam.chat)) return;
    this.msgs.push(wam);
    if (this.msgs.length > MAX_STORED) this.msgs.splice(0, this.msgs.length - MAX_STORED);
    if (announce && !fromMe) this.emit("message", wam);
  }

  nameOf(jid: string): string {
    return this.names.get(jid) ?? jid.split("@")[0];
  }

  private requireOpen(): WASocket {
    if (this.status !== "open" || !this.sock) {
      throw new Error(
        `WhatsApp is not connected (status: ${this.status}). Ask the user to run /wa and scan the QR code.`,
      );
    }
    return this.sock;
  }

  /** Turn a phone number, JID or contact/group name into a JID. */
  resolve(target: string): string {
    const t = target.trim();
    if (t.includes("@")) return t;
    const digits = t.replace(/[\s()+-]/g, "");
    if (/^\d{7,15}$/.test(digits)) return `${digits}@s.whatsapp.net`;

    const q = t.toLowerCase();
    const all = [...this.names.entries()];
    let hits = all.filter(([, n]) => n.toLowerCase() === q);
    if (!hits.length) hits = all.filter(([, n]) => n.toLowerCase().includes(q));
    const unique = [...new Map(hits).entries()];
    if (unique.length === 1) return unique[0][0];
    if (unique.length === 0)
      throw new Error(`No contact or group matching "${target}". Use a phone number with country code, e.g. 2348012345678.`);
    throw new Error(
      `"${target}" is ambiguous: ${unique
        .slice(0, 8)
        .map(([j, n]) => `${n} (${j.split("@")[0]})`)
        .join(", ")}. Ask the user which one.`,
    );
  }

  listChats(limit = 15): { jid: string; name: string; last: string; ts: number }[] {
    const latest = new Map<string, WAMessage>();
    for (const m of this.msgs) {
      const cur = latest.get(m.chat);
      if (!cur || m.ts >= cur.ts) latest.set(m.chat, m);
    }
    return [...latest.values()]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map((m) => ({ jid: m.chat, name: this.nameOf(m.chat), last: m.text, ts: m.ts }));
  }

  readMessages(target: string | undefined, limit = 15): WAMessage[] {
    const jid = target ? this.resolve(target) : undefined;
    const list = jid ? this.msgs.filter((m) => m.chat === jid) : this.msgs;
    return list.slice(-limit);
  }

  async send(target: string, text: string): Promise<string> {
    const sock = this.requireOpen();
    const jid = this.resolve(target);
    await sock.sendMessage(jid, { text });
    this.store(
      { key: { remoteJid: jid, fromMe: true, id: `local-${Date.now()}` }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) },
      false,
    );
    return this.nameOf(jid);
  }

  async logout(): Promise<void> {
    try {
      await this.sock?.logout();
    } catch {
      /* already closed */
    }
    rmSync(this.authDir, { recursive: true, force: true });
    this.setStatus("logged_out");
  }

  close() {
    try {
      this.sock?.end(undefined);
    } catch {
      /* ignore */
    }
  }
}
