import { describeEntry, listUndo, undoLast } from "../data/undo.js";
import type { Tool } from "./types.js";

export const undoTools: Tool[] = [
  {
    name: "undo_last",
    description: "Undo the most recent file change BRUTE made (write, delete or move): restores the earlier copy. Shell commands can't be undone.",
    parameters: { type: "object", properties: {} },
    dangerous: true,
    describe: () => {
      const last = listUndo(1)[0];
      return last ? `UNDO: ${describeEntry(last)}` : "UNDO the last file change (nothing to undo right now)";
    },
    async run() {
      const r = undoLast();
      if (!r.entry) return "Nothing to undo.";
      const out = [`Undid ${r.entry.tool} from ${r.entry.ts.slice(0, 16).replace("T", " ")}.`];
      if (r.restored.length) out.push(`Restored: ${r.restored.join(", ")}`);
      if (r.removed.length) out.push(`Removed (it didn't exist before): ${r.removed.join(", ")}`);
      if (r.problems.length) out.push(`Problems: ${r.problems.join("; ")}`);
      return out.join("\n");
    },
  },
  {
    name: "list_undo",
    description: "List recent file changes that can be undone (newest first).",
    parameters: { type: "object", properties: {} },
    async run() {
      const items = listUndo(15);
      return items.length ? items.map(describeEntry).join("\n") : "Nothing to undo.";
    },
  },
];
