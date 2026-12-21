import { randomInt, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { RemoteInbound, Transport } from "./remote.js";
import { getSettings, updateSettings } from "../config/settings.js";

type Fetch = (url: string, init?: any) => Promise<any>;

export interface TelegramOptions {
  token: string;
  fetchImpl?: Fetch;
  /** Override for tests. */
  apiBase?: string;
  /** Long-poll seconds (tests use 0). */
  pollSeconds?: number;
  now?: () => number;
}

const MAX_MSG = 4000;
const PAIR_TTL_MS = 10 * 60_000;
const MAX_PAIR_TRIES = 5;
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/**
 * Telegram bot as a second remote. Uses the official Bot API over long polling (no webhook, no open port).
 * Security: only ONE paired Telegram account is ever obeyed. Pairing needs a one-time code shown in your terminal.
 */
export class TelegramBot extends EventEmitter implements Transport {
  readonly name = "telegram";
  readonly prefix = "";
  username?: string;
  private running = false;
  private offset = 0;
  private abort?: AbortController;
  private pair?: { code: string; expires: number; tries: number };
  private f: Fetch;
  private base: string;
  private fileBase: string;

  constructor(private o: TelegramOptions) {
    super();
    this.f = o.fetchImpl ?? (fetch as Fetch);
    const root = o.apiBase ?? "https://api.telegram.org";
    this.base = `${root}/bot${o.token}`;
    this.fileBase = `${root}/file/bot${o.token}`;
  }

  private now() {
    return this.o.now ? this.o.now() : Date.now();
  }

  get ready(): boolean {
    return this.running && !!getSettings().telegram.ownerId;
  }

  get paired(): boolean {
    return !!getSettings().telegram.ownerId;
  }

  ownerChat(): string | undefined {
    const id = getSettings().telegram.ownerId;
    return id ? String(id) : undefined; // in a private chat the chat id equals the user id
  }

  // ----- Bot API -----

  private async api(method: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> {
    const res = await this.f(`${this.base}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) {
      const err: any = new Error(json?.description ?? `Telegram ${method} failed (${res.status})`);
      err.code = json?.error_code ?? res.status;
      throw err;
    }
    return json.result;
  }

  async start(): Promise<void> {
    if (this.running) return;
    const me = await this.api("getMe");
    this.username = me?.username;
    this.running = true;
    this.abort = new AbortController();
    void this.poll();
    this.emit("status", "connected");
  }

  stop(): void {
    this.running = false;
    this.abort?.abort();
    this.emit("status", "stopped");
  }

  private async poll(): Promise<void> {
    let backoff = 2000;
    while (this.running) {
      try {
        const updates: any[] = await this.api("getUpdates", { offset: this.offset, timeout: this.o.pollSeconds ?? 25, allowed_updates: ["message"] }, this.abort?.signal);
        backoff = 2000;
        for (const u of updates) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          try {
            await this.handleUpdate(u);
          } catch (e) {
            this.emit("error", e);
          }
        }
        if (!updates.length && (this.o.pollSeconds ?? 25) === 0) await new Promise((r) => setTimeout(r, 20));
      } catch (e) {
        if (!this.running) return;
        const code = (e as any).code;
        if (code === 401) {
          this.running = false;
          this.emit("fatal", "Telegram rejected the bot token (401). Check TELEGRAM_BOT_TOKEN in .env.");
          return;
        }
        if (code === 409) {
          this.running = false;
          this.emit("fatal", "Another program is already polling this Telegram bot (409). Only one BRUTE can use a bot token.");
          return;
        }
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  // ----- pairing -----

  /** Start pairing: returns the code to type into the bot. Valid 10 minutes, 5 attempts. */
  beginPairing(): string {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.pair = { code, expires: this.now() + PAIR_TTL_MS, tries: 0 };
    return code;
  }

  unpair(): void {
    updateSettings((s) => {
      s.telegram = {};
    });
    this.pair = undefined;
  }

  private tryPair(from: any, chatId: number, text: string): "paired" | "wrong" | "none" {
    const m = /^\/pair(?:@\w+)?\s+(\d{6})$/.exec(text.trim());
    if (!m || !this.pair) return "none";
    if (this.now() > this.pair.expires || this.pair.tries >= MAX_PAIR_TRIES) {
      this.pair = undefined;
      return "none";
    }
    this.pair.tries++;
    const a = Buffer.from(m[1]);
    const b = Buffer.from(this.pair.code);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return "wrong";
    updateSettings((s) => {
      s.telegram = { ownerId: from.id, ownerName: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username };
    });
    this.pair = undefined;
    void chatId;
    return "paired";
  }

  // ----- incoming -----

  private async handleUpdate(u: any): Promise<void> {
    const msg = u.message;
    if (!msg?.from || !msg.chat || msg.chat.type !== "private" || msg.from.is_bot) return;
    const text: string = typeof msg.text === "string" ? msg.text : "";
    const owner = getSettings().telegram.ownerId;

    if (text.startsWith("/pair")) {
      const r = this.tryPair(msg.from, msg.chat.id, text);
      if (r === "paired") await this.sendText(String(msg.chat.id), "Paired ✅ This chat is now BRUTE's remote. Turn remote control on from the laptop with /remote on.");
      else if (r === "wrong") await this.sendText(String(msg.chat.id), "Wrong code.");
      return; // anything else about pairing is ignored silently
    }
    if (!owner || msg.from.id !== owner) return; // strangers get no reply at all

    const voiceObj = msg.voice ?? msg.audio;
    const inbound: RemoteInbound = {
      id: `tg${u.update_id}`,
      chat: String(msg.chat.id),
      text,
      ts: msg.date,
      who: "owner",
      voice: voiceObj
        ? {
            seconds: voiceObj.duration,
            download: async () => {
              if ((voiceObj.file_size ?? 0) > 20 * 1024 * 1024) throw new Error("that voice note is too large (over 20 MB)");
              const info = await this.api("getFile", { file_id: voiceObj.file_id });
              const res = await this.f(`${this.fileBase}/${info.file_path}`);
              if (!res.ok) throw new Error(`could not download the voice note (${res.status})`);
              return { buffer: Buffer.from(await res.arrayBuffer()), mime: String(voiceObj.mime_type ?? "audio/ogg") };
            },
          }
        : undefined,
    };
    if (!inbound.text && !inbound.voice) return; // photos, stickers etc. are ignored
    this.emit("inbound", inbound);
  }

  // ----- Transport -----

  parse(raw: RemoteInbound): RemoteInbound {
    // Re-check at parse time so un-pairing takes effect even for events already in flight.
    return getSettings().telegram.ownerId ? raw : { ...raw, who: undefined };
  }

  subscribe(handler: (raw: any) => void): () => void {
    this.on("inbound", handler);
    return () => void this.off("inbound", handler);
  }

  async sendText(chat: string, text: string): Promise<void> {
    for (let i = 0; i < text.length || i === 0; i += MAX_MSG) {
      await this.api("sendMessage", { chat_id: Number(chat), text: text.slice(i, i + MAX_MSG), disable_web_page_preview: true });
    }
  }

  /** Opus/Ogg goes out as a real voice note; anything else as a document, which every phone can play. */
  async sendVoice(chat: string, path: string, mime: string, ptt: boolean): Promise<void> {
    const data = await readFile(path);
    const form = new FormData();
    form.set("chat_id", chat);
    form.set(ptt ? "voice" : "document", new Blob([data], { type: mime }), basename(path));
    const res = await this.f(`${this.base}/${ptt ? "sendVoice" : "sendDocument"}`, { method: "POST", body: form });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) throw new Error(json?.description ?? `Telegram voice upload failed (${res.status})`);
  }

  async sendFile(chat: string, path: string, caption?: string): Promise<void> {
    const data = await readFile(path);
    if (data.length > 50 * 1024 * 1024) throw new Error("file is over Telegram's 50 MB bot limit");
    const isImage = IMAGE_EXT.has(extname(path).toLowerCase()) && data.length < 10 * 1024 * 1024;
    const form = new FormData();
    form.set("chat_id", chat);
    if (caption) form.set("caption", caption.slice(0, 1000));
    form.set(isImage ? "photo" : "document", new Blob([data]), basename(path));
    const res = await this.f(`${this.base}/${isImage ? "sendPhoto" : "sendDocument"}`, { method: "POST", body: form });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) throw new Error(json?.description ?? `Telegram upload failed (${res.status})`);
  }
}
