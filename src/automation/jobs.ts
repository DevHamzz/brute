import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { jobsFile } from "../config/paths.js";

// ---------- Types ----------

export type Schedule =
  | { kind: "once"; at: string }
  | { kind: "every"; minutes: number }
  | { kind: "daily"; time: string; days?: number[] };

interface JobCommon {
  id: string;
  name: string;
  prompt: string;
  /** Tools this job may use WITHOUT asking (the user approved this list when the job was created). */
  allowTools: string[];
  enabled: boolean;
  createdAt: string;
  lastRun?: string;
  lastResult?: string;
  runs: number;
}

export interface ScheduleJob extends JobCommon {
  type: "schedule";
  schedule: Schedule;
  nextRun?: string;
}

export interface TriggerJob extends JobCommon {
  type: "trigger";
  /** Contact, group name or phone number fragment the message must come from. */
  from?: string;
  /** Any of these words in the message fires the trigger. */
  contains: string[];
  cooldownMinutes: number;
}

export type Job = ScheduleJob | TriggerJob;

/** Fields that may change after creation (never the job's type). */
export type JobPatch = Partial<Omit<ScheduleJob, "type">> & Partial<Omit<TriggerJob, "type">>;

/** A WhatsApp message as the trigger matcher sees it. */
export interface Incoming {
  jid: string;
  chatName: string;
  sender: string;
  text: string;
  fromMe: boolean;
  isGroup: boolean;
}

// ---------- Store ----------

export function slugName(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!s) throw new Error("A job needs a name made of letters or digits.");
  return s;
}

export class JobStore {
  list(): Job[] {
    try {
      const file = jobsFile();
      if (!existsSync(file)) return [];
      const raw = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(raw?.jobs) ? (raw.jobs as Job[]) : [];
    } catch {
      return [];
    }
  }

  private save(jobs: Job[]) {
    const file = jobsFile();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ jobs }, null, 2), "utf8");
    renameSync(tmp, file);
  }

  get(name: string): Job | undefined {
    const n = slugName(name);
    return this.list().find((j) => j.name === n);
  }

  add(job: Omit<ScheduleJob, "id" | "createdAt" | "runs" | "enabled"> | Omit<TriggerJob, "id" | "createdAt" | "runs" | "enabled">): Job {
    const jobs = this.list();
    if (jobs.some((j) => j.name === job.name)) {
      throw new Error(`A job named "${job.name}" already exists. Remove it first or choose another name.`);
    }
    if (jobs.length >= 50) throw new Error("Too many jobs (50). Remove some first.");
    const full = { ...job, id: randomUUID().slice(0, 8), createdAt: new Date().toISOString(), runs: 0, enabled: true } as Job;
    this.save([...jobs, full]);
    return full;
  }

  remove(name: string): boolean {
    const n = slugName(name);
    const jobs = this.list();
    const next = jobs.filter((j) => j.name !== n);
    if (next.length === jobs.length) return false;
    this.save(next);
    return true;
  }

  update(name: string, patch: JobPatch): void {
    const jobs = this.list();
    const i = jobs.findIndex((j) => j.name === name);
    if (i < 0) return;
    jobs[i] = { ...jobs[i], ...patch } as Job;
    this.save(jobs);
  }
}

/** What the job tools need from the engine. */
export interface JobHub {
  store: JobStore;
  runNow: (name: string) => string;
}

// ---------- Schedule parsing ----------

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const UNIT_MIN: Record<string, number> = { m: 1, min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hrs: 60, hour: 60, hours: 60 };
export const WHEN_HELP =
  'Use one of: "daily 07:00", "weekdays 08:30", "weekends 10am", "mon,wed,fri 18:00", "every 30m", "every 2h", "in 10m", "at 2026-12-25 09:00" (local time).';

const pad = (n: number) => String(n).padStart(2, "0");

function parseDays(part: string): number[] | undefined {
  const tokens = part
    .replace(/^every\s*/, "")
    .replace(/\band\b/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const days = new Set<number>();
  for (const tok of tokens) {
    if (["daily", "day", "everyday", "each", "on"].includes(tok)) continue;
    if (tok === "weekdays" || tok === "weekday") [1, 2, 3, 4, 5].forEach((d) => days.add(d));
    else if (tok === "weekends" || tok === "weekend") [0, 6].forEach((d) => days.add(d));
    else {
      const idx = DAY_NAMES.indexOf(tok.slice(0, 3));
      if (tok.length < 3 || idx < 0) throw new Error(`I don't understand "${tok}". ${WHEN_HELP}`);
      days.add(idx);
    }
  }
  if (days.size === 0 || days.size === 7) return undefined;
  return [...days].sort((a, b) => a - b);
}

export function parseWhen(input: string, now: Date = new Date()): Schedule {
  const raw = input.trim().toLowerCase().replace(/,+/g, " ").replace(/\s+/g, " ");
  if (!raw) throw new Error(WHEN_HELP);

  let m = /^in (\d+)\s*([a-z]+)$/.exec(raw);
  if (m && UNIT_MIN[m[2]]) {
    const minutes = Number(m[1]) * UNIT_MIN[m[2]];
    if (minutes < 1) throw new Error("That delay is too short.");
    return { kind: "once", at: new Date(now.getTime() + minutes * 60_000).toISOString() };
  }

  m = /^every (\d+)\s*([a-z]+)$/.exec(raw);
  if (m && UNIT_MIN[m[2]]) {
    const minutes = Number(m[1]) * UNIT_MIN[m[2]];
    if (minutes < 1) throw new Error("That interval is too short.");
    return { kind: "every", minutes };
  }

  m = /^(?:at )?(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2}):(\d{2})$/.exec(raw);
  if (m) {
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    const at = new Date(y, mo - 1, d, h, mi, 0, 0);
    const valid = at.getFullYear() === y && at.getMonth() === mo - 1 && at.getDate() === d && at.getHours() === h && at.getMinutes() === mi;
    if (!valid) throw new Error(`"${input}" is not a real date and time.`);
    if (at.getTime() <= now.getTime()) throw new Error(`"${input}" is in the past.`);
    return { kind: "once", at: at.toISOString() };
  }

  const t = /^(.*?)\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(raw);
  if (t) {
    let hour = Number(t[2]);
    const minute = t[3] !== undefined ? Number(t[3]) : 0;
    const ap = t[4];
    if (t[3] === undefined && !ap) throw new Error(`The time "${t[2]}" is ambiguous. Write 07:00 or 7am. ${WHEN_HELP}`);
    if (ap) {
      if (hour < 1 || hour > 12) throw new Error(`"${hour}${ap}" is not a valid time.`);
      hour = (hour % 12) + (ap === "pm" ? 12 : 0);
    }
    if (hour > 23 || minute > 59) throw new Error(`"${t[2]}:${t[3] ?? "00"}" is not a valid time.`);
    return { kind: "daily", time: `${pad(hour)}:${pad(minute)}`, days: parseDays(t[1]) };
  }

  throw new Error(`I couldn't understand "${input}". ${WHEN_HELP}`);
}

