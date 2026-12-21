import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";
import { dataDir } from "../config/paths.js";

export const errorLogFile = () => join(dataDir(), "errors.log");

/** True when the stack comes from the WhatsApp library (it throws inside its own background handlers). */
export const isLibraryNoise = (e: unknown): boolean => /@whiskeysockets[\\/]baileys|baileys[\\/]lib/i.test(String((e as any)?.stack ?? e));

export function logError(kind: string, e: unknown, file = errorLogFile()): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const msg = (e as any)?.stack ?? String(e);
    appendFileSync(file, `${new Date().toISOString()} ${kind}: ${String(msg).slice(0, 2000)}\n`);
  } catch {
    /* logging must never throw */
  }
}

/**
 * Background WhatsApp errors (for example a failed "retry receipt" reply) surface as unhandled rejections, and Node 22
 * kills the process for those. Log them to ~/.brute/errors.log (never to the screen, which would corrupt the TUI) and
 * carry on. Errors from BRUTE's own code are still fatal so real bugs are not hidden.
 */
export function installCrashGuard(): void {
  process.on("unhandledRejection", (e) => {
    logError("unhandledRejection", e);
    if (!isLibraryNoise(e)) {
      console.error(`BRUTE crashed: ${(e as any)?.message ?? e}\nDetails: ${errorLogFile()}`);
      process.exit(1);
    }
  });
  process.on("uncaughtException", (e) => {
    logError("uncaughtException", e);
    if (!isLibraryNoise(e)) {
      console.error(`BRUTE crashed: ${e.message}\nDetails: ${errorLogFile()}`);
      process.exit(1);
    }
  });
}
