/**
 * Remote access to the VMS (web page) of ONE train's M-NVR, from the CMS console.
 *
 * The VMS is a single-page app that uses root-absolute URLs (/src/..., /api/...), so it cannot live under a path prefix of the CMS. Every
 * M-NVR whose VMS is opened therefore gets its OWN listening port on the CMS PC, taken from the range VMS_PROXY_PORTS (config/control-room.conf).
 * The operator's browser opens  http://<cms>:<port>/  and every request there goes through the tunnel (services/tunnel.js) to the unit.
 *
 * Access:
 *   - the console issues a one-time ticket (60 s) for (operator, unit); the proxy turns it into a session cookie named cms_vms_<port>
 *   - administrators get the full VMS; operators get a READ-ONLY view (only GET/HEAD reach the unit) unless VMS_OPERATOR_READONLY=no
 *   - the unit's bridge signs in to its VMS with its own service account and adds that login to every /api request, so nobody types (or sees)
 *     a VMS password and the VMS audit trail shows the service account; the CMS audit trail (audit_log) shows WHO opened what
 *   - a port closes after VMS_PROXY_IDLE_MIN minutes without requests
 *
 * What does not pass: WebSocket (the VMS then polls instead of getting pushed events) and WebRTC live video (UDP). The live view falls back
 * to HLS, which is plain HTTP and goes through the tunnel (/__mtx/hls/...).
 */
const http = require("http");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const tunnel = require("./tunnel");
const { CONSOLE_ROLES } = require("../middleware/auth");

const TICKET_TTL_S = 60;
const SESSION_TTL_S = config.sessionHours > 0 ? config.sessionHours * 3600 : 10 * 365 * 86400;   // follows SESSION_LIMIT_HOURS; 0 = never times out
const MAX_REQ_BODY = 8 * 1024 * 1024;
const CACHE_MAX_BYTES = 96 * 1024 * 1024;
const CACHE_ENTRY_MAX = 6 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;

const listeners = new Map();      // nvrId -> { nvrId, port, server, lastUse, opened, sessions: Set<username> }
const usedTickets = new Map();    // jti -> exp (ms)
// who may look at a train's VMS: the console roles, and the centralized VMS dashboard's own role
const VMS_ROLES = [...CONSOLE_ROLES, "vms_user"];
const isAdminRole = (role) => ["zone_admin", "super_admin"].includes(role);
/** Is this role limited to looking (GET/HEAD) in the remote VMS? Administrators never are. */
const readOnlyFor = (role) => (isAdminRole(role) ? false : role === "vms_user" ? config.vms.userReadonly : config.vms.operatorReadonly);
const userCache = new Map();      // user id -> { at, user }
const cache = new Map();          // `${nvrId}|${url}` -> { at, status, headers, body, size }
let cacheBytes = 0;
let sweeper = null;

const enabled = () => !!(config.vms && config.vms.ports);
const portCount = () => (enabled() ? config.vms.ports.to - config.vms.ports.from + 1 : 0);

// ---------------------------------------------------------------------------------------------------------------------
// tickets and sessions
// ---------------------------------------------------------------------------------------------------------------------
const sign = (payload, ttl) => jwt.sign(payload, config.jwtSecret, { issuer: "cms-vms", expiresIn: ttl });
const verify = (token, typ) => { const p = jwt.verify(token, config.jwtSecret, { issuer: "cms-vms" }); if (p.typ !== typ) throw new Error("wrong token type"); return p; };

function issueTicket(user, nvrId) {
  return sign({ typ: "ticket", sub: user.id, nvr: Number(nvrId), role: user.role, jti: crypto.randomBytes(8).toString("hex") }, TICKET_TTL_S);
}

async function activeUser(id) {
  const c = userCache.get(id);
  if (c && Date.now() - c.at < 30000) return c.user;
  const { rows } = await pool.query(`SELECT id, username, role, zone_id, status FROM users WHERE id = $1`, [id]);
  const u = rows[0] && rows[0].status === "active" && VMS_ROLES.includes(rows[0].role) ? rows[0] : null;
  userCache.set(id, { at: Date.now(), user: u });
  return u;
}

