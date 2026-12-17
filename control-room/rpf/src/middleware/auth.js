const jwt = require('jsonwebtoken');
const config = require('../config');
const { pool } = require('../db');
const { unauthorized, wrap } = require('../errors');
const { pwTag, tagMatches, JWT_VERIFY } = require('../services/authPolicy');

/**
 * Officers sign in as themselves. In the unified control room a super admin may also open this dashboard "as" one post
 * (chosen in the portal): that token carries `post` = the post id, and the dashboard then behaves exactly as for that post's officers.
 */
function signToken(user) {
  const opts = { issuer: 'rpf-dashboard' };
  if (config.sessionHours > 0) opts.expiresIn = `${config.sessionHours}h`;   // 0 = never expires
  const claims = { sub: user.id, ph: pwTag(user.password_hash) };
  if (user.acting_post) claims.post = Number(user.acting_post);
  return jwt.sign(claims, config.jwtSecret, { ...opts, algorithm: 'HS256' });
}

/**
 * Loads the officer fresh from the DB on every request (a disabled account loses access immediately) and checks the
 * account belongs to the post this dashboard is bound to.
 */
const requireAuth = wrap(async (req, res, next) => {
  const m = (req.get('authorization') || '').match(/^Bearer (.+)$/i);
  if (!m) throw unauthorized();
  let payload;
  try { payload = jwt.verify(m[1], config.jwtSecret, { issuer: 'rpf-dashboard', ...JWT_VERIFY }); }
  catch (_) { throw unauthorized('session expired or invalid'); }

  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.role, u.zone_id, u.post_id, u.status, u.password_hash, z.name AS zone_name, p.name AS post_name
       FROM users u LEFT JOIN zone z ON z.id = u.zone_id LEFT JOIN rpf_post p ON p.id = u.post_id
      WHERE u.id = $1`, [payload.sub]);
  const user = rows[0];
  if (user && !tagMatches(payload, user.password_hash)) throw unauthorized('session expired or invalid');   // the password changed since this sign-in
  if (user && user.status === 'active' && user.role === 'super_admin' && payload.post) {
    // a super admin acting as one post: that post's name, zone and id decide what is visible
    const { rows: pr } = await pool.query(`SELECT p.id, p.name, p.zone_id, z.name AS zone_name FROM rpf_post p JOIN zone z ON z.id = p.zone_id WHERE p.id = $1 AND p.active`, [payload.post]);
    if (!pr[0]) throw unauthorized('that post is not active');
    Object.assign(user, { post_id: pr[0].id, post_name: pr[0].name, zone_id: pr[0].zone_id, zone_name: pr[0].zone_name, acting_admin: true, acting_post: pr[0].id });
  } else if (!user || user.status !== 'active' || user.role !== 'post_user' || !user.post_id) throw unauthorized('account not active');
  // Sliding session: once half of the token's life is gone, hand the browser a fresh one (X-Renewed-Token), so an open dashboard never expires.
  if (payload.exp && payload.iat && payload.exp - Math.floor(Date.now() / 1000) < (payload.exp - payload.iat) / 2) res.set('X-Renewed-Token', signToken(user));
  delete user.password_hash;
  req.user = user;   // one dashboard serves every post: what an officer sees is decided by THEIR post_id, in every query

  next();
});

module.exports = { requireAuth, signToken };
