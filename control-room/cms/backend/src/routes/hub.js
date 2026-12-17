/**
 * Portal API (/hub/api) - ONE login for the three dashboards of the control room, with role-based access:
 *
 *   super_admin            -> CMS console, RPF dashboard (as a post the admin picks), centralized VMS dashboard
 *   operator, zone_admin   -> CMS console only
 *   post_user              -> RPF dashboard only (their own post)
 *   vms_user               -> centralized VMS dashboard only
 *
 *   POST /login   { username, password }      -> { token, user, apps }       (the portal token; it opens nothing by itself)
 *   GET  /me                                  -> { user, apps }
 *   GET  /posts                               -> the posts a super admin can open the RPF dashboard as
 *   POST /enter   { app: cms|rpf|vms, post_id? } -> { token, storage_key, url }  a token for ONE dashboard; refused when the role has no access
 *
 * The dashboards themselves re-check the role on every request, so this API is a convenience, not the only gate.
 */
const path = require("path");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const cmsAuth = require("../middleware/auth");
const vmsAuth = require("../middleware/vmsAuth");
const { audit } = require("../services/audit");
const { passwordProblem, isDefaultPassword, pwTag, tagMatches, JWT_VERIFY } = require("../services/authPolicy");
const { badRequest, unauthorized, forbidden, notFound, HttpError, wrap } = require("../errors");

const ISSUER = "ipvss-portal";

/** The three dashboards: where they live, and the browser storage key each one reads its token from. */
const APPS = {
  cms: { name: "CMS console", url: "/console/", storage_key: "cms_token", about: "Alerts, incidents, requests, M-NVR fleet, users and settings" },
  rpf: { name: "RPF dashboard", url: "/rpf/", storage_key: "rpf_token", about: "Posts: alerts, incidents, footage requests and evidence" },
  vms: { name: "VMS dashboard", url: "/vms/", storage_key: "vms_token", about: "Every train and M-NVR: search and open its VMS" },
};
const ACCESS = {
  super_admin: ["cms", "rpf", "vms"],
  zone_admin: ["cms"],
  operator: ["cms"],
  post_user: ["rpf"],
  vms_user: ["vms"],
};
const appsFor = (role) => (ACCESS[role] || []).filter((a) => a !== "rpf" || rpf() !== null);
const catalog = (role) => appsFor(role).map((k) => ({ id: k, ...APPS[k] }));

// The RPF code lives next to this one (rpf). The portal works without it, minus the RPF tile.
let rpfAuthMod;
function rpf() {
  if (rpfAuthMod === undefined) {
    try { rpfAuthMod = require(path.resolve(__dirname, "..", "..", "..", "..", "rpf", "src", "middleware", "auth")); } catch (_) { rpfAuthMod = null; }
  }
  return rpfAuthMod;
}

// chg = this sign-in used a default password: the token may only be used to set a new one
const signPortal = (u, chg = false) => jwt.sign({ sub: u.id, ph: pwTag(u.password_hash), ...(chg ? { chg: 1 } : {}) }, config.jwtSecret,
  { issuer: ISSUER, algorithm: "HS256", ...(config.sessionHours > 0 ? { expiresIn: `${config.sessionHours}h` } : {}) });

const requirePortal = wrap(async (req, res, next) => {
  const m = (req.get("authorization") || "").match(/^Bearer (.+)$/i);
  if (!m) throw unauthorized();
  let p;
  try { p = jwt.verify(m[1], config.jwtSecret, { issuer: ISSUER, ...JWT_VERIFY }); } catch (_) { throw unauthorized("session expired or invalid"); }
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.role, u.zone_id, u.post_id, u.status, u.password_hash, z.name AS zone_name, po.name AS post_name
       FROM users u LEFT JOIN zone z ON z.id = u.zone_id LEFT JOIN rpf_post po ON po.id = u.post_id WHERE u.id = $1`, [p.sub]);
  const u = rows[0];
  if (!u || u.status !== "active" || !ACCESS[u.role]) throw unauthorized("account not active");
  if (!tagMatches(p, u.password_hash)) throw unauthorized("session expired or invalid");
  u.must_change = !!p.chg;
  req.user = u;
  next();
});

const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000, MAX_FAILS = 10;
const tooMany = (k) => { const now = Date.now(); const l = (attempts.get(k) || []).filter((t) => now - t < WINDOW_MS); attempts.set(k, l); return l.length >= MAX_FAILS; };
const recordFail = (k) => attempts.set(k, [...(attempts.get(k) || []), Date.now()]);

const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, zone_id: u.zone_id, zone_name: u.zone_name || null, post_id: u.post_id || null, post_name: u.post_name || null });

const router = express.Router();
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

router.post("/login", wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) throw badRequest("username and password are required");
  const plain = username.trim();
  const folded = plain.toLowerCase().replace(/\s+/g, ".");   // the RPF dashboard has always accepted 'Anshika Sharma' for anshika.sharma
  const key = `${req.ip}|${folded}`;
  if (tooMany(key)) throw new HttpError(429, "too many failed attempts, try again later");
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.role, u.zone_id, u.post_id, u.status, u.password_hash, z.name AS zone_name, po.name AS post_name
       FROM users u LEFT JOIN zone z ON z.id = u.zone_id LEFT JOIN rpf_post po ON po.id = u.post_id
      WHERE u.username = $1 OR lower(u.username) = $2 ORDER BY (u.username = $1) DESC LIMIT 1`, [plain, folded]);
  const u = rows[0];
  const ok = await bcrypt.compare(password, u ? u.password_hash : "$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidin");
  if (!u || !ok || u.status !== "active" || u.username === "system") {
    recordFail(key);
    await audit(null, { user: null, action: "portal.login.failed", entity: "users", entityId: u ? u.id : null, details: { username: plain.slice(0, 60), ip: req.ip } });
    throw unauthorized("invalid username or password");
  }
  if (!catalog(u.role).length) throw forbidden("this account has no dashboard to open");
  attempts.delete(key);
  const mustChange = isDefaultPassword(password);
  await audit(null, { user: u, action: "portal.login", entity: "users", entityId: u.id, details: mustChange ? { default_password: true } : undefined });
  // a default password opens nothing but the "set a new password" step
  res.json({ token: signPortal(u, mustChange), user: publicUser(u), apps: mustChange ? [] : catalog(u.role), must_change_password: mustChange });
}));