const cookieOf = (req, name) => {
  const m = String(req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name);
  return m ? decodeURIComponent(m.slice(1).join("=")) : "";
};

// ---------------------------------------------------------------------------------------------------------------------
// what is injected into the VMS page / replaced
// ---------------------------------------------------------------------------------------------------------------------
/** Replaces Vite's dev client (its WebSocket reconnect logic would reload the page in a loop when the socket cannot open). */
const VITE_CLIENT_STUB = `
const sheets = new Map();
export function updateStyle(id, content) {
  let el = sheets.get(id);
  if (!el) { el = document.createElement('style'); el.setAttribute('type', 'text/css'); el.setAttribute('data-vite-dev-id', id); el.textContent = content; document.head.appendChild(el); }
  else el.textContent = content;
  sheets.set(id, el);
}
export function removeStyle(id) { const el = sheets.get(id); if (el) { document.head.removeChild(el); sheets.delete(id); } }
export function createHotContext() { return { data: {}, accept() {}, acceptExports() {}, dispose() {}, prune() {}, decline() {}, invalidate() {}, on() {}, off() {}, send() {} }; }
export function injectQuery(url, query) { return url.includes('?') ? url + '&' + query : url + '?' + query; }
export class ErrorOverlay {}
`;

function shim(hlsPort, settingsNote) {
  return `(function(){
  try { if (!localStorage.getItem('nvr_token')) localStorage.setItem('nvr_token', 'cms-remote-access'); } catch (e) {}
  var HLS = ${Number(hlsPort) || 8888}, RTC = 8889, loc = window.location;
  function mtx(u) {
    try { var x = new URL(u, loc.href);
      if (x.hostname === loc.hostname && x.port) {
        if (String(x.port) === String(HLS)) return loc.origin + '/__mtx/hls' + x.pathname + x.search;
        if (String(x.port) === String(RTC)) return 'none';
      } } catch (e) {}
    return null;
  }
  var of = window.fetch;
  window.fetch = function (i, o) {
    var u = typeof i === 'string' ? i : (i && i.url), m = u && mtx(u);
    if (m === 'none') return Promise.resolve(new Response('WebRTC is not available through the CMS', { status: 503 }));
    if (m) i = (typeof i === 'string') ? m : new Request(m, i);
    return of.call(this, i, o);
  };
  var ox = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, u) { var m = mtx(u); if (m && m !== 'none') arguments[1] = m; return ox.apply(this, arguments); };
  var OW = window.WebSocket;
  function Quiet() { this.readyState = 0; this.url = ''; this.close = function () {}; this.send = function () {}; this.addEventListener = function () {}; this.removeEventListener = function () {}; this.dispatchEvent = function () { return true; }; }
  function WS(u, p) { try { var x = new URL(u, loc.href); if (x.hostname === loc.hostname && /^\\/ws/.test(x.pathname)) return new Quiet(); } catch (e) {} return p === undefined ? new OW(u) : new OW(u, p); }
  WS.prototype = OW.prototype; WS.CONNECTING = 0; WS.OPEN = 1; WS.CLOSING = 2; WS.CLOSED = 3;
  window.WebSocket = WS;
  // The train's Settings page tells people to set SETTINGS_LOCAL_EDIT=1 in the train's own train.conf: wrong advice for someone who is
  // looking at that train through the CMS. Rewrite that notice (wherever the page draws it) into what applies here.
  var NOTE = ${JSON.stringify(settingsNote)};
  var fixing = false;
  function fixNote() {
    if (fixing) return; fixing = true;
    try {
      var best = null, bestLen = 1e9, all = document.body ? document.body.getElementsByTagName('*') : [];
      for (var i = 0; i < all.length; i++) {
        var t = all[i].textContent || '';
        if (t.length <= bestLen && t.indexOf('SETTINGS_LOCAL_EDIT') >= 0 && t.indexOf('managed from the CMS') >= 0) { best = all[i]; bestLen = t.length; }
      }
      if (best) best.textContent = NOTE;
    } catch (e) {}
    fixing = false;
  }
  var pending = false;
  new MutationObserver(function () { if (pending) return; pending = true; setTimeout(function () { pending = false; fixNote(); }, 50); }).observe(document, { childList: true, subtree: true, characterData: true });
  window.__CMS_REMOTE__ = true;
})();`;
}

