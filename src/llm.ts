import OpenAI from "openai";
import type { Config } from "./config.js";
import { recordUsage } from "./usage.js";

export interface ChatParams {
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  tools?: OpenAI.Chat.ChatCompletionTool[];
}

export interface ChatCall {
  message: OpenAI.Chat.ChatCompletionMessage | undefined;
  /** The model that actually answered (may be the fallback). */
  model: string;
}

export interface ChatContext {
  signal?: AbortSignal;
  /** Called with human-readable progress ("Gemini is overloaded, retrying in 3s…"). */
  notice?: (text: string) => void;
  /** Override the model for this call (the router uses this). Fallback still applies. */
  model?: string;
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

export function statusOf(e: unknown): number | undefined {
  const s = (e as any)?.status;
  return typeof s === "number" ? s : undefined;
}

const messageOf = (e: unknown): string => String((e as any)?.error?.message ?? (e as any)?.message ?? e);

/** Daily/monthly quota exhaustion will not clear in seconds, so retrying the same model is pointless. */
export function isQuotaExhausted(e: unknown): boolean {
  return statusOf(e) === 429 && /per\s?day|daily|quota|billing|exceeded your current/i.test(messageOf(e)) && !/per\s?minute|rpm|tpm/i.test(messageOf(e));
}

export function isRetryable(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  const s = statusOf(e);
  if (s === undefined) return true; // network error: no HTTP status at all
  return RETRYABLE.has(s);
}

function retryAfterMs(e: unknown): number | undefined {
  const h = (e as any)?.headers;
  const v = typeof h?.get === "function" ? h.get("retry-after") : h?.["retry-after"];
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n * 1000, 30_000) : undefined;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * The model client: retries transient failures with backoff, then falls back to a second model, and keeps token
 * accounting. After the main model fails completely, calls go straight to the fallback for a couple of minutes so
 * every step doesn't pay the full retry wait again.
 */
export class Llm {
  private client: OpenAI;
  private brokenUntil = 0;
  constructor(
    private cfg: Config,
    private deps: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number } = {},
  ) {
    this.client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 0 });
  }

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async attempt(model: string, p: ChatParams, ctx: ChatContext, tries: number): Promise<ChatCall> {
    const baseMs = Number(process.env.BRUTE_RETRY_BASE_MS) || 1500;
    const label = this.cfg.providerLabel;
    let lastErr: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await this.client.chat.completions.create(
          { model, messages: p.messages, ...(p.tools?.length ? { tools: p.tools, tool_choice: "auto" as const } : {}) },
          { signal: ctx.signal },
        );
        const u = res.usage;
        if (u) recordUsage(model, u.prompt_tokens ?? 0, u.completion_tokens ?? 0);
        else {
          const chars = JSON.stringify(p.messages).length;
          recordUsage(model, chars / 4, (res.choices[0]?.message?.content?.length ?? 0) / 4, true);
        }
        return { message: res.choices[0]?.message, model };
      } catch (e) {
        lastErr = e;
        if (!isRetryable(e, ctx.signal) || isQuotaExhausted(e) || i === tries - 1) throw e;
        const wait = retryAfterMs(e) ?? Math.round(baseMs * 2 ** i * (0.8 + Math.random() * 0.4));
        const st = statusOf(e);
        const why = st === 429 ? "rate limited" : st === 503 || st === 529 ? "overloaded" : st === undefined ? "unreachable" : `having trouble (${st})`;
        ctx.notice?.(`${label} is ${why}${st ? ` (${st})` : ""}. Retrying in ${Math.max(1, Math.round(wait / 1000))}s… (${i + 1}/${tries - 1})`);
        await (this.deps.sleep ?? defaultSleep)(wait, ctx.signal);
        if (ctx.signal?.aborted) throw lastErr;
      }
    }
    throw lastErr;
  }

  async chat(p: ChatParams, ctx: ChatContext = {}): Promise<ChatCall> {
    const wanted = ctx.model ?? this.cfg.model;
    const tries = 1 + Math.max(0, Number(process.env.BRUTE_RETRIES ?? 3));
    const fallback = this.cfg.fallbackModel;
    const useFallbackFirst = !!fallback && this.now() < this.brokenUntil && wanted !== fallback;
    if (useFallbackFirst) return this.attempt(fallback, p, ctx, 2);

    try {
      return await this.attempt(wanted, p, ctx, tries);
    } catch (e) {
      if (ctx.signal?.aborted || !fallback || fallback === wanted) throw e;
      // Only fail over for problems a different model could avoid.
      const s = statusOf(e);
      const failover = s === undefined || RETRYABLE.has(s) || s === 404 || isQuotaExhausted(e);
      if (!failover) throw e;
      ctx.notice?.(`${this.cfg.providerLabel} keeps failing on ${wanted}. Switching to ${fallback} for now.`);
      this.brokenUntil = this.now() + 120_000;
      return this.attempt(fallback, p, ctx, 2);
    }
  }
}
