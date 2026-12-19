import { readFileSync, writeFileSync } from "node:fs";
import { settingsFile } from "./paths.js";

export interface Settings {
  remote: {
    /** Accept commands sent over WhatsApp. Off until you turn it on with /remote on. */
    enabled: boolean;
    /** Extra phone numbers (digits only, with country code) allowed to command BRUTE. Your own chat is always allowed when enabled. */
    allow: string[];
  };
}

export const digitsOnly = (s: string) => s.replace(/\D/g, "");

export function getSettings(): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(), "utf8"));
    const allow = Array.isArray(raw?.remote?.allow)
      ? raw.remote.allow.filter((x: unknown): x is string => typeof x === "string").map(digitsOnly).filter(Boolean)
      : [];
    return { remote: { enabled: raw?.remote?.enabled === true, allow } };
  } catch {
    return { remote: { enabled: false, allow: [] } };
  }
}

export function updateSettings(change: (s: Settings) => void): Settings {
  const s = getSettings();
  change(s);
  writeFileSync(settingsFile(), JSON.stringify(s, null, 2), "utf8");
  return s;
}
