import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { permissionsFile } from "./paths.js";
import type { Channel } from "../tools/types.js";

/**
 * Persistent permission rules in ~/.brute/permissions.json:
 *
 *   { "rules": [
 *       { "effect": "allow", "tool": "list_dir" },
 *       { "effect": "allow", "tool": "run_shell", "match": "^git (status|log|diff)" },
 *       { "effect": "deny",  "tool": "delete_path", "match": "Windows|Program Files" },
 *       { "effect": "ask",   "tool": "read_file", "match": "\\.env$" },
 *       { "effect": "deny",  "tool": "run_shell", "channel": "whatsapp" }
 *   ] }
 *
 * - tool:    exact name or a glob ("browser_*", "*").
 * - match:   optional regex (case-insensitive, multiline) tested against the tool's string arguments, one per line.
 * - channel: optional "terminal" | "whatsapp" | "job" to limit where the rule applies.
 * Precedence: deny > ask > allow > the tool's built-in default (dangerous tools ask, the rest run).
 */
export type Effect = "allow" | "deny" | "ask";

export interface Rule {
  effect: Effect;
  tool: string;
  match?: string;
  channel?: Channel;
  note?: string;
}

export interface Verdict {
  action: "allow" | "deny" | "ask" | "default";
  rule?: Rule;
  /** For allow: whether a saved rule or a job's pre-approved list granted it. */
  source?: "rule" | "job";
}

interface Compiled {
  rule: Rule;
  tool: RegExp;
  match?: RegExp;
  broken: boolean;
}

interface Loaded {
  path: string;
  mtime: number;
  size: number;
  rules: Compiled[];
  errors: string[];
}

let cache: Loaded | undefined;

const EFFECTS = new Set(["allow", "deny", "ask"]);
const CHANNELS = new Set(["terminal", "whatsapp", "job"]);

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function load(): Loaded {
  const path = permissionsFile();
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    cache = { path, mtime: 0, size: 0, rules: [], errors: [] };
    return cache;
  }
  if (cache && cache.path === path && cache.mtime === st.mtimeMs && cache.size === st.size) return cache;

  const loaded: Loaded = { path, mtime: st.mtimeMs, size: st.size, rules: [], errors: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const list: unknown[] = Array.isArray(raw?.rules) ? raw.rules : [];
    list.forEach((r: any, i) => {
      if (!r || typeof r.tool !== "string" || !r.tool || !EFFECTS.has(r.effect)) {
        loaded.errors.push(`rule #${i + 1}: needs "effect" (allow|deny|ask) and "tool"`);
        return;
      }
      if (r.channel !== undefined && !CHANNELS.has(r.channel)) {
        loaded.errors.push(`rule #${i + 1}: unknown channel "${r.channel}"`);
        return;
      }
      const rule: Rule = { effect: r.effect, tool: r.tool };
      if (typeof r.match === "string") rule.match = r.match;
      if (r.channel) rule.channel = r.channel;
      if (typeof r.note === "string") rule.note = r.note;

      let match: RegExp | undefined;
      let broken = false;
      if (rule.match !== undefined) {
        try {
          match = new RegExp(rule.match, "im");
        } catch (e) {
          broken = true;
          loaded.errors.push(`rule #${i + 1}: bad regex "${rule.match}" (${(e as Error).message})`);
        }
      }
      loaded.rules.push({ rule, tool: globToRegExp(rule.tool), match, broken });
    });
  } catch (e) {
    // A corrupt file must not silently disable deny rules; surface it loudly.
    loaded.errors.push(`permissions.json is not valid JSON: ${(e as Error).message}`);
  }
  cache = loaded;
  return loaded;
}

/** The text a rule's `match` is tested against: every string argument, one per line. */
export function subjectOf(args: unknown): string {
  if (args == null || typeof args !== "object") return String(args ?? "");
  const parts: string[] = [];
  for (const v of Object.values(args as Record<string, unknown>)) {
    if (typeof v === "string") parts.push(v);
    else if (v != null) parts.push(JSON.stringify(v));
  }
  return parts.join("\n");
}

function applies(c: Compiled, tool: string, channel: Channel, subject: string): boolean {
  if (!c.tool.test(tool)) return false;
  if (c.rule.channel && c.rule.channel !== channel) return false;
  if (c.rule.match === undefined) return true;
  // Fail closed: a deny/ask rule with a broken regex applies to everything for that tool; an allow rule never does.
  if (c.broken) return c.rule.effect !== "allow";
  return c.match!.test(subject);
}

export function decide(tool: string, args: unknown, channel: Channel, preApproved: string[] = []): Verdict {
  const { rules } = load();
  const subject = subjectOf(args);
  const hits = rules.filter((c) => applies(c, tool, channel, subject));

  const deny = hits.find((h) => h.rule.effect === "deny");
  if (deny) return { action: "deny", rule: deny.rule };
  const ask = hits.find((h) => h.rule.effect === "ask");
  if (ask) return { action: "ask", rule: ask.rule };
  const allow = hits.find((h) => h.rule.effect === "allow");
  if (allow) return { action: "allow", rule: allow.rule, source: "rule" };
  if (preApproved.some((p) => globToRegExp(p).test(tool))) return { action: "allow", source: "job" };
  return { action: "default" };
}

export function listRules(): { rules: Rule[]; errors: string[]; path: string } {
  const l = load();
  return { rules: l.rules.map((c) => c.rule), errors: l.errors, path: l.path };
}

function readRaw(): { rules: Rule[]; [k: string]: unknown } {
  const path = permissionsFile();
  if (!existsSync(path)) return { rules: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return { ...raw, rules: Array.isArray(raw?.rules) ? raw.rules : [] };
  } catch {
    throw new Error("permissions.json is not valid JSON; fix or delete it before BRUTE can edit rules.");
  }
}

export function addRule(rule: Rule): boolean {
  const raw = readRaw();
  const same = (r: Rule) =>
    r.effect === rule.effect && r.tool === rule.tool && (r.match ?? "") === (rule.match ?? "") && (r.channel ?? "") === (rule.channel ?? "");
  if (raw.rules.some(same)) return false;
  raw.rules.push(rule);
  writeFileSync(permissionsFile(), JSON.stringify(raw, null, 2), "utf8");
  cache = undefined;
  return true;
}

/** Remove every rule for exactly this tool string. Returns how many were removed. */
export function removeRules(tool: string): number {
  const raw = readRaw();
  const before = raw.rules.length;
  raw.rules = raw.rules.filter((r) => r.tool !== tool);
  if (raw.rules.length !== before) {
    writeFileSync(permissionsFile(), JSON.stringify(raw, null, 2), "utf8");
    cache = undefined;
  }
  return before - raw.rules.length;
}

export function formatRule(r: Rule): string {
  return `${r.effect.toUpperCase()} ${r.tool}${r.match !== undefined ? `  match=/${r.match}/` : ""}${r.channel ? `  [${r.channel}]` : ""}${r.note ? `  # ${r.note}` : ""}`;
}
