/**
 * Login for the centralized VMS dashboard (/vms/).
 *   super_admin  every train and M-NVR
 *   vms_user     the trains of their zone (users.zone_id), or every zone when the account has no zone
 * Nobody else (CMS operators / zone admins, RPF officers) may use it: those accounts have their own dashboards.
 */
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const { unauthorized, forbidden, wrap } = require("../errors");
const { pwTag, tagMatches, JWT_VERIFY } = require("../services/authPolicy");

const VMS_ROLES = ["super_admin", "vms_user"];
const ISSUER = "cms-vms-dashboard";

const signToken = (user) => {
  const opts = { issuer: ISSUER };
  if (config.sessionHours > 0) opts.expiresIn = `${config.sessionHours}h`;
  return jwt.sign({ sub: user.id, ph: pwTag(user.password_hash) }, config.jwtSecret, { ...opts, algorithm: "HS256" });
};

/** Loads the user fresh on every request, so a disabled account loses access at once. */
const requireVms = wrap(async (req, res, next) => {
  const m = (req.get("authorization") || "").match(/^Bearer (.+)$/i);
  if (!m) throw unauthorized();
  let payload;
  try {
    payload = jwt.verify(m[1], config.jwtSecret, { issuer: ISSUER, ...JWT_VERIFY });
  } catch (_) {
    throw unauthorized("session expired or invalid");
  }
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.role, u.zone_id, u.status, u.password_hash, z.name AS zone_name
       FROM users u LEFT JOIN zone z ON z.id = u.zone_id WHERE u.id = $1`,
    [payload.sub],
  );
  const u = rows[0];
  if (!u || u.status !== "active" || !VMS_ROLES.includes(u.role)) throw unauthorized("account not active");
  if (!tagMatches(payload, u.password_hash)) throw unauthorized("session expired or invalid");
  // sliding session, like the other dashboards
  if (payload.exp && payload.iat && payload.exp - Math.floor(Date.now() / 1000) < (payload.exp - payload.iat) / 2)
    res.set("X-Renewed-Token", signToken(u));
  delete u.password_hash;
  req.user = u;
  next();
});

const requireVmsAdmin = (req, res, next) =>
  req.user.role === "super_admin" ? next() : next(forbidden("only an administrator may do this"));

/** SQL fragment limiting `col` (a zone id column) to what this user may see; pushes its params. */
function vmsZoneScope(user, col, params) {
  if (user.role === "super_admin" || user.zone_id == null) return "TRUE";
  params.push(user.zone_id);
  return `${col} = $${params.length}`;
}
const canSeeVmsZone = (user, zoneId) =>
  user.role === "super_admin" || user.zone_id == null || Number(user.zone_id) === Number(zoneId);

module.exports = { signToken, requireVms, requireVmsAdmin, vmsZoneScope, canSeeVmsZone, VMS_ROLES };
