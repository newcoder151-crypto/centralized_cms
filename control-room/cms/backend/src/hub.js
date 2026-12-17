/**
 * The unified control-room backend: ONE process (one port, one database pool per role, one login table) serving
 *
 *   /              portal: one sign-in, then the dashboards your role may open
 *   /console/      CMS console          (operator, zone_admin, super_admin)
 *   /rpf/          RPF dashboard        (post_user; super_admin as a chosen post)
 *   /vms/          centralized VMS dashboard (vms_user, super_admin)
 *   /nvr, /media, /cluster, /health     CMS machine interfaces (M-NVR bridges, other CMS), unchanged
 *
 * The CMS and RPF code are the same code as before - this file only puts them behind one router and starts what each of them
 * started on its own. Run:  node src/hub.js   (bash start.sh does it, with the settings from config/control-room.conf).
 *
 *   HUB_EXTRA_PORTS   more ports that answer with the same server (the old RPF port keeps working: it now shows the portal)
 *   RPF_DB_USER / RPF_DB_PASSWORD   optional least-privilege database role for the RPF part
 */
const path = require("path");
const fs = require("fs");

// --- configuration: CMS first, then RPF (which may use its own database role) --------------------------------------------
const config = require("./config");
require("./db");                                   // the CMS pool is created with the CMS credentials
const ownDb = { user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (process.env.RPF_DB_USER) { process.env.DB_USER = process.env.RPF_DB_USER; process.env.DB_PASSWORD = process.env.RPF_DB_PASSWORD || ""; }
const RPF_DIR = path.resolve(__dirname, "..", "..", "..", "rpf");
const rpfThere = fs.existsSync(path.join(RPF_DIR, "src", "server.js"));
const rpfConfig = rpfThere ? require(path.join(RPF_DIR, "src", "config")) : null;
process.env.DB_USER = ownDb.user; process.env.DB_PASSWORD = ownDb.password;

const express = require("express");
const cms = require("./server");
const { HttpError } = require("./errors");
const { securityHeaders, rateLimit } = require("./services/authPolicy");

const WEB = path.join(__dirname, "..", "web");
const CMS_PREFIX = /^\/(console|nvr|media|cluster|health)(\/|$)/;
const RPF_PREFIX = /^\/(api|app\.js|styles\.css|theme\.js)(\/|$)|^\/(app\.js|styles\.css|theme\.js)$/;
const LEGACY_PATH = /^\/api\/(alerts|incidents)(\/|$)/;

function compose(cmsApp) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); next(); };

  // security headers on every response; brakes on password guessing and on the portal / VMS APIs
  app.use(securityHeaders);
  const loginBrake = rateLimit({ windowMs: 60000, max: 20, name: "sign-in attempts" });
  app.post(["/hub/api/login", "/console/api/auth/login", "/api/auth/login"], loginBrake);
  app.use(["/hub/api", "/vms/api"], rateLimit({ windowMs: 60000, max: 600, name: "requests" }));
  const baseHeaders = (extra) => (req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra });
    next();
  };

  // 1. portal ------------------------------------------------------------------------------------------------------------
  const strict = baseHeaders({ "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" });
  app.use("/hub/api", noStore, express.json({ limit: "100kb" }), require("./routes/hub"));
  const staticNoCache = (dir) => express.static(dir, { etag: true, setHeaders: (res) => res.set("Cache-Control", "no-cache") });
  app.use("/portal", strict, staticNoCache(path.join(WEB, "portal")));
  app.get("/", strict, (req, res) => res.sendFile(path.join(WEB, "portal", "index.html"), { headers: { "Cache-Control": "no-cache" } }));

  // 2. centralized VMS dashboard: the page may frame the train's VMS, which the CMS serves on its own port --------------------
  app.use("/vms/api", noStore, express.json({ limit: "100kb" }), require("./routes/vmsDash"));
  app.use("/vms", baseHeaders({ "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-src http: https:; frame-ancestors 'none'" }),
    staticNoCache(path.join(WEB, "vms")));

  // 3. RPF dashboard ------------------------------------------------------------------------------------------------------
  let rpfApp = null;
  if (rpfThere) {
    rpfApp = require(path.join(RPF_DIR, "src", "server")).buildApp();
    // Posts and officers are created by the administrators (CMS console -> Users), not by a public form.
    app.get("/api/setup", noStore, (req, res) => res.json({ registered: true, zones: [], officers: 1, managed_by_admin: true }));
    app.post("/api/setup/register", (req, res) => res.status(403).json({ error: "posts and officer logins are created by the CMS administrator (CMS console -> Users)" }));
    app.get(/^\/rpf\/?$/, (req, res, next) => { req.url = "/index.html"; rpfApp(req, res, next); });
  }

  // 4. everything else goes to the application that owns the path ----------------------------------------------------------
  app.use((req, res, next) => {
    const p = req.path;
    // the old v0.1 CMS endpoints (no login; demo scripts only) share /api/alerts with the RPF API: told apart by having no Authorization header
    if (config.legacyApi && LEGACY_PATH.test(p) && !req.get("authorization")) return cmsApp(req, res, next);
    if (CMS_PREFIX.test(p)) return cmsApp(req, res, next);
    if (rpfApp && RPF_PREFIX.test(p)) return rpfApp(req, res, next);
    next();
  });

  app.use((req, res) => (/^\/(api|hub|vms\/api|nvr|media|cluster|console\/api)\//.test(req.path)
    ? res.status(404).json({ error: "no such endpoint" })
    : res.status(404).type("text/plain").send("not found")));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "invalid JSON body" });
    if (err && ["22P02", "22007", "22008"].includes(err.code)) return res.status(400).json({ error: "invalid value" });
    console.error(`${req.method} ${req.originalUrl}:`, err);
    res.status(500).json({ error: "internal server error" });
  });
  return app;
}