/** The next time this schedule fires strictly after `from`, or null if it never will again. */
export function nextRunAfter(s: Schedule, from: Date): Date | null {
  switch (s.kind) {
    case "once": {
      const at = new Date(s.at);
      return at.getTime() > from.getTime() ? at : null;
    }
    case "every":
      return new Date(from.getTime() + s.minutes * 60_000);
    case "daily": {
      const [h, mi] = s.time.split(":").map(Number);
      for (let i = 0; i <= 7; i++) {
        const d = new Date(from);
        d.setDate(from.getDate() + i);
        d.setHours(h, mi, 0, 0);
        if (d.getTime() > from.getTime() && (!s.days || s.days.includes(d.getDay()))) return d;
      }
      return null;
    }
  }
}

export function describeSchedule(s: Schedule): string {
  switch (s.kind) {
    case "once":
      return `once at ${new Date(s.at).toLocaleString()}`;
    case "every":
      return s.minutes % 60 === 0 ? `every ${s.minutes / 60}h` : `every ${s.minutes}m`;
    case "daily": {
      const d = s.days?.join(",");
      const label = !d ? "daily" : d === "1,2,3,4,5" ? "weekdays" : d === "0,6" ? "weekends" : s.days!.map((x) => DAY_NAMES[x]).join(",");
      return `${label} at ${s.time}`;
    }
  }
}

// ---------- Triggers ----------

export function matchesTrigger(job: TriggerJob, m: Incoming): boolean {
  if (m.fromMe) return false;
  if (!job.from && job.contains.length === 0) return false; // would fire on everything
  if (job.from) {
    const f = job.from.toLowerCase();
    const digits = f.replace(/\D/g, "");
    const names = [m.chatName, m.sender].map((s) => s.toLowerCase());
    const phone = m.jid.split("@")[0];
    const byName = names.some((n) => n.includes(f));
    const byNumber = digits.length >= 6 && phone.includes(digits);
    if (!byName && !byNumber) return false;
  }
  if (job.contains.length > 0) {
    const text = m.text.toLowerCase();
    if (!job.contains.some((k) => text.includes(k.toLowerCase()))) return false;
  }
  return true;
}

// ---------- Scheduler ----------

export interface SchedulerDeps {
  store: JobStore;
  run: (job: Job, incoming?: Incoming) => Promise<void>;
  log: (msg: string) => void;
  now?: () => Date;
  /** A run missed by longer than this (laptop asleep, daemon off) is skipped, not run late. */
  graceMs?: number;
}

export class Scheduler {
  private timer?: NodeJS.Timeout;
  private busy = new Set<string>();

  constructor(private d: SchedulerDeps) {}

  start(intervalMs = 15_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }

  async tick(): Promise<void> {
    const now = this.now();
    const grace = this.d.graceMs ?? 10 * 60_000;
    for (const job of this.d.store.list()) {
      if (job.type !== "schedule" || !job.enabled || !job.nextRun) continue;
      const due = new Date(job.nextRun);
      if (due.getTime() > now.getTime()) continue;
      if (this.busy.has(job.name)) continue;

      // Move the schedule forward first so a slow run can never fire twice.
      const next = nextRunAfter(job.schedule, now);
      this.d.store.update(job.name, { nextRun: next?.toISOString(), enabled: next !== null });

      if (now.getTime() - due.getTime() > grace) {
        this.d.log(`Skipped "${job.name}": it was due ${due.toLocaleString()} but BRUTE wasn't running.`);
        continue;
      }
      this.fire(job);
    }
  }

  /** Called for every fresh WhatsApp message. */
  onMessage(m: Incoming): void {
    const now = this.now().getTime();
    for (const job of this.d.store.list()) {
      if (job.type !== "trigger" || !job.enabled || this.busy.has(job.name)) continue;
      if (!matchesTrigger(job, m)) continue;
      if (job.lastRun && now - new Date(job.lastRun).getTime() < job.cooldownMinutes * 60_000) continue;
      this.fire(job, m);
    }
  }

  /** Run a job immediately (also used by "run_job_now"). */
  fire(job: Job, incoming?: Incoming): void {
    if (this.busy.has(job.name)) return;
    this.busy.add(job.name);
    this.d.store.update(job.name, { lastRun: this.now().toISOString() });
    void this.d
      .run(job, incoming)
      .catch((e) => this.d.log(`Job "${job.name}" failed: ${(e as Error).message}`))
      .finally(() => this.busy.delete(job.name));
  }
}
