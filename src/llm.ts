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
  /** Set only when a backup provider answered, so the UI can say so. */
  provider?: string;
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

interface Endpoint {
  id: string;
  label: string;
  client: OpenAI;
  model: string;
  /** The main provider also has a fallback model and honours the router's model choice. */
  main: boolean;
  /** Provider cooled off until this time (it failed completely). */
  downUntil: number;
  /** Fallback model in use until this time (main provider only). */
  brokenUntil: number;
  /** Moving average of response time in ms (0 = not measured yet). */
  ewma: number;
}

const COOLDOWN_MS = 120_000;

/** Which failures another provider could avoid. A bad key or unknown model on one provider says nothing about the next. */
export function canFailOver(e: unknown): boolean {
  const s = statusOf(e);
  return s === undefined || RETRYABLE.has(s) || s === 401 || s === 403 || s === 404 || isQuotaExhausted(e);
}

/**
 * The model client: retries transient failures with backoff, falls back to a second model, then to other providers
 * (Groq, Gemini, OpenRouter...) when one is down, slow or out of quota. A provider that fails completely is skipped for
 * two minutes. A request that gets no answer within BRUTE_TIMEOUT_MS counts as "not responding". Keeps token accounting.
 */
export class Llm {
  private eps: Endpoint[];
  constructor(
    private cfg: Config,
    private deps: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number } = {},
  ) {
    const mk = (id: string, label: string, apiKey: string, baseURL: string, model: string, main: boolean): Endpoint => ({
      id,
      label,
      client: new OpenAI({ apiKey, baseURL, maxRetries: 0 }),
      model,
      main,
      downUntil: 0,
      brokenUntil: 0,
      ewma: 0,
    });
    this.eps = [mk(cfg.provider, cfg.providerLabel, cfg.apiKey, cfg.baseURL, cfg.model, true)];
    for (const b of cfg.backups ?? []) this.eps.push(mk(b.id, b.label, b.apiKey, b.baseURL, b.model, false));
  }

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Providers in the order to try: healthy first (fastest first if asked), cooling-off ones last as a last resort. */
  order(): Endpoint[] {
    const t = this.now();
    const healthy = this.eps.filter((e) => e.downUntil <= t);
    const cooling = this.eps.filter((e) => e.downUntil > t);
    if (this.cfg.strategy === "fastest") healthy.sort((a, b) => a.ewma - b.ewma); // unmeasured (0) get tried first, once
    return [...healthy, ...cooling];
  }

  /** For tests and /status: how each provider is doing. */
  health() {
    const t = this.now();
    return this.eps.map((e) => ({ id: e.id, label: e.label, ok: e.downUntil <= t, ms: Math.round(e.ewma) }));
  }

  private async attempt(ep: Endpoint, model: string, p: ChatParams, ctx: ChatContext, tries: number): Promise<ChatCall> {
    const baseMs = Number(process.env.BRUTE_RETRY_BASE_MS) || 1500;
    const timeout = Number(process.env.BRUTE_TIMEOUT_MS) || 45_000;
    const label = ep.label;
    let lastErr: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await ep.client.chat.completions.create(
          { model, messages: p.messages, ...(p.tools?.length ? { tools: p.tools, tool_choice: "auto" as const } : {}) },
          { signal: ctx.signal, timeout },
        );
        const u = res.usage;
        if (u) recordUsage(model, u.prompt_tokens ?? 0, u.completion_tokens ?? 0);
        else {
          const chars = JSON.stringify(p.messages).length;
          recordUsage(model, chars / 4, (res.choices[0]?.message?.content?.length ?? 0) / 4, true);
        }
        return { message: res.choices[0]?.message, model, ...(ep.main ? {} : { provider: ep.label }) };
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

  /** One provider: retries, then (main provider only) the fallback model. */
  private async onEndpoint(ep: Endpoint, p: ChatParams, ctx: ChatContext, tries: number): Promise<ChatCall> {
    const wanted = ep.main ? ctx.model ?? this.cfg.model : ep.model;
    const fallback = ep.main ? this.cfg.fallbackModel : "";
    if (fallback && this.now() < ep.brokenUntil && wanted !== fallback) return this.attempt(ep, fallback, p, ctx, 2);
    try {
      return await this.attempt(ep, wanted, p, ctx, tries);
    } catch (e) {
      if (ctx.signal?.aborted || !fallback || fallback === wanted) throw e;
      if (!canFailOver(e) || statusOf(e) === 401 || statusOf(e) === 403) throw e; // a bad key won't be fixed by another model
      ctx.notice?.(`${ep.label} keeps failing on ${wanted}. Switching to ${fallback} for now.`);
      ep.brokenUntil = this.now() + COOLDOWN_MS;
      return this.attempt(ep, fallback, p, ctx, 2);
    }
  }

  async chat(p: ChatParams, ctx: ChatContext = {}): Promise<ChatCall> {
    const tries = 1 + Math.max(0, Number(process.env.BRUTE_RETRIES ?? 3));
    const order = this.order();
    let firstErr: unknown;
    for (let i = 0; i < order.length; i++) {
      const ep = order[i];
      const last = i === order.length - 1;
      const t0 = this.now();
      try {
        // With somewhere else to go, don't sit through a long retry ladder on a provider that is struggling.
        const r = await this.onEndpoint(ep, p, ctx, last ? tries : Math.min(tries, 2));
        const ms = this.now() - t0;
        ep.ewma = ep.ewma ? ep.ewma * 0.6 + ms * 0.4 : ms;
        ep.downUntil = 0;
        return r;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        if (!canFailOver(e)) throw e;
        firstErr ??= e;
        ep.downUntil = this.now() + COOLDOWN_MS;
        if (last) throw firstErr;
        const s = statusOf(e);
        const why = s === 401 || s === 403 ? "rejected the API key" : s === 429 ? "is rate limited" : s === undefined ? "isn't responding" : `failed (${s})`;
        ctx.notice?.(`${ep.label} ${why}. Switching to ${order[i + 1].label}…`);
      }
    }
    throw firstErr;
  }
}
