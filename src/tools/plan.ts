import { globToRegExp } from "../config/permissions.js";
import type { Tool } from "./types.js";

/** Tools a plan can never pre-approve: they stay behind their own confirmation every time. */
export const NEVER_IN_PLAN = new Set([
  "propose_plan",
  "delete_path",
  "shutdown_computer",
  "sleep_computer",
  "create_plugin",
  "schedule_task",
  "create_trigger",
  "undo_last",
]);

export interface Plan {
  title: string;
  steps: string[];
  tools: string[];
}

export function parsePlan(a: any): Plan | string {
  const title = typeof a?.title === "string" ? a.title.trim().slice(0, 120) : "";
  const steps = Array.isArray(a?.steps) ? a.steps.filter((x: unknown): x is string => typeof x === "string" && !!x.trim()).map((x: string) => x.trim().slice(0, 240)) : [];
  const tools = Array.isArray(a?.tools) ? a.tools.filter((x: unknown): x is string => typeof x === "string" && !!x.trim()).map((x: string) => x.trim()) : [];
  if (!title) return "A plan needs a title.";
  if (steps.length < 2) return "A plan needs at least 2 steps. For a single action, just do it.";
  if (steps.length > 15) return "Too many steps: keep the plan to 15 or fewer.";
  return { title, steps: steps.slice(0, 15), tools: tools.slice(0, 40) };
}

/** Does an approved plan cover this tool call? */
export function planCovers(planTools: string[], name: string): boolean {
  if (NEVER_IN_PLAN.has(name)) return false;
  return planTools.some((p) => globToRegExp(p).test(name));
}

export const planTools: Tool[] = [
  {
    name: "propose_plan",
    description:
      "For a big task (several steps, or several side effects like writing files, sending messages, clicking), call this FIRST. Give a short title, the numbered steps, and the tools you expect to use. The user approves once, then the tools you listed run without asking again for this request. Deleting files, shutting down, scheduling and plugin creation always still ask. Don't use it for a single quick action.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        steps: { type: "array", items: { type: "string" }, description: "2 to 15 short steps" },
        tools: { type: "array", items: { type: "string" }, description: "Tool names you expect to use (exact names, or globs like browser_*)" },
      },
      required: ["title", "steps", "tools"],
    },
    dangerous: true,
    describe: (a) => {
      const plan = parsePlan(a);
      if (typeof plan === "string") return `PLAN (invalid: ${plan})`;
      const allowed = plan.tools.filter((t) => !NEVER_IN_PLAN.has(t));
      const lines = [`PLAN: ${plan.title}`, ...plan.steps.map((s, i) => `${i + 1}. ${s}`)];
      lines.push(allowed.length ? `Approving lets these run without asking again for this request: ${allowed.join(", ")}` : "No tools are pre-approved; each risky step will still ask.");
      if (allowed.some((t) => t === "*")) lines.push("WARNING: '*' covers every tool except the ones that always ask.");
      lines.push("Always still asks: delete_path, shutdown, scheduling, plugin creation.");
      return lines.join("\n");
    },
    async run(a) {
      const plan = parsePlan(a);
      if (typeof plan === "string") throw new Error(plan);
      return "Plan approved. Carry it out now, in order. Tools in the plan will not ask again.";
    },
  },
];