router.get("/me", requirePortal, (req, res) => res.json({ user: publicUser(req.user), apps: req.user.must_change ? [] : catalog(req.user.role), must_change_password: !!req.user.must_change }));

/** Set a new password (also the first step for an account that still has the default one). Ends every other session of the account. */
router.post("/password", requirePortal, wrap(async (req, res) => {
  const { current, next } = req.body || {};
  const problem = passwordProblem(next, req.user.username);
  if (problem) throw badRequest(problem);
  if (!(await bcrypt.compare(String(current || ""), req.user.password_hash))) throw unauthorized("the current password is wrong");
  if (current === next) throw badRequest("the new password must differ from the current one");
  const hash = await bcrypt.hash(next, 12);
  await pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [req.user.id, hash]);
  await audit(null, { user: req.user, action: "portal.password", entity: "users", entityId: req.user.id });
  const u = { ...req.user, password_hash: hash };
  res.json({ token: signPortal(u), user: publicUser(u), apps: catalog(u.role) });
}));

const needsPassword = (req, res, next) => (req.user.must_change ? next(forbidden("set a new password first")) : next());

router.get("/posts", requirePortal, needsPassword, wrap(async (req, res) => {
  if (req.user.role !== "super_admin" || !appsFor("super_admin").includes("rpf")) throw forbidden("only an administrator may open the RPF dashboard as a post");
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.zone_id, z.name AS zone_name FROM rpf_post p JOIN zone z ON z.id = p.zone_id WHERE p.active ORDER BY z.name, p.name`);
  res.json(rows);
}));

router.post("/enter", requirePortal, needsPassword, wrap(async (req, res) => {
  const app = String((req.body || {}).app || "");
  if (!APPS[app]) throw badRequest("app must be cms, rpf or vms");
  const u = req.user;
  if (!appsFor(u.role).includes(app)) throw forbidden(`your account (${u.role.replace(/_/g, " ")}) has no access to the ${APPS[app].name}`);
  let token;
  if (app === "cms") token = cmsAuth.signToken(u);
  else if (app === "vms") token = vmsAuth.signToken(u);
  else {
    let postId = u.post_id;
    if (u.role === "super_admin") {
      postId = Number((req.body || {}).post_id);
      if (!Number.isInteger(postId) || postId <= 0) throw badRequest("choose the post to open the RPF dashboard as");
      const r = await pool.query("SELECT 1 FROM rpf_post WHERE id = $1 AND active", [postId]);
      if (!r.rowCount) throw notFound("that post does not exist or is not active");
      token = rpf().signToken({ id: u.id, password_hash: u.password_hash, acting_post: postId });
    } else {
      if (!postId || !(await pool.query("SELECT 1 FROM rpf_post WHERE id = $1 AND active", [postId])).rowCount) throw forbidden("this account has no active post");
      token = rpf().signToken(u);
    }
  }
  await audit(null, { user: u, action: "portal.enter", entity: "dashboard", details: { app, ...(app === "rpf" && u.role === "super_admin" ? { as_post: Number(req.body.post_id) } : {}) } });
  res.json({ token, storage_key: APPS[app].storage_key, url: APPS[app].url });
}));

module.exports = router;
module.exports.APPS = APPS;
module.exports.ACCESS = ACCESS;
