import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";

/**
 * A read-only status page: jobs, token usage, provider health and recent actions. It can't change anything.
 * Off until you run /dashboard. Protected by a random token (shown only in your terminal), HttpOnly cookie,
 * Host-header check against DNS rebinding, and a lockout after wrong guesses. It speaks plain HTTP, so use "lan"
 * mode only on a network you trust.
 */
export interface DashboardState {
  time: string;
  status: string[];
  providers: { label: string; ok: boolean; ms: number }[];
  usage: { today: number; requests: number; estimated: boolean; budget: number; days: { date: string; total: number }[] };
  jobs: { name: string; type: string; when: string; enabled: boolean; runs: number; lastRun?: string }[];
  actions: { ts: string; channel: string; tool: string; decision: string; ok?: boolean; ms?: number; summary: string }[];
}

export interface DashboardOptions {
  getState: () => DashboardState;
  lan?: boolean;
  port?: number;
  token?: string;
}

export interface DashboardHandle {
  url: string;
  token: string;
  server: Server;
  stop: () => Promise<void>;
}

const COOKIE = "brute_dash";
const MAX_BAD = 8;
const LOCK_MS = 10 * 60_000;

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function lanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) return i.address;
  return undefined;
}

/** Only addresses and localhost are acceptable Host values: a web page on another domain can't talk to us via DNS tricks. */
export const hostOk = (host: string | undefined): boolean => {
  if (!host) return false;
  const h = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^[0-9a-f:]+$/.test(h);
};