function banner(nvr, role) {
  const text = `Remote view via the CMS${readOnlyFor(role) ? " (read-only)" : ""}`;
  return `<div id="cms-remote-bar" style="position:fixed;z-index:2147483647;right:12px;bottom:12px;padding:6px 10px;border-radius:8px;background:#0b3d91;color:#fff;font:12px/1.2 system-ui,sans-serif;opacity:.88;pointer-events:none">${text}</div>`;
}

function injectHtml(buf, hlsPort, role) {
  let html = buf.toString("utf8");
  const note = isAdminRole(role)
    ? "System settings are managed from the CMS: change them in the CMS console under Remote settings & VMS. Cameras can still be added and edited below."
    : "System settings are managed from the CMS: ask a CMS administrator to change them. Cameras can still be added and edited below.";
  const tag = `<script>${shim(hlsPort, note)}</script>`;
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + html;
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, banner(null, role) + "</body>") : html + banner(null, role);
  return Buffer.from(html, "utf8");
}

// ---------------------------------------------------------------------------------------------------------------------
// cache for static assets (a dev-server page is hundreds of small files: over 5G each round trip counts)
// ---------------------------------------------------------------------------------------------------------------------
const CACHEABLE = /^\/(node_modules\/|@fs\/|@id\/|src\/|assets\/|public\/|favicon)|\.(js|mjs|css|woff2?|ttf|png|jpe?g|gif|svg|ico|webp|tsx?|json)(\?|$)/i;
const cacheable = (method, url) => method === "GET" && !url.startsWith("/api/") && !url.startsWith("/__") && CACHEABLE.test(url);
function cacheGet(key) {
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL_MS) { cache.delete(key); cacheBytes -= e.size; return null; }
  return e;
}
function cachePut(key, status, headers, body) {
  if (status !== 200 || body.length > CACHE_ENTRY_MAX) return;
  while (cacheBytes + body.length > CACHE_MAX_BYTES && cache.size) { const k = cache.keys().next().value; cacheBytes -= cache.get(k).size; cache.delete(k); }
  const old = cache.get(key); if (old) cacheBytes -= old.size;
  cache.set(key, { at: Date.now(), status, headers, body, size: body.length }); cacheBytes += body.length;
}
function cacheClear(nvrId) { for (const [k, e] of [...cache]) if (k.startsWith(`${nvrId}|`)) { cacheBytes -= e.size; cache.delete(k); } }

// ---------------------------------------------------------------------------------------------------------------------
// the proxy for one unit
// ---------------------------------------------------------------------------------------------------------------------
const FORWARD_REQ = ["accept", "accept-language", "content-type", "range", "if-none-match", "if-modified-since", "user-agent", "cache-control"];
const PASS_RES = ["content-type", "content-range", "accept-ranges", "etag", "last-modified", "content-disposition", "vary"];
const SAFE_POST = /^\/api\/auth\/(me|refresh)$/;

