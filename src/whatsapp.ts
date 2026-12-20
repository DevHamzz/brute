import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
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

/** A fresh, real-time message (not history sync). Used by remote control and triggers. */
export interface InboundMessage {
  id: string;
  jid: string;
  fromMe: boolean;
  isGroup: boolean;
  text: string;
  /** Unix seconds. */
  ts: number;
  pushName?: string;
  chatName: string;
  /** Set for voice notes (text is empty). */
  voice?: { download(): Promise<{ buffer: Buffer; mime: string }>; seconds?: number };
}

const MAX_STORED = 1000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

const IMAGE_EXT: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const DOC_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
};

/** Disappearing-message and view-once chats wrap the real message one level down. */
function unwrap(message: any): any {
  let m = message;
  for (let i = 0; i < 3 && m; i++) {
    const inner = m.ephemeralMessage?.message ?? m.viewOnceMessage?.message ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

function extractText(raw: any): string {
  const message = unwrap(raw);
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

function toSeconds(v: any): number {
  if (typeof v === "number") return v;
  if (v && typeof v.toNumber === "function") return v.toNumber();
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : Math.floor(Date.now() / 1000);
}

/** "2348012345678:12@s.whatsapp.net" -> "2348012345678@s.whatsapp.net" */
export const normalizeJid = (jid: string) => jid.replace(/:\d+(?=@)/, "");

export class WhatsApp extends EventEmitter {
  status: WAStatus = "idle";
  /** Set when another BRUTE process (the background daemon) owns the WhatsApp connection. */
  managedElsewhere?: number;
  readonly authDir = join(homedir(), ".brute", "wa-auth");
  private sock?: WASocket;
  private names = new Map<string, string>();
  private msgs: WAMessage[] = [];
  private sentIds = new Set<string>();

  hasSession(): boolean {
    return existsSync(join(this.authDir, "creds.json"));
  }

  /** Why WhatsApp can't be used right now, phrased for the model and the user. */
  unavailableReason(): string {
    if (this.managedElsewhere) {
      return `WhatsApp is handled by the BRUTE background daemon (pid ${this.managedElsewhere}); this window cannot use it. Stop the daemon with "npm run stop" to take over.`;
    }
    return `WhatsApp is not connected (status: ${this.status}). Ask the user to run /wa and scan the QR code.`;
  }

  private setStatus(s: WAStatus) {
    this.status = s;
    this.emit("status", s);
  }

  /** The user's own chat ids ("message yourself"), phone form first. */
  ownJids(): string[] {
    const u: any = this.sock?.user;
    if (!u) return [];
    return [u.id, u.lid].filter((x): x is string => typeof x === "string" && x.length > 0).map(normalizeJid);
  }

  async connect(): Promise<void> {
    if (this.managedElsewhere) return;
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
      messages?.forEach((m) => this.store(m, false, false));
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      // "append" can also carry fresh messages typed on the user's phone, so both count as live;
      // the consumers apply their own freshness checks.
      const live = type === "notify" || type === "append";
      for (const m of messages) this.store(m, type === "notify", live);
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

  private store(m: any, announce: boolean, live: boolean) {
    const jid: string | undefined = m.key?.remoteJid;
    if (!jid || jid === "status@broadcast" || !m.message) return;
    const id: string = m.key.id ?? `${Date.now()}`;
    // Echoes of messages BRUTE itself sent were already stored locally.
    if (this.sentIds.has(id)) return;
    const fromMe = !!m.key.fromMe;
    if (!fromMe && m.pushName && !jid.endsWith("@g.us")) this.names.set(jid, this.names.get(jid) ?? m.pushName);
    const text = extractText(m.message);
    if (!text) return;
    const sender = fromMe ? "me" : m.pushName ?? this.nameOf(m.key.participant ?? jid);
    const ts = toSeconds(m.messageTimestamp);
    const wam: WAMessage = { id, chat: jid, chatName: this.nameOf(jid), fromMe, sender, text, ts };
    if (this.msgs.some((x) => x.id === wam.id && x.chat === wam.chat)) return;
    this.msgs.push(wam);
    if (this.msgs.length > MAX_STORED) this.msgs.splice(0, this.msgs.length - MAX_STORED);
    if (announce && !fromMe) this.emit("message", wam);
    if (live) {
      const audio = unwrap(m.message)?.audioMessage;
      const inbound: InboundMessage = {
        id,
        jid,
        fromMe,
        isGroup: jid.endsWith("@g.us"),
        text: audio ? "" : text,
        ts,
        pushName: m.pushName ?? undefined,
        chatName: wam.chatName,
        voice: audio
          ? {
              seconds: Number(audio.seconds) || undefined,
              download: async () => {
                if (Number(audio.fileLength) > 20 * 1024 * 1024) throw new Error("that voice note is too large (over 20 MB)");
                const buffer = (await baileys.downloadMediaMessage(m, "buffer", {}, { logger: pino({ level: "silent" }) as any, reuploadRequest: this.sock!.updateMediaMessage })) as Buffer;
                return { buffer, mime: String(audio.mimetype ?? "audio/ogg") };
              },
            }
          : undefined,
      };
      this.emit("inbound", inbound);
    }
  }

  nameOf(jid: string): string {
    return this.names.get(jid) ?? jid.split("@")[0];
  }

  private requireOpen(): WASocket {
    if (this.status !== "open" || !this.sock) throw new Error(this.unavailableReason());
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

  private remember(jid: string, text: string, id: string | undefined) {
    if (id) {
      this.sentIds.add(id);
      if (this.sentIds.size > 500) this.sentIds.delete(this.sentIds.values().next().value as string);
    }
    this.msgs.push({
      id: id ?? `local-${Date.now()}`,
      chat: jid,
      chatName: this.nameOf(jid),
      fromMe: true,
      sender: "me",
      text,
      ts: Math.floor(Date.now() / 1000),
    });
    if (this.msgs.length > MAX_STORED) this.msgs.splice(0, this.msgs.length - MAX_STORED);
  }

  /** Send text to a JID. Returns the message id. */
  async sendText(jid: string, text: string): Promise<string | undefined> {
    const sock = this.requireOpen();
    const res = await sock.sendMessage(jid, { text });
    const id = res?.key?.id ?? undefined;
    this.remember(jid, text, id);
    return id;
  }

  /** Send an image or a document to a JID. */
  async sendFile(jid: string, path: string, caption?: string): Promise<void> {
    const sock = this.requireOpen();
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) throw new Error(`File is ${(size / 1048576).toFixed(1)} MB; the limit here is 50 MB.`);
    const buffer = readFileSync(path);
    const ext = extname(path).toLowerCase();
    const res = IMAGE_EXT[ext]
      ? await sock.sendMessage(jid, { image: buffer, caption })
      : await sock.sendMessage(jid, {
          document: buffer,
          fileName: basename(path),
          mimetype: DOC_MIME[ext] ?? "application/octet-stream",
          caption,
        });
    this.remember(jid, caption ? `[file ${basename(path)}] ${caption}` : `[file ${basename(path)}]`, res?.key?.id ?? undefined);
  }

  /** Send an audio file; ptt=true shows it as a voice note (needs Opus in Ogg). */
  async sendVoice(jid: string, path: string, mime: string, ptt: boolean): Promise<void> {
    const sock = this.requireOpen();
    const res = await sock.sendMessage(jid, { audio: readFileSync(path), mimetype: mime, ptt });
    this.remember(jid, "[voice reply]", res?.key?.id ?? undefined);
  }

  /** Used by the whatsapp_send tool: resolves a name or number, sends, returns the contact's display name. */
  async send(target: string, text: string): Promise<string> {
    const jid = this.resolve(target);
    await this.sendText(jid, text);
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