async function start() {
  const { app, port } = await cms.main({ compose });
  console.log(`control room (CMS + RPF + VMS dashboards) listening on port ${port}  -  portal: /   CMS: /console/   RPF: /rpf/   VMS: /vms/`);

  // more ports that answer with the same server (HUB_EXTRA_PORTS=7090: the former RPF address now opens the portal)
  for (const raw of String(process.env.HUB_EXTRA_PORTS || "").split(/[\s,]+/).filter(Boolean)) {
    const extra = Number(raw);
    if (!Number.isInteger(extra) || extra <= 0 || extra === port) continue;
    const srv = app.listen(extra);
    srv.once("listening", () => console.log(`...and on port ${extra}`));
    srv.once("error", (e) => console.warn(`port ${extra} is not available (${e.code || e.message}); the control room stays on ${port}`));
  }

  if (!rpfThere) { console.warn("RPF code not found next to the CMS (rpf): the RPF dashboard is off"); return; }
  // what the RPF server starts on its own: the footage-folder check, the live feed, evidence protection
  const fsE = require(path.join(RPF_DIR, "src", "services", "fsErrors"));
  let lastLe = null;
  const checkLe = () => {
    const p = fsE.checkWritable(rpfConfig.localEvidenceDir);
    if (p !== lastLe) { lastLe = p; if (p) console.error(`!!! ${p} - "keep a local copy" will FAIL until this is fixed`); else console.log(`RPF local evidence folder OK (${rpfConfig.localEvidenceDir})`); }
  };
  checkLe();
  setInterval(checkLe, 60000).unref();
  const rpfLive = require(path.join(RPF_DIR, "src", "services", "live"));
  rpfLive.start();
  // evidence protection: this one server looks after the local evidence copies of EVERY post (the stand-alone RPF looked after its one bound post)
  const protection = require(path.join(RPF_DIR, "src", "services", "evidenceProtection"));
  const { pool } = require("./db");
  const auditPosts = async () => {
    try {
      const { rows } = await pool.query(`SELECT DISTINCT r.post_id FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id JOIN video_request r ON r.id = f.video_request_id WHERE e.local_path IS NOT NULL`);
      for (const { post_id: id } of rows) await protection.auditAll(id);
    } catch (e) { console.warn("[evidence audit]", e.message); }
  };
  setTimeout(auditPosts, 20000).unref();
  setInterval(auditPosts, Math.max(1, rpfConfig.evidence.auditEveryMin) * 60000).unref();
  process.on("SIGTERM", () => rpfLive.stop());
}

if (require.main === module)
  start().catch((e) => { console.error("startup failed:", e.message); process.exit(1); });
module.exports = { compose, start };
