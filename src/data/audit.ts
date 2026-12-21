import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { auditFile } from "../config/paths.js";
import type { Channel } from "../tools/types.js";

/**
 * Every tool call BRUTE makes is appended to ~/.brute/audit.jsonl: when, from where, what, who allowed it, and a short
 * result preview. Secrets are scrubbed before anything is written, and the log never stops the agent if it fails.
 */
export interface AuditEntry {
  ts: string;
  channel: Channel;
  job?: string;
  tool: string;
  args: unknown;
  /** allowed:auto | allowed:rule | allowed:job | allowed:session | allowed:yolo | approved | approved:session | approved:saved | denied:rule | denied:user | denied:timeout | unknown */
  decision: string;
  ok?: boolean;
  ms?: number;
  output?: string;
}

const MAX_BYTES = 5 * 1024 * 1024;
const SECRET_KEY = /pass(word|wd|phrase)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

/** Fields whose content is never logged, only their length (they can hold passwords, file bodies, code). */
const BLANK_FIELDS: Record<string, string[]> = {
  desktop_type: ["text"],
  browser_type: ["text"],
  write_file: ["content"],
  clipboard_write: ["text"],
  http_request: ["body"],
  create_plugin: ["code"],
};

/** Tools whose output can contain private content: log only its size. */
const QUIET_OUTPUT = new Set([
  "clipboard_read",
  "read_file",
  "read_document",
  "search_history",
  "fetch_url",
  "http_request",
  "recall",
  "whatsapp_read",
  "whatsapp_list_chats",
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_scroll",
  "look_at_screen",
]);

function scrub(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}…(+${v.length - 300})` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object" && depth < 4) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "[redacted]" : scrub(val, depth + 1);
    }
    return out;
  }
  return v;
}

export function redactArgs(tool: string, args: unknown): unknown {
  const out = scrub(args);
  if (out && typeof out === "object" && !Array.isArray(out)) {
    const original = (args ?? {}) as Record<string, unknown>;
    for (const field of BLANK_FIELDS[tool] ?? []) {
      const o = original[field];
      if (typeof o === "string") (out as Record<string, unknown>)[field] = `[${o.length} chars]`;
    }
  }
  return out;
}

export function previewOutput(tool: string, output: string): string {
  if (QUIET_OUTPUT.has(tool)) return `[${output.length} chars]`;
  const flat = output.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

export function writeAudit(entry: AuditEntry): void {
  try {
    const file = auditFile();
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    /* auditing must never break the agent */
  }
}

export function tailAudit(n = 15): AuditEntry[] {
  try {
    const file = auditFile();
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines
      .slice(-n)
      .map((l) => {
        try {
          return JSON.parse(l) as AuditEntry;
        } catch {
          return undefined;
        }
      })
      .filter((e): e is AuditEntry => !!e);
  } catch {
    return [];
  }
}

export function formatAudit(e: AuditEntry): string {
  const when = new Date(e.ts).toLocaleString();
  const args = e.args && typeof e.args === "object" ? Object.entries(e.args as Record<string, unknown>).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ") : "";
  const status = e.ok === false ? " FAILED" : "";
  const who = e.job ? `${e.channel}:${e.job}` : e.channel;
  return `${when}  [${who}] ${e.tool} ${args.slice(0, 140)}  -> ${e.decision}${status}${e.ms !== undefined ? ` (${e.ms}ms)` : ""}`;
}
