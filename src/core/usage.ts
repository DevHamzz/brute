import { readFileSync, writeFileSync } from "node:fs";
import type { Config } from "../config/config.js";
import { usageFile } from "../config/paths.js";

interface DayUsage {
  prompt: number;
  completion: number;
  requests: number;
  /** True if any request had no usage numbers from the provider and was estimated. */
  estimated?: boolean;
  models: Record<string, number>;
}

type Store = Record<string, DayUsage>;

const KEEP_DAYS = 60;
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function load(): Store {
  try {
    const raw = JSON.parse(readFileSync(usageFile(), "utf8"));
    return raw && typeof raw === "object" ? (raw as Store) : {};
  } catch {
    return {};
  }
}

/** Add one API call to today's totals. Never throws: accounting must not break the agent. */
export function recordUsage(model: string, prompt: number, completion: number, estimated = false, when = new Date()): void {
  try {
    const store = load();
    const k = day(when);
    const d = (store[k] ??= { prompt: 0, completion: 0, requests: 0, models: {} });
    d.prompt += Math.max(0, Math.round(prompt));
    d.completion += Math.max(0, Math.round(completion));
    d.requests += 1;
    if (estimated) d.estimated = true;
    d.models[model] = (d.models[model] ?? 0) + prompt + completion;
    for (const old of Object.keys(store).sort().slice(0, Math.max(0, Object.keys(store).length - KEEP_DAYS))) delete store[old];
    writeFileSync(usageFile(), JSON.stringify(store), "utf8");
  } catch {
    /* ignore */
  }
}

export interface UsageSummary {
  prompt: number;
  completion: number;
  total: number;
  requests: number;
  estimated: boolean;
  models: Record<string, number>;
}

export function usageFor(when = new Date()): UsageSummary {
  const d = load()[day(when)];
  if (!d) return { prompt: 0, completion: 0, total: 0, requests: 0, estimated: false, models: {} };
  return { prompt: d.prompt, completion: d.completion, total: d.prompt + d.completion, requests: d.requests, estimated: !!d.estimated, models: d.models };
}

/** Last N days, oldest first, for the /usage table. */
export function usageHistory(days = 7, now = new Date()): { date: string; total: number; requests: number }[] {
  const store = load();
  const out: { date: string; total: number; requests: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(now);
    dt.setDate(dt.getDate() - i);
    const d = store[day(dt)];
    out.push({ date: day(dt), total: d ? d.prompt + d.completion : 0, requests: d?.requests ?? 0 });
  }
  return out;
}

export const compactNumber = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

export type BudgetLevel = "none" | "ok" | "warn" | "over";

export interface BudgetStatus {
  used: number;
  budget: number;
  pct: number;
  level: BudgetLevel;
}

export function budgetStatus(cfg: Pick<Config, "dailyTokenBudget">, when = new Date()): BudgetStatus {
  const used = usageFor(when).total;
  const budget = cfg.dailyTokenBudget;
  if (!budget) return { used, budget: 0, pct: 0, level: "none" };
  const pct = Math.round((used / budget) * 100);
  return { used, budget, pct, level: pct >= 100 ? "over" : pct >= 80 ? "warn" : "ok" };
}

/** A multi-line plain-text report used by /usage in the terminal and on the phone. */
export function usageReport(cfg: Pick<Config, "dailyTokenBudget">, now = new Date()): string {
  const u = usageFor(now);
  const b = budgetStatus(cfg, now);
  const lines = [
    `Today: ${compactNumber(u.total)} tokens in ${u.requests} request${u.requests === 1 ? "" : "s"}${u.estimated ? " (partly estimated)" : ""}`,
    `  prompt ${compactNumber(u.prompt)}, reply ${compactNumber(u.completion)}`,
  ];
  if (b.level !== "none") lines.push(`Budget: ${b.pct}% of ${compactNumber(b.budget)}/day${b.level === "over" ? " (OVER, the provider may cut you off)" : b.level === "warn" ? " (getting close)" : ""}`);
  else lines.push("No daily budget set. Add DAILY_TOKEN_BUDGET=<tokens> to .env to get a warning before you hit your free limit.");
  const models = Object.entries(u.models).sort((a, c) => c[1] - a[1]);
  if (models.length) lines.push("By model: " + models.map(([m, n]) => `${m} ${compactNumber(n)}`).join(", "));
  const hist = usageHistory(7, now);
  const max = Math.max(1, ...hist.map((h) => h.total));
  lines.push("", "Last 7 days:");
  for (const h of hist) lines.push(`  ${h.date.slice(5)} ${"█".repeat(Math.round((h.total / max) * 20)).padEnd(20, "·")} ${compactNumber(h.total)}`);
  return lines.join("\n");
}
