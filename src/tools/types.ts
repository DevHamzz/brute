/** Where a request came from. Permission rules and prompts can differ per channel. */
export type Channel = "terminal" | "whatsapp" | "job";

export interface ImagePart {
  mime: string;
  base64: string;
}

/** A tool may return plain text, or text plus images the model should look at. */
export interface ToolOutput {
  text: string;
  images?: ImagePart[];
}

export interface ToolContext {
  channel: Channel;
  signal?: AbortSignal;
  /** Deliver a file to whoever is driving this run (the owner's phone for WhatsApp and job runs). */
  sendFile?: (path: string, caption?: string) => Promise<string>;
}

export const TERMINAL_CTX: ToolContext = { channel: "terminal" };

export interface Tool {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** Dangerous tools ask for confirmation before they run (unless a permission rule says otherwise). */
  dangerous?: boolean;
  /** Files this call will change; they are backed up first so /undo can restore them. */
  touches?: (args: any) => string[];
  /** Human-readable one-liner shown in the confirmation prompt. */
  describe?: (args: any) => string;
  run: (args: any, ctx: ToolContext) => Promise<string | ToolOutput>;
}

export function str(args: any, key: string, fallback?: string): string {
  const v = args?.[key];
  if (typeof v === "string" && v.length) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required argument: ${key}`);
}

export function num(args: any, key: string, fallback: number): number {
  const v = Number(args?.[key]);
  return Number.isFinite(v) ? v : fallback;
}
