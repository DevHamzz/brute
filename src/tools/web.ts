import { num, str, type Tool } from "./types.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export const webTools: Tool[] = [
  {
    name: "fetch_url",
    description: "Download a web page and return its readable text (first 8000 characters).",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    async run(a) {
      const url = str(a, "url");
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return `HTTP ${res.status} ${res.statusText}`;
      const body = await res.text();
      const type = res.headers.get("content-type") ?? "";
      const text = type.includes("html") ? htmlToText(body) : body;
      return text.length > 8000 ? text.slice(0, 8000) + "\n…[truncated]" : text;
    },
  },
  {
    name: "http_request",
    description:
      "Make any HTTP request (GET/POST/PUT/PATCH/DELETE) to call an API. Provide headers (e.g. Authorization) and a body string (JSON etc). Returns status and response text.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        headers: { type: "object", description: "Header name -> value", additionalProperties: { type: "string" } },
        body: { type: "string", description: "Raw request body" },
      },
      required: ["url"],
    },
    dangerous: true,
    describe: (a) => `HTTP ${a?.method ?? "GET"} ${a?.url}${a?.body ? `\nbody: ${String(a.body).slice(0, 200)}` : ""}`,
    async run(a) {
      const res = await fetch(str(a, "url"), {
        method: a?.method ?? "GET",
        headers: { "User-Agent": UA, ...(a?.headers ?? {}) },
        body: a?.body && a?.method !== "GET" ? String(a.body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      const shown = text.length > 6000 ? text.slice(0, 6000) + "\n…[truncated]" : text;
      return `HTTP ${res.status} ${res.statusText}\n${shown}`;
    },
  },
  {
    name: "web_search",
    description: "Search the web (DuckDuckGo) and return titles, links and snippets.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Max results (default 6)" },
      },
      required: ["query"],
    },
    async run(a) {
      const q = str(a, "query");
      const limit = Math.min(10, Math.max(1, Math.floor(num(a, "limit", 6))));
      const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return `Search failed: HTTP ${res.status}`;
      const html = await res.text();
      const results: string[] = [];
      const re =
        /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) && results.length < limit) {
        let link = m[1];
        const uddg = /[?&]uddg=([^&]+)/.exec(link);
        if (uddg) link = decodeURIComponent(uddg[1]);
        else if (link.startsWith("//")) link = "https:" + link;
        results.push(`${results.length + 1}. ${htmlToText(m[2])}\n   ${link}\n   ${htmlToText(m[3])}`);
      }
      return results.length ? results.join("\n\n") : "No results found (the search page layout may have changed).";
    },
  },
];
