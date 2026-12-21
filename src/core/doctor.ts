import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Config } from "../config/config.js";
import { sttAvailable } from "../voice/stt.js";
import { exec, isMac, isWin } from "../tools/exec.js";

export type Level = "ok" | "warn" | "fail" | "skip";
export interface Check {
  name: string;
  level: Level;
  detail: string;
  /** What to do about it (only for warn/fail). */
  fix?: string;
}

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface DoctorDeps {
  fetch?: FetchLike;
  /** WhatsApp state, Telegram state and so on come from the engine so this file stays testable. */
  wa?: { status: string; hasSession: boolean };
  telegram?: { paired: boolean; ready: boolean };
  remoteOn?: boolean;
  readClipboard?: () => Promise<string>;
  hasCommand?: (cmd: string) => Promise<boolean>;
  envFiles?: string[];
  timeoutMs?: number;
}

/** What a key for each provider looks like. A key that doesn't match is the classic cause of a 401. */
const KEY_SHAPE: Record<string, { re: RegExp; hint: string }> = {
  groq: { re: /^gsk_/, hint: "Groq keys start with gsk_" },
  gemini: { re: /^AIza/, hint: "Gemini keys start with AIza" },
  openrouter: { re: /^sk-or-/, hint: "OpenRouter keys start with sk-or-" },
};

