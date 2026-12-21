import { describeSchedule, nextRunAfter, parseWhen, slugName, type Job, type JobHub } from "../automation/jobs.js";
import { globToRegExp } from "../config/permissions.js";
import type { ToolHost } from "./host.js";
import { num, str, type Tool } from "./types.js";

function stringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}

/** Every pre-approved tool pattern must match something, so a typo can't silently do nothing. */
function checkAllowTools(host: ToolHost, patterns: string[]) {
  const names = host.all().map((t) => t.name);
  for (const p of patterns) {
    if (!names.some((n) => globToRegExp(p).test(n))) {
      throw new Error(`allow_tools: "${p}" matches no tool. Use /tools to see names (globs like browser_* work).`);
    }
  }
}

function describeJob(j: Job): string {
  const when =
    j.type === "schedule"
      ? `${describeSchedule(j.schedule)}${j.enabled && j.nextRun ? ` (next: ${new Date(j.nextRun).toLocaleString()})` : j.enabled ? "" : " (finished)"}`
      : `when a WhatsApp message${j.from ? ` from "${j.from}"` : ""}${j.contains.length ? ` contains ${j.contains.map((c) => `"${c}"`).join(" or ")}` : ""} (cooldown ${j.cooldownMinutes}m)`;
  const approved = j.allowTools.length ? ` | runs without asking: ${j.allowTools.join(", ")}` : "";
  const last = j.lastRun ? ` | last: ${new Date(j.lastRun).toLocaleString()}${j.lastResult ? ` -> ${j.lastResult.replace(/\s+/g, " ").slice(0, 80)}` : ""}` : "";
  return `- ${j.name}: ${when} | runs: ${j.runs}${approved}${last}\n    task: ${j.prompt.replace(/\s+/g, " ").slice(0, 160)}`;
}

export function jobTools(host: ToolHost, hub: JobHub): Tool[] {
  return [
    {
      name: "schedule_task",
      description:
        "Run a task automatically at a time or on a repeating schedule, even when the user is away. The task is a plain-English instruction you write for yourself; its result is sent to the user's phone. " +
        "`when` formats: 'daily 07:00', 'weekdays 08:30', 'weekends 10am', 'mon,wed,fri 18:00', 'every 30m', 'every 2h', 'in 10m', 'at 2026-12-25 09:00' (local time). " +
        "`allow_tools` lists the tools the job may use WITHOUT asking each time (e.g. ['whatsapp_read','fetch_url','web_search']); anything else dangerous will ask the user on their phone. Keep it minimal.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short unique name, e.g. 'morning-brief'" },
          when: { type: "string" },
          prompt: { type: "string", description: "What to do each run, written as a complete instruction" },
          allow_tools: { type: "array", items: { type: "string" }, description: "Tool names or globs that may run unattended" },
        },
        required: ["name", "when", "prompt"],
      },
      dangerous: true,
      describe: (a) =>
        `SCHEDULE job "${a?.name}" — ${a?.when}\nTask: ${String(a?.prompt ?? "").slice(0, 300)}\nRuns WITHOUT asking: ${stringList(a?.allow_tools).join(", ") || "(nothing; dangerous steps will ask on your phone)"}`,
      async run(a) {
        const name = slugName(str(a, "name"));
        const prompt = str(a, "prompt").trim();
        if (prompt.length > 4000) throw new Error("The task is too long (max 4000 characters).");
        const allowTools = stringList(a?.allow_tools);
        checkAllowTools(host, allowTools);
        const schedule = parseWhen(str(a, "when"));
        const next = nextRunAfter(schedule, new Date());
        if (!next) throw new Error("That schedule never fires in the future.");
        const job = hub.store.add({ type: "schedule", name, prompt, allowTools, schedule, nextRun: next.toISOString() });
        return `Scheduled "${job.name}": ${describeSchedule(schedule)}. Next run: ${next.toLocaleString()}. It only runs while BRUTE (the app or "npm run daemon") is running.`;
      },
    },
    {
      name: "create_trigger",
      description:
        "Run a task automatically when a WhatsApp message arrives from a certain person and/or containing certain words. The message text is passed to the task as untrusted data. " +
        "At least one of `from` or `contains` is required. The result is sent to the user's phone.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          from: { type: "string", description: "Contact or group name, or part of a phone number" },
          contains: { type: "array", items: { type: "string" }, description: "Fire if the message contains ANY of these words" },
          prompt: { type: "string", description: "What to do when it fires, e.g. 'Summarise the message and tell me if it is urgent'" },
          allow_tools: { type: "array", items: { type: "string" } },
          cooldown_minutes: { type: "number", description: "Minimum minutes between firings (default 10)" },
        },
        required: ["name", "prompt"],
      },
      dangerous: true,
      describe: (a) =>
        `TRIGGER "${a?.name}" — when a WhatsApp message${a?.from ? ` is from "${a.from}"` : ""}${stringList(a?.contains).length ? ` contains ${stringList(a?.contains).join(" / ")}` : ""}\nTask: ${String(a?.prompt ?? "").slice(0, 300)}\nRuns WITHOUT asking: ${stringList(a?.allow_tools).join(", ") || "(nothing; dangerous steps will ask on your phone)"}`,
      async run(a) {
        const name = slugName(str(a, "name"));
        const prompt = str(a, "prompt").trim();
        const from = typeof a?.from === "string" && a.from.trim() ? a.from.trim() : undefined;
        const contains = stringList(a?.contains);
        if (!from && contains.length === 0) throw new Error("Give `from` and/or `contains`, otherwise the trigger would fire on every message.");
        const allowTools = stringList(a?.allow_tools);
        checkAllowTools(host, allowTools);
        const cooldownMinutes = Math.max(1, Math.floor(num(a, "cooldown_minutes", 10)));
        const job = hub.store.add({ type: "trigger", name, prompt, allowTools, from, contains, cooldownMinutes });
        return `Trigger "${job.name}" created (cooldown ${cooldownMinutes}m). It only listens while BRUTE (the app or "npm run daemon") is running and WhatsApp is connected.`;
      },
    },
    {
      name: "list_jobs",
      description: "List all scheduled tasks and triggers with their next run and last result.",
      parameters: { type: "object", properties: {} },
      async run() {
        const jobs = hub.store.list();
        return jobs.length ? jobs.map(describeJob).join("\n") : "No scheduled tasks or triggers yet.";
      },
    },
    {
      name: "remove_job",
      description: "Delete a scheduled task or trigger by name.",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      async run(a) {
        const name = slugName(str(a, "name"));
        return hub.store.remove(name) ? `Removed "${name}".` : `No job named "${name}".`;
      },
    },
    {
      name: "run_job_now",
      description: "Run a saved job immediately (to test it).",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      async run(a) {
        return hub.runNow(str(a, "name"));
      },
    },
  ];
}
