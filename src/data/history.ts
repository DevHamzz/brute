import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { historyFile } from "../config/paths.js";
import { readMemory } from "./memory.js";

export interface HistoryEntry {
  ts: string;
  channel: string;
  role: "user" | "assistant" | "tool";
  text: string;
}

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_TEXT = 1500;

export const historyEnabled = () => process.env.BRUTE_HISTORY !== "0";

/** Append one line to ~/.brute/history.jsonl. Only what was said and which tools ran, never tool OUTPUT. */
export function logHistory(e: Omit<HistoryEntry, "ts"> & { ts?: string }): void {
  if (!historyEnabled()) return;
  const text = e.text.replace(/\s+/g, " ").trim();
  if (!text) return;
  try {
    const file = historyFile();
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, JSON.stringify({ ts: e.ts ?? new Date().toISOString(), channel: e.channel, role: e.role, text: text.slice(0, MAX_TEXT) }) + "\n", "utf8");
  } catch {
    /* history must never break the agent */
  }
}

export function clearHistory(): void {
  for (const f of [historyFile(), `${historyFile()}.1`]) {
    try {
      unlinkSync(f);
    } catch {
      /* not there */
    }
  }
}

function readAll(): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (const f of [`${historyFile()}.1`, historyFile()]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as HistoryEntry;
        if (e && typeof e.text === "string" && typeof e.ts === "string") out.push(e);
      } catch {
        /* skip a damaged line */
      }
    }
  }
  return out;
}

const STOP = new Set("the a an and or of to in on at is it i me my you we for with that this was be are as from by do did what when where which who how about last week ago".split(" "));

export const tokenize = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && !STOP.has(t));

/** Loose word match: exact, or one is a prefix of the other (flight/flights, book/booking). */
const matches = (q: string, d: string) => q === d || (q.length >= 4 && d.length >= 4 && (d.startsWith(q) || q.startsWith(d)));

export interface Hit {
  score: number;
  ts: string;
  channel: string;
  role: string;
  text: string;
}

/** Relevance search (TF-IDF flavoured) over past conversations and the saved notes. No external services. */
export function searchHistory(query: string, opts: { days?: number; limit?: number; now?: Date } = {}): Hit[] {
  const q = tokenize(query);
  if (!q.length) return [];
  const now = (opts.now ?? new Date()).getTime();
  let docs: HistoryEntry[] = readAll();
  for (const line of readMemory().split("\n")) {
    const t = line.replace(/^-\s*/, "").trim();
    if (t) docs.push({ ts: new Date(now).toISOString(), channel: "memory", role: "assistant", text: t });
  }
  if (opts.days) docs = docs.filter((d) => now - Date.parse(d.ts) <= opts.days! * 86_400_000 || d.channel === "memory");
  if (!docs.length) return [];

  const toks = docs.map((d) => tokenize(d.text));
  const idf = q.map((term) => {
    const df = toks.filter((t) => t.some((x) => matches(term, x))).length;
    return Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
  });

  const hits: Hit[] = [];
  docs.forEach((d, i) => {
    let score = 0;
    let matched = 0;
    q.forEach((term, k) => {
      const tf = toks[i].filter((x) => matches(term, x)).length;
      if (tf) {
        matched++;
        score += idf[k] * (1 + Math.log(tf));
      }
    });
    if (!matched) return;
    score *= 0.5 + matched / q.length; // reward entries that contain most of the query words
    if (d.text.toLowerCase().includes(query.toLowerCase().trim())) score *= 1.5;
    if (d.role === "tool") score *= 0.6;
    const ageDays = Math.max(0, (now - Date.parse(d.ts)) / 86_400_000);
    score *= 1 + 0.3 * Math.exp(-ageDays / 14);
    hits.push({ score, ts: d.ts, channel: d.channel, role: d.role, text: d.text });
  });
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.min(25, Math.max(1, opts.limit ?? 8)));
}

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return "Nothing found in past conversations or notes.";
  return hits
    .map((h) => {
      const who = h.channel === "memory" ? "note" : h.role === "user" ? "you" : h.role === "tool" ? "action" : "BRUTE";
      const text = h.text.length > 280 ? `${h.text.slice(0, 280)}…` : h.text;
      return `[${h.channel === "memory" ? "saved note" : h.ts.slice(0, 16).replace("T", " ")}] ${who}: ${text}`;
    })
    .join("\n");
}