function page(res, status, title, message) {
  const body = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui,sans-serif;max-width:640px;margin:12vh auto;padding:0 20px;color:#222"><h2>${title}</h2><p>${message}</p><p><a href="">Try again</a></p></body>`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function jsonErr(res, status, error) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > MAX_REQ_BODY) { reject(Object.assign(new Error("request body too large"), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

function makeHandler(L) {
  const cookieName = `cms_vms_${L.port}`;
  return async function handle(req, res) {
    L.lastUse = Date.now();
    const url = req.url || "/";
    const isApi = url.startsWith("/api/") || url.startsWith("/__mtx/");
    try {
      // 1. entry: the ticket the console issued
      if (url.startsWith("/__cms/enter")) {
        const t = new URL(url, "http://x").searchParams.get("t") || "";
        let p;
        try { p = verify(t, "ticket"); } catch (_) { return page(res, 401, "This link has expired", "Open the VMS again from the CMS console (M-NVR fleet -> VMS)."); }
        if (usedTickets.has(p.jti) || p.nvr !== L.nvrId) return page(res, 401, "This link was already used", "Open the VMS again from the CMS console.");
        usedTickets.set(p.jti, Date.now() + TICKET_TTL_S * 1000);
        const sess = sign({ typ: "session", sub: p.sub, nvr: L.nvrId, role: p.role }, SESSION_TTL_S);
        res.writeHead(302, { Location: "/", "Set-Cookie": `${cookieName}=${encodeURIComponent(sess)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_S}${req.socket.encrypted || /https/i.test(String(req.headers["x-forwarded-proto"] || "")) ? "; Secure" : ""}`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end();
      }
      // 2. everything else needs the session
      let sess;
      try { sess = verify(cookieOf(req, cookieName), "session"); } catch (_) { return isApi ? jsonErr(res, 401, "not signed in") : page(res, 401, "Open this from the CMS console", "This address belongs to one M-NVR. Open it from the CMS console: M-NVR fleet -> the unit -> VMS."); }
      if (sess.nvr !== L.nvrId) return page(res, 403, "Wrong M-NVR", "This session belongs to another M-NVR.");
      const user = await activeUser(sess.sub);
      if (!user) return isApi ? jsonErr(res, 401, "account not active") : page(res, 401, "Account not active", "Your CMS account is disabled or was removed.");
      const readOnly = readOnlyFor(user.role);
      L.sessions.add(user.username);

      // 3. served here
      const bare = url.split("?")[0];
      if (bare === "/@vite/client") { res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" }); return res.end(VITE_CLIENT_STUB); }
      if (bare === "/__cms/whoami") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ user: user.username, role: user.role, read_only: readOnly, nvr_id: L.nvrId })); }

      // 4. read-only for operators
      const method = req.method.toUpperCase();
      if (readOnly && !["GET", "HEAD"].includes(method) && !(method === "POST" && SAFE_POST.test(bare)))
        return jsonErr(res, 403, "This is a read-only view: only administrators can change anything on the M-NVR. (VMS_OPERATOR_READONLY / VMS_USER_READONLY in config/control-room.conf)");

      // 5. cache, else the tunnel
      const key = `${L.nvrId}|${url}`;
      if (cacheable(method, url)) {
        const hit = cacheGet(key);
        if (hit) { res.writeHead(hit.status, { ...hit.headers, "Content-Length": hit.body.length, "X-CMS-Cache": "hit" }); return res.end(hit.body); }
      }
      const body = ["GET", "HEAD"].includes(method) ? undefined : await readBody(req);
      const headers = {};
      for (const h of FORWARD_REQ) if (req.headers[h]) headers[h] = String(req.headers[h]);
      headers.host = String(req.headers.host || "");
      headers["x-cms-operator"] = user.username;
      const out = await tunnel.request(L.nvrId, { method, path: url, headers, body });

      const rh = {};
      for (const h of PASS_RES) if (out.headers[h]) rh[h] = out.headers[h];
      let payload = out.body;
      const type = String(out.headers["content-type"] || "");
      const wantsHtml = method === "GET" && out.status === 200 && /text\/html/i.test(type) && !isApi;
      if (wantsHtml) { payload = injectHtml(payload, (tunnel.info(L.nvrId) || {}).hls_port, user.role); }
      rh["Cache-Control"] = isApi || wantsHtml ? "no-store" : "no-cache";
      if (cacheable(method, url) && !wantsHtml) cachePut(key, out.status, { ...rh, "Cache-Control": "no-cache" }, payload);
      res.writeHead(out.status, { ...rh, "Content-Length": payload.length });
      res.end(method === "HEAD" ? undefined : payload);
    } catch (e) {
      const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 502;
      if (res.headersSent) return res.destroy();
      if (isApi) jsonErr(res, status, e.message); else page(res, status, status === 503 ? "M-NVR not connected" : "Could not reach the M-NVR", e.message);
    }
  };
}

