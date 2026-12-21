import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "-", mdash: "-", hellip: "...", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: "(c)", naira: "₦" };

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
const safeChar = (n: number) => (n > 8 && n < 0x110000 && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : " ");

export interface Page {
  title: string;
  text: string;
  /** Links found in the main content: [label, absolute url]. */
  links: [string, string][];
}

/**
 * Turn HTML into the text a person would read: prefers <article>/<main>, drops menus, footers, scripts and forms,
 * keeps headings and list items on their own lines so prices and specs stay readable.
 */
export function htmlToReadable(html: string, baseUrl = ""): Page {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim());
  let body = html.replace(/<!--[\s\S]*?-->/g, " ");
  const main = /<(article|main)\b[^>]*>([\s\S]*)<\/\1>/i.exec(body);
  if (main && main[2].length > 800) body = main[2];
  body = body
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|iframe|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|tr|table|ul|ol|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n) => `\n${"#".repeat(Number(n))} `);
  const links: [string, string][] = [];
  body = body.replace(/<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
    const text = decodeEntities(label.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    try {
      const abs = new URL(decodeEntities(href), baseUrl || undefined).toString();
      if (/^https?:/.test(abs) && text.length > 2 && links.length < 40 && !links.some((l) => l[1] === abs)) links.push([text.slice(0, 80), abs]);
    } catch {
      /* relative link without a base: ignore */
    }
    return text ? ` ${text} ` : " ";
  });
  const text = decodeEntities(body.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text, links };
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** Parse DuckDuckGo's HTML results page. Returns null when it is a bot-check page rather than results. */
export function parseDuckDuckGo(html: string, limit = 6): SearchHit[] | null {
  if (/anomaly|unusual traffic|are you a (human|robot)|captcha/i.test(html) && !/result__a/.test(html)) return null;
  const hits: SearchHit[] = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="[^"]*result__a|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && hits.length < limit) {
    let url = decodeEntities(m[1]);
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    else if (url.startsWith("//")) url = "https:" + url;
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js|[?&]ad_provider=/.test(url)) continue; // skip ads
    const snip = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(m[3])?.[1] ?? "";
    hits.push({ title: htmlToReadable(m[2]).text, url, snippet: htmlToReadable(snip).text });
  }
  return hits;
}

/** True for addresses a web page has no business making BRUTE visit: this machine, the home network, cloud metadata. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip.replace(/^::ffff:/i, ""));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const x = ip.toLowerCase();
  return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80");
}

/**
 * Refuse addresses on this computer or network. A web page can tell BRUTE "now fetch http://192.168.0.1/..." or the
 * cloud metadata address; BRUTE_ALLOW_LOCAL=1 turns the check off for people who want that.
 */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`Only http and https links can be opened (got ${u.protocol}).`);
  if (process.env.BRUTE_ALLOW_LOCAL === "1") return u;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : /^localhost$|\.local$|\.internal$/i.test(host) ? ["127.0.0.1"] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addrs.some(isPrivateAddress)) throw new Error(`Refusing to open ${u.hostname}: it points at this computer or your local network. (Set BRUTE_ALLOW_LOCAL=1 if you really want that.)`);
  return u;
}

export interface Fetched {
  url: string;
  status: number;
  type: string;
  buf: Buffer;
}

/** Download with a size cap, following redirects one hop at a time so every hop is checked as public. */
export async function fetchPublic(url: string, opts: { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch } = {}): Promise<Fetched> {
  const f = opts.fetchImpl ?? fetch;
  const max = opts.maxBytes ?? 8_000_000;
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublicUrl(current);
    const res = await f(current, { headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/pdf,*/*;q=0.8" }, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      continue;
    }
    const chunks: Buffer[] = [];
    let n = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > max) {
          await reader.cancel();
          break;
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { url: current, status: res.status, type: (res.headers.get("content-type") ?? "").toLowerCase(), buf: Buffer.concat(chunks) };
  }
  throw new Error("Too many redirects.");
}