/** Names that appear twice in one .env file (the last one silently wins) or differ between the two files. */
export function envProblems(files: string[]): string[] {
  const out: string[] = [];
  const seenAcross = new Map<string, { file: string; value: string }>();
  for (const f of files) {
    if (!existsSync(f)) continue;
    const inFile = new Map<string, string>();
    for (const raw of readFileSync(f, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
      if (!m) continue;
      const [, k, v] = m;
      if (inFile.has(k)) out.push(`${k} is set twice in ${f}. Only the last one is used. Give each extra provider its own name, e.g. OPENROUTER_API_KEY.`);
      inFile.set(k, v);
    }
    for (const [k, v] of inFile) {
      const prev = seenAcross.get(k);
      if (prev && prev.value !== v && !/TOKEN_BUDGET/.test(k)) out.push(`${k} differs between ${prev.file} and ${f}. The first file read wins, so the second is ignored.`);
      else if (!prev) seenAcross.set(k, { file: f, value: v });
    }
  }
  return out;
}

async function pingProvider(label: string, id: string, baseURL: string, apiKey: string, models: string[], f: FetchLike, timeoutMs: number): Promise<Check> {
  const name = `${label} API`;
  if (!apiKey) return { name, level: "fail", detail: "no API key set", fix: id === "" ? "Set API_KEY in .env" : `Set ${id.toUpperCase()}_API_KEY in .env` };
  const shape = KEY_SHAPE[id];
  const shapeWarn = shape && !shape.re.test(apiKey) ? ` (the key doesn't look like a ${label} key: ${shape.hint})` : "";
  const t0 = Date.now();
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await f(`${baseURL.replace(/\/$/, "")}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
    const ms = Date.now() - t0;
    if (res.status === 401 || res.status === 403)
      return { name, level: "fail", detail: `key rejected (${res.status})${shapeWarn}`, fix: shape ? `Create a fresh key and paste it with no spaces or quotes. ${shape.hint}.` : "Create a fresh key and paste it with no spaces or quotes." };
    if (res.status === 429) return { name, level: "warn", detail: `reachable but rate limited (429), ${ms}ms${shapeWarn}` };
    if (!res.ok) return { name, level: "warn", detail: `answered with HTTP ${res.status} in ${ms}ms${shapeWarn}` };
    let missing: string[] = [];
    try {
      const j = await res.json();
      const ids = new Set<string>((j?.data ?? j?.models ?? []).map((m: any) => String(m.id ?? m.name ?? "").replace(/^models\//, "")));
      if (ids.size > 5) missing = models.filter((m) => m && !ids.has(m));
    } catch {
      /* some providers return a list we can't parse; the key still works */
    }
    if (missing.length)
      return { name, level: "warn", detail: `key works (${ms}ms) but model not offered: ${missing.join(", ")}`, fix: `Pick another with MODEL= / FAST_MODEL= / FALLBACK_MODEL= in .env (the provider may have renamed it).` };
    return { name, level: shapeWarn ? "warn" : "ok", detail: `key works, answered in ${ms}ms${shapeWarn}` };
  } catch (e) {
    const aborted = (e as any)?.name === "AbortError";
    return { name, level: "fail", detail: aborted ? `no answer within ${Math.round(timeoutMs / 1000)}s` : `can't reach it: ${(e as Error).message}`, fix: "Check your internet connection, VPN or firewall." };
  }
}

async function defaultHasCommand(cmd: string): Promise<boolean> {
  const r = await exec(isWin ? "where" : "which", [cmd], { timeout: 4000 });
  return r.code === 0;
}

export async function runDoctor(cfg: Config, d: DoctorDeps = {}): Promise<Check[]> {
  const f: FetchLike = d.fetch ?? (fetch as any);
  const timeoutMs = d.timeoutMs ?? 8000;
  const out: Check[] = [];

  const major = Number(process.versions.node.split(".")[0]);
  out.push(major >= 20 ? { name: "Node.js", level: "ok", detail: `v${process.versions.node}` } : { name: "Node.js", level: "fail", detail: `v${process.versions.node} is too old`, fix: "Install Node 20 or newer." });

  const files = d.envFiles ?? [join(process.cwd(), ".env"), join(homedir(), ".brute", ".env")];
  const problems = envProblems(files);
  out.push(problems.length ? { name: "Settings files", level: "warn", detail: problems.join(" "), fix: "Open the file with notepad and fix it." } : { name: "Settings files", level: "ok", detail: "no duplicated or conflicting settings" });

  // Providers in parallel: one slow provider must not slow the whole report.
  const models = [cfg.model, cfg.fastModel, cfg.fallbackModel].filter(Boolean);
  const checks = [pingProvider(`${cfg.providerLabel} (main)`, cfg.provider, cfg.baseURL, cfg.apiKey, models, f, timeoutMs)];
  for (const b of cfg.backups ?? []) checks.push(pingProvider(`${b.label} (backup)`, b.id, b.baseURL, b.apiKey, [b.model], f, timeoutMs));
  out.push(...(await Promise.all(checks)));
  if (!(cfg.backups ?? []).length) out.push({ name: "Backup provider", level: "warn", detail: "none set, so an outage means no answers", fix: "Add OPENROUTER_API_KEY or GEMINI_API_KEY to .env." });

  if (d.wa) {
    if (d.wa.status === "open") out.push({ name: "WhatsApp", level: "ok", detail: "linked and online" });
    else if (!d.wa.hasSession) out.push({ name: "WhatsApp", level: "skip", detail: "not linked", fix: "Type /wa to link it (optional)." });
    else out.push({ name: "WhatsApp", level: "warn", detail: `linked but ${d.wa.status}`, fix: "Check the phone is online. If it stays stuck, /wa logout then /wa." });
  }
  if (cfg.telegramToken) {
    const r = await (async () => {
      try {
        const res = await f(`https://api.telegram.org/bot${cfg.telegramToken}/getMe`);
        return res.status === 401 ? "bad" : res.ok ? "ok" : "err";
      } catch {
        return "net";
      }
    })();
    if (r === "bad") out.push({ name: "Telegram", level: "fail", detail: "bot token rejected", fix: "Copy the token from @BotFather again." });
    else if (r === "net" || r === "err") out.push({ name: "Telegram", level: "warn", detail: "can't reach Telegram right now" });
    else if (!d.telegram?.paired) out.push({ name: "Telegram", level: "warn", detail: "bot works but no chat is paired", fix: "Run /telegram pair." });
    else out.push({ name: "Telegram", level: "ok", detail: d.telegram.ready ? "paired and listening" : "paired (starting up)" });
  } else out.push({ name: "Telegram", level: "skip", detail: "no TELEGRAM_BOT_TOKEN set (optional)" });

  if (d.remoteOn !== undefined) out.push({ name: "Phone remote", level: d.remoteOn ? "ok" : "skip", detail: d.remoteOn ? "on" : "off (turn on with /remote on)" });

  out.push(
    sttAvailable(cfg)
      ? { name: "Voice notes", level: "ok", detail: `transcribed with ${cfg.stt.kind} (${cfg.stt.model})` }
      : { name: "Voice notes", level: "skip", detail: "speech-to-text is off, so voice notes can't be understood", fix: "Set STT=whisper (Groq) or STT=gemini with a key." },
  );

  const ffmpeg = await (d.hasCommand ?? defaultHasCommand)("ffmpeg").catch(() => false);
  out.push(
    ffmpeg && sttAvailable(cfg)
      ? { name: "Voice chat (/talk)", level: "ok", detail: "ffmpeg found and speech-to-text is set up" }
      : { name: "Voice chat (/talk)", level: "skip", detail: [ffmpeg ? "" : "ffmpeg isn't installed", sttAvailable(cfg) ? "" : "speech-to-text is off"].filter(Boolean).join(" and "), fix: [ffmpeg ? "" : (isWin ? "Install ffmpeg: winget install Gyan.FFmpeg (then open a new terminal)." : "Install ffmpeg."), sttAvailable(cfg) ? "" : "Set STT=whisper (Groq key) or STT=gemini in .env."].filter(Boolean).join(" ") },
  );

  try {
    await (d.readClipboard ?? (await import("../platform/clipboard.js")).readClipboard)();
    out.push({ name: "Clipboard", level: "ok", detail: "readable" });
  } catch (e) {
    out.push({ name: "Clipboard", level: "warn", detail: (e as Error).message, fix: "/do needs a clipboard tool." });
  }

  const has = d.hasCommand ?? defaultHasCommand;
  const speechOk = isWin ? await has("powershell") : isMac ? await has("say") : (await has("espeak-ng")) || (await has("espeak")) || (await has("spd-say"));
  out.push(speechOk ? { name: "Speech (/speak)", level: "ok", detail: "a speech engine is available" } : { name: "Speech (/speak)", level: "skip", detail: "no speech engine found (optional)" });
  return out;
}

const ICON: Record<Level, string> = { ok: "✔", warn: "!", fail: "✖", skip: "-" };

export function formatDoctor(checks: Check[]): string {
  const lines = checks.map((c) => `${ICON[c.level]} ${c.name.padEnd(24)} ${c.detail}${c.fix && c.level !== "ok" ? `\n    → ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  lines.push("", fails ? `${fails} problem(s) to fix.` : warns ? `Works, with ${warns} thing(s) worth a look.` : "All good.");
  return lines.join("\n");
}
