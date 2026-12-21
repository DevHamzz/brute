import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { undoDir } from "../config/paths.js";

/**
 * Undo for file changes made through BRUTE's own file tools. Before write_file / delete_path / move_path runs, the
 * files it is about to change are copied into ~/.brute/undo. Shell commands can't be undone this way.
 */
interface Item {
  path: string;
  /** Did the path exist before the tool ran? If not, undo deletes whatever the tool created. */
  existed: boolean;
  /** Backup location (absent when the path didn't exist, or was too big to copy). */
  backup?: string;
}

export interface UndoEntry {
  id: string;
  ts: string;
  tool: string;
  items: Item[];
  undone?: boolean;
  /** Paths we could not back up (too large, unreadable). */
  skipped: string[];
}

const MAX_ENTRIES = 200;
const MAX_AGE_MS = 14 * 86_400_000;
export const MAX_BACKUP_BYTES = Number(process.env.BRUTE_UNDO_MAX_MB || 200) * 1024 * 1024;

const journalPath = () => join(undoDir(), "journal.json");

function load(): UndoEntry[] {
  try {
    const raw = JSON.parse(readFileSync(journalPath(), "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function save(entries: UndoEntry[]) {
  writeFileSync(journalPath(), JSON.stringify(entries), "utf8");
}

/** Size of a file or folder, stopping early once it exceeds the cap. */
function sizeUpTo(p: string, cap: number): number {
  const st = lstatSync(p);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const d = stack.pop()!;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) stack.push(f);
      else total += lstatSync(f).size;
      if (total > cap) return total;
    }
  }
  return total;
}

function prune(entries: UndoEntry[]): UndoEntry[] {
  const now = Date.now();
  const keep: UndoEntry[] = [];
  for (const e of entries.slice().reverse()) {
    const fresh = now - Date.parse(e.ts) < MAX_AGE_MS && keep.length < MAX_ENTRIES;
    if (fresh) keep.unshift(e);
    else rmSync(join(undoDir(), e.id), { recursive: true, force: true });
  }
  return keep;
}

/** Back up `paths` ahead of a change. Never throws; problems are reported in `skipped`. */
export function snapshotBefore(tool: string, paths: string[]): UndoEntry | undefined {
  const entries = prune(load());
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const entry: UndoEntry = { id, ts: new Date().toISOString(), tool, items: [], skipped: [] };
  const seen = new Set<string>();
  paths.forEach((raw, i) => {
    const p = resolve(raw);
    if (seen.has(p)) return;
    seen.add(p);
    try {
      if (!existsSync(p)) {
        entry.items.push({ path: p, existed: false });
        return;
      }
      if (sizeUpTo(p, MAX_BACKUP_BYTES) > MAX_BACKUP_BYTES) {
        entry.skipped.push(`${p} (bigger than ${Math.round(MAX_BACKUP_BYTES / 1048576)} MB)`);
        return;
      }
      const dest = join(undoDir(), id, String(i));
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(p, dest, { recursive: true });
      entry.items.push({ path: p, existed: true, backup: dest });
    } catch (e) {
      entry.skipped.push(`${p} (${(e as Error).message})`);
    }
  });
  if (!entry.items.length && !entry.skipped.length) return undefined;
  entries.push(entry);
  save(entries);
  return entry;
}

export function listUndo(n = 10): UndoEntry[] {
  return load()
    .filter((e) => !e.undone)
    .slice(-n)
    .reverse();
}

/** Put back everything the most recent un-undone change touched. */
export function undoLast(): { entry?: UndoEntry; restored: string[]; removed: string[]; problems: string[] } {
  const entries = load();
  const idx = entries.map((e) => !e.undone).lastIndexOf(true);
  if (idx < 0) return { restored: [], removed: [], problems: [] };
  const entry = entries[idx];
  const restored: string[] = [];
  const removed: string[] = [];
  const problems: string[] = [];
  for (const item of entry.items.slice().reverse()) {
    try {
      if (item.existed && item.backup && existsSync(item.backup)) {
        rmSync(item.path, { recursive: true, force: true });
        mkdirSync(dirname(item.path), { recursive: true });
        cpSync(item.backup, item.path, { recursive: true });
        restored.push(item.path);
      } else if (!item.existed) {
        if (existsSync(item.path)) {
          rmSync(item.path, { recursive: true, force: true });
          removed.push(item.path);
        }
      } else problems.push(`${item.path}: backup is missing`);
    } catch (e) {
      problems.push(`${item.path}: ${(e as Error).message}`);
    }
  }
  if (!problems.length) {
    entry.undone = true;
    save(entries);
  }
  return { entry, restored, removed, problems };
}

export function describeEntry(e: UndoEntry): string {
  const names = e.items.map((i) => i.path).concat(e.skipped.map((s) => s.split(" (")[0]));
  return `${e.ts.slice(0, 16).replace("T", " ")}  ${e.tool}  ${names.join(", ")}`;
}

// Exposed for tests.
export const _internal = { sizeUpTo, renameSync, statSync };