const PAGE = (nonce: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BRUTE dashboard</title>
<style>
:root{--red:#C1121F;--redd:#7A0B13;--yel:#F2B705;--yeld:#A67C00;--blk:#0A0A0A;--blu:#1D4ED8;--grn:#15803D;--paper:#F5F0E1;--dim:#8A8577}
*{box-sizing:border-box}body{margin:0;background:var(--blk);color:var(--paper);font:15px/1.45 ui-monospace,Consolas,monospace;padding:16px;max-width:980px;margin-inline:auto}
h1{margin:0 0 4px;font-size:34px;letter-spacing:2px;color:var(--yel);text-shadow:3px 3px 0 var(--red)}
.sub{color:var(--dim);margin-bottom:16px}
.card{background:#16140f;border:3px solid var(--yel);border-top-color:#ffd84d;border-left-color:#ffd84d;border-bottom-color:var(--yeld);border-right-color:var(--yeld);box-shadow:6px 6px 0 var(--red),inset 0 0 18px #000;padding:12px 14px;margin:0 6px 22px 0}
.card h2{margin:0 0 8px;font-size:14px;letter-spacing:2px;text-transform:uppercase;color:var(--blk);background:linear-gradient(#ffd84d,var(--yel) 55%,var(--yeld));display:inline-block;padding:2px 10px;border:2px solid var(--blk);border-radius:12px}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:3px 8px 3px 0;vertical-align:top;border-bottom:1px dashed #3a362b}th{color:var(--dim);font-weight:400}
.led{display:inline-block;width:11px;height:11px;border-radius:50%;margin-right:6px;background:var(--dim);box-shadow:inset 0 0 3px #000}.on{background:#38d66b;box-shadow:0 0 8px #38d66b}.off{background:var(--red);box-shadow:0 0 8px var(--red)}
.bar{display:flex;align-items:flex-end;gap:6px;height:90px;margin-top:6px}.bar div{flex:1;background:var(--blu);border:2px solid var(--blk);box-shadow:inset 3px 0 0 #5b82f0;min-height:2px}.bar span{display:block;text-align:center;font-size:10px;color:var(--dim);margin-top:2px}
.bad{color:#ff6b6b}.ok{color:#7ee2a0}.dim{color:var(--dim)}.pill{display:inline-block;border:2px solid var(--blk);border-radius:10px;padding:0 8px;background:var(--paper);color:var(--blk);font-size:12px}
</style></head><body>
<h1>BRUTE</h1><div class="sub" id="time">connecting…</div>
<div class="card"><h2>Status</h2><div id="status"></div></div>
<div class="card"><h2>Providers</h2><div id="providers"></div></div>
<div class="card"><h2>Tokens</h2><div id="usage"></div><div class="bar" id="bars"></div></div>
<div class="card"><h2>Jobs</h2><div id="jobs"></div></div>
<div class="card"><h2>Recent actions</h2><div id="actions"></div></div>
<script nonce="${nonce}">
const $=id=>document.getElementById(id);
const el=(t,txt,cls)=>{const e=document.createElement(t);if(txt!==undefined)e.textContent=txt;if(cls)e.className=cls;return e};
const fmt=n=>n>=1e6?(n/1e6).toFixed(1)+"M":n>=1e3?(n/1e3).toFixed(1)+"k":String(n);
function fill(id,nodes){const b=$(id);b.replaceChildren(...nodes)}
function table(rows,head){const t=el("table");if(head){const r=el("tr");head.forEach(h=>r.append(el("th",h)));t.append(r)}rows.forEach(c=>{const r=el("tr");c.forEach(x=>{const d=el("td");if(x instanceof Node)d.append(x);else d.textContent=x;r.append(d)});t.append(r)});return t}
async function load(){
  try{
    const r=await fetch("/api/state",{credentials:"same-origin",cache:"no-store"});
    if(r.status===401){$("time").textContent="Locked. Open the link shown in your BRUTE terminal again.";return}
    const s=await r.json();
    $("time").textContent="Updated "+new Date(s.time).toLocaleTimeString()+" · refreshes every 5s · read-only";
    fill("status",s.status.map(l=>el("div",l)));
    fill("providers",[table(s.providers.map(p=>{const d=el("span");d.append(el("span","","led "+(p.ok?"on":"off")),document.createTextNode(p.label));return [d,p.ok?"ready":"cooling off",p.ms?(p.ms/1000).toFixed(1)+"s":""]}))]);
    const u=s.usage;
    fill("usage",[el("div","Today: "+fmt(u.today)+" tokens, "+u.requests+" requests"+(u.estimated?" (estimated)":"")+(u.budget?" · "+Math.round(u.today/u.budget*100)+"% of budget":""))]);
    const max=Math.max(1,...u.days.map(d=>d.total));
    fill("bars",u.days.map(d=>{const w=el("div");w.style.height=Math.max(2,Math.round(d.total/max*80))+"px";w.title=d.date+": "+d.total;const c=el("div");c.style.cssText="flex:1;background:none;border:0;box-shadow:none;min-height:0";c.append(w,el("span",d.date.slice(5)));return c}));
    fill("jobs",s.jobs.length?[table(s.jobs.map(j=>[j.name,j.type,j.when,j.enabled?"on":"off",String(j.runs)]),["name","type","when","","runs"])]:[el("div","No schedules or triggers.","dim")]);
    fill("actions",s.actions.length?[table(s.actions.map(a=>[a.ts.slice(11,19),a.channel,a.tool,el("span",a.decision,a.decision.startsWith("denied")||a.ok===false?"bad":"ok"),a.summary]),["time","from","tool","decision","detail"])]:[el("div","Nothing yet.","dim")]);
  }catch(e){$("time").textContent="Can't reach BRUTE. Is it still running?"}
}
load();setInterval(load,5000);
</script></body></html>`;

export function startDashboard(opts: DashboardOptions): Promise<DashboardHandle> {
  const token = opts.token ?? randomBytes(18).toString("base64url");
  let bad = 0;
  let lockedUntil = 0;

  const send = (res: ServerResponse, code: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(code, {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      ...headers,
    });
    res.end(body);
  };

  const authed = (req: IncomingMessage) => {
    const c = /(?:^|;\s*)brute_dash=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
    return c.length > 0 && same(c, token);
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (!hostOk(req.headers.host)) return send(res, 403, "Forbidden");
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method !== "GET") return send(res, 405, "Read-only");

    const tryToken = url.searchParams.get("t");
    if (tryToken !== null) {
      if (Date.now() < lockedUntil) return send(res, 429, "Too many wrong tries. Wait a few minutes.");
      if (same(tryToken, token)) {
        bad = 0;
        return send(res, 302, "", { Location: "/", "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` });
      }
      if (++bad >= MAX_BAD) {
        lockedUntil = Date.now() + LOCK_MS;
        bad = 0;
      }
      return send(res, 401, "Wrong link.");
    }
    if (!authed(req)) return send(res, 401, "Locked. Open the link shown in your BRUTE terminal.");

    if (url.pathname === "/api/state") return send(res, 200, JSON.stringify(opts.getState()), { "Content-Type": "application/json; charset=utf-8" });
    if (url.pathname === "/") {
      const nonce = randomBytes(12).toString("base64");
      return send(res, 200, PAGE(nonce), {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
    }
    return send(res, 404, "Not found");
  };

  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    const bindHost = opts.lan ? "0.0.0.0" : "127.0.0.1";
    const listen = (port: number, retry: boolean) => {
      server.once("error", (e: any) => (e.code === "EADDRINUSE" && retry ? listen(0, false) : reject(e)));
      server.listen(port, bindHost, () => {
        const p = (server.address() as any).port;
        const shown = opts.lan ? lanAddress() ?? "127.0.0.1" : "127.0.0.1";
        resolve({
          url: `http://${shown}:${p}/?t=${token}`,
          token,
          server,
          stop: () => new Promise<void>((r) => (server.closeAllConnections?.(), server.close(() => r()))),
        });
      });
    };
    listen(opts.port ?? (Number(process.env.BRUTE_DASH_PORT) || 4317), true);
  });
}
