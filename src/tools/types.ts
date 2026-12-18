export interface Tool {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** Dangerous tools ask the user for y/n confirmation before they run. */
  dangerous?: boolean;
  /** Human-readable one-liner shown in the confirmation panel. */
  describe?: (args: any) => string;
  run: (args: any) => Promise<string>;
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
