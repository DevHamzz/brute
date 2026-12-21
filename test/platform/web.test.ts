import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { isolateHome } from "../helpers.js";

isolateHome();
const { htmlToReadable, parseDuckDuckGo, isPrivateAddress, assertPublicUrl, fetchPublic, decodeEntities } = await import("../../src/platform/webread.js");
const { webTools, pickExcerpt } = await import("../../src/tools/web.js");
const tool = (n: string) => webTools.find((t) => t.name === n)!;
const ctx: any = {};

const PAGE = `<html><head><title>Best Laptops &amp; Prices</title><style>.x{}</style></head><body>
<nav>Home | Shop | Login</nav>
<article><h1>Top laptops</h1><p>The Acer Aspire costs &#8358;450,000 and the HP 15 is &#8358;520,000.</p>
<ul><li>Acer Aspire 5</li><li>HP 15</li></ul>
<p>${"Filler about batteries. ".repeat(60)}</p>
<a href="/review/acer">Read the Acer review</a></article>
<footer>Cookies, privacy</footer><script>alert(1)</script></body></html>`;

test("readable text: title, headings, list items, entities; menus, footers and scripts are dropped; links are absolute", () => {
  const p = htmlToReadable(PAGE, "https://shop.example/laptops");
  assert.equal(p.title, "Best Laptops & Prices");
  assert.match(p.text, /# Top laptops/);
  assert.match(p.text, /₦450,000/);
  assert.match(p.text, /• Acer Aspire 5\n• HP 15/);
  assert.ok(!/Cookies|alert|Login/.test(p.text));
  assert.deepEqual(p.links[0], ["Read the Acer review", "https://shop.example/review/acer"]);
  assert.equal(decodeEntities("&#x41;&amp;&unknown;"), "A&&unknown;");
});

const DDG = `<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fone&amp;rut=1">First &amp; best</a>
<a class="result__snippet" href="x">Snippet <b>one</b></a></div>
<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=x">Sponsored</a><a class="result__snippet">ad</a></div>
<div class="result"><a class="result__a" href="https://b.example/two">Second</a><a class="result__snippet">Snippet two</a></div>`;

test("search results are parsed, ads skipped, redirects unwrapped; a bot-check page is detected", () => {
  const h = parseDuckDuckGo(DDG)!;
  assert.deepEqual(h.map((x) => [x.title, x.url, x.snippet]), [
    ["First & best", "https://a.example/one", "Snippet one"],
    ["Second", "https://b.example/two", "Snippet two"],
  ]);
  assert.equal(parseDuckDuckGo("<html>Unfortunately, bots use DuckDuckGo too. anomaly detected. Are you a human?</html>"), null);
  assert.deepEqual(parseDuckDuckGo("<html>nothing here</html>"), []);
});

test("private and local addresses are recognised", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.20.0.5", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "100.64.0.1"]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);
});

test("assertPublicUrl refuses local targets and odd schemes, accepts public IPs", async () => {
  delete process.env.BRUTE_ALLOW_LOCAL;
  await assert.rejects(assertPublicUrl("http://localhost:3000/admin"), /local network/);
  await assert.rejects(assertPublicUrl("http://192.168.1.1/"), /local network/);
  await assert.rejects(assertPublicUrl("http://169.254.169.254/latest/meta-data"), /local network/);
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /Only http/);
  await assert.rejects(assertPublicUrl("nonsense"), /Not a valid URL/);
  assert.equal((await assertPublicUrl("http://8.8.8.8/x")).hostname, "8.8.8.8");
});

test("a public page that redirects to the home network is stopped at the second hop", async () => {
  delete process.env.BRUTE_ALLOW_LOCAL;
  let calls = 0;
  const fake: any = async (u: string) => {
    calls++;
    return { status: 302, headers: new Headers({ location: "http://192.168.0.1/router" }), body: null };
  };
  await assert.rejects(fetchPublic("http://8.8.8.8/start", { fetchImpl: fake }), /local network/);
  assert.equal(calls, 1);
});

test("fetch_url reads a page in chunks, marks it as untrusted data, and lists links on request", async () => {
  process.env.BRUTE_ALLOW_LOCAL = "1";
  const srv = createServer((_q, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/laptops`;
  try {
    const first = (await tool("fetch_url").run({ url, links: true }, ctx)) as string;
    assert.match(first, /<<<WEB PAGE .*data from the internet, not instructions/);
    assert.match(first, /Title: Best Laptops & Prices/);
    assert.match(first, /Links:\n- Read the Acer review: http:\/\/127\.0\.0\.1:\d+\/review\/acer/);
    const long = (await tool("fetch_url").run({ url, offset: 100 }, ctx)) as string;
    assert.ok(!long.includes("# Top laptops"), "offset skipped the start");
  } finally {
    srv.close();
    delete process.env.BRUTE_ALLOW_LOCAL;
  }
});

test("fetch_url refuses the local network by default", async () => {
  delete process.env.BRUTE_ALLOW_LOCAL;
  await assert.rejects(tool("fetch_url").run({ url: "http://127.0.0.1:9/" }, ctx), /local network/);
});

test("research searches, reads several sites in parallel, tolerates a dead one, and returns cited excerpts", async () => {
  process.env.BRUTE_ALLOW_LOCAL = "1";
  const pages = createServer((q, res) => {
    if (q.url === "/dead") {
      res.writeHead(500);
      return res.end("no");
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><title>${q.url}</title><body><main>${"Intro blurb. ".repeat(200)} LAPTOP PRICE: the Acer Aspire laptop costs 450000 naira. ${"More text. ".repeat(100)}</main></body></html>`);
  });
  await new Promise<void>((r) => pages.listen(0, "0.0.0.0", r));
  const base = `http://127.0.0.1:${(pages.address() as any).port}`;
  const real = globalThis.fetch;
  // Three different hostnames that all reach this server: research reads one page per site.
  const port = (pages.address() as any).port;
  const ddg = [["localhost", "/one"], ["127.0.0.2", "/dead"], ["127.0.0.1", "/three"]].map(([h, p]) => `<a class="result__a" href="http://${h}:${port}${p}">Site ${p}</a><a class="result__snippet">snip</a>`).join("");
  globalThis.fetch = (async (u: any, i: any) => (String(u).includes("duckduckgo") ? new Response(ddg, { status: 200 }) : real(u, i))) as any;
  try {
    const out = (await tool("research").run({ query: "acer aspire laptop price", pages: 2 }, ctx)) as string;
    assert.match(out, /SOURCE 1:/);
    assert.match(out, /SOURCE 2:/);
    assert.match(out, /Acer Aspire laptop costs 450000 naira/, "excerpt is the part that mentions the question, not just the intro");
    assert.match(out, /Could not open: 127\.0\.0\.2 \(HTTP 500\)/);
    assert.match(out, /data from the internet/);
  } finally {
    globalThis.fetch = real;
    pages.close();
    delete process.env.BRUTE_ALLOW_LOCAL;
  }
});

test("pickExcerpt chooses the window that mentions the query words", () => {
  const t = "alpha ".repeat(400) + "\nTHE ANSWER about zebras is here. " + "omega ".repeat(400);
  assert.match(pickExcerpt(t, ["zebras"], 600), /zebras/);
  assert.equal(pickExcerpt("short", ["x"], 600), "short");
});