function listenOn(port, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.keepAliveTimeout = 30000;
    server.once("error", reject);
    // the VMS opens WebSockets (Vite HMR, /ws): refuse them cleanly, the injected script already stops the page from trying
    server.on("upgrade", (req, socket) => { socket.end("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n"); });
    server.listen(port, () => { server.off("error", reject); resolve(server); });
  });
}

/** Opens (or reuses) the port of a unit. Returns { port, reused }. */
async function open(nvrId) {
  if (!enabled()) throw Object.assign(new Error("remote VMS access is not configured: set VMS_PROXY_PORTS (for example 7200-7299) in config/control-room.conf and restart the CMS"), { status: 503 });
  nvrId = Number(nvrId);
  startSweeper();
  const have = listeners.get(nvrId);
  if (have) { have.lastUse = Date.now(); return { port: have.port, reused: true }; }
  const { from } = config.vms.ports; const n = portCount();
  const taken = new Set([...listeners.values()].map((l) => l.port));
  const L = { nvrId, port: 0, server: null, lastUse: Date.now(), opened: Date.now(), sessions: new Set() };
  const order = Array.from({ length: n }, (_, i) => from + ((nvrId + i) % n));
  let lastErr = null;
  for (let pass = 0; pass < 2; pass++) {
    for (const port of order) {
      if (taken.has(port)) continue;
      L.port = port;
      try { L.server = await listenOn(port, makeHandler(L)); listeners.set(nvrId, L); return { port, reused: false }; }
      catch (e) { lastErr = e; if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e; }
    }
    // none free: close the one that has been idle the longest (at least 2 minutes) and try once more
    const idle = [...listeners.values()].filter((l) => Date.now() - l.lastUse > 120000).sort((a, b) => a.lastUse - b.lastUse)[0];
    if (!idle || pass) break;
    await close(idle.nvrId); taken.delete(idle.port);
  }
  throw Object.assign(new Error(`no free port for the VMS: all ${n} ports of VMS_PROXY_PORTS are used by other M-NVRs that were opened in the last minutes${lastErr && lastErr.code === "EADDRINUSE" ? " or by other programs" : ""} - try again shortly, or widen the range`), { status: 503 });
}

async function close(nvrId) {
  const L = listeners.get(Number(nvrId)); if (!L) return false;
  listeners.delete(Number(nvrId));
  cacheClear(Number(nvrId));
  await new Promise((r) => { L.server.close(() => r()); L.server.closeAllConnections && L.server.closeAllConnections(); setTimeout(r, 1500).unref(); });
  return true;
}
const stopAll = () => Promise.all([...listeners.keys()].map(close)).then(() => { if (sweeper) { clearInterval(sweeper); sweeper = null; } });

function startSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    if (config.vms.idleMinutes > 0) for (const [id, L] of listeners) if (now - L.lastUse > config.vms.idleMinutes * 60000) close(id).catch(() => {});
    for (const [j, exp] of usedTickets) if (exp < now) usedTickets.delete(j);
  }, 30000);
  sweeper.unref();
}

const status = (nvrId) => { const L = listeners.get(Number(nvrId)); return L ? { open: true, port: L.port, idle_s: Math.round((Date.now() - L.lastUse) / 1000), operators: [...L.sessions], since: new Date(L.opened).toISOString() } : { open: false }; };
const list = () => [...listeners.values()].map((L) => ({ nvr_id: L.nvrId, port: L.port, operators: [...L.sessions], idle_s: Math.round((Date.now() - L.lastUse) / 1000) }));

module.exports = { open, close, stopAll, status, list, issueTicket, enabled, portCount, injectHtml, readOnlyFor, VITE_CLIENT_STUB };
