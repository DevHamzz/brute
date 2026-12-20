import { readFileSync, writeFileSync } from "node:fs";
import { settingsFile } from "./paths.js";

export interface Settings {
  remote: {
    /** Accept commands sent over WhatsApp. Off until you turn it on with /remote on. */
    enabled: boolean;
    /** Extra phone numbers (digits only, with country code) allowed to command BRUTE. Your own chat is always allowed when enabled. */
    allow: string[];
  };
  /** Telegram: the one person (numeric user id) who has paired with the bot. Token lives in .env, never here. */
  telegram: { ownerId?: number; ownerName?: string };
  /** UI theme name. */
  theme: string;
  /** Read replies aloud on this computer. */
  speak: boolean;
  /** Answer voice notes with a voice note (needs a speech engine on this computer; ffmpeg makes it a real voice note). */
  voiceReplies: boolean;
  /** BRUTE.md files you chose to trust: path -> sha256 of the contents you saw. */
  trustedProjects: Record<string, string>;
}

export const digitsOnly = (s: string) => s.replace(/\D/g, "");

export function getSettings(): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(), "utf8"));
    const allow = Array.isArray(raw?.remote?.allow)
      ? raw.remote.allow.filter((x: unknown): x is string => typeof x === "string").map(digitsOnly).filter(Boolean)
      : [];
    const ownerId = Number(raw?.telegram?.ownerId);
    return {
      remote: { enabled: raw?.remote?.enabled === true, allow },
      telegram: {
        ownerId: Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : undefined,
        ownerName: typeof raw?.telegram?.ownerName === "string" ? raw.telegram.ownerName.slice(0, 80) : undefined,
      },
      theme: typeof raw?.theme === "string" ? raw.theme : "brute",
      speak: raw?.speak === true,
      voiceReplies: raw?.voiceReplies === true,
      trustedProjects:
        raw?.trustedProjects && typeof raw.trustedProjects === "object"
          ? Object.fromEntries(Object.entries(raw.trustedProjects).filter(([, v]) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v as string))) as Record<string, string>
          : {},
    };
  } catch {
    return { remote: { enabled: false, allow: [] }, telegram: {}, theme: "brute", speak: false, voiceReplies: false, trustedProjects: {} };
  }
}

export function updateSettings(change: (s: Settings) => void): Settings {
  const s = getSettings();
  change(s);
  writeFileSync(settingsFile(), JSON.stringify(s, null, 2), "utf8");
  return s;
}
