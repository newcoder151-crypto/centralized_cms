'use strict';
const express = require('express');
const { pool, withTransaction } = require('../../db');
const config = require('../../config');
const cluster = require('../../services/cluster');
const directory = require('../../services/directory');
const { audit } = require('../../services/audit');
const { requireAdmin, requireSuper } = require('../../middleware/auth');
const { badRequest, notFound, conflict, wrap } = require('../../errors');

/**
 * The Cluster tab: which CMS exist, which are running, what each holds, and how they are connected.
 * Everybody who can sign in may LOOK; changing things needs an administrator (replication: the super administrator).
 */
const router = express.Router();

/** One entry per PC: entries that an earlier installation left at the same address are not shown. */
function tidy(data, dir) {
  const norm = (u) => String(u || '').replace(/\/+$/, '');
  const gone = (data.nodes || []).filter((n) => n.status === 'removed');
  dir.peers = dir.peers.filter((p) => !gone.some((n) => String(n.node_uuid) === String(p.cms_uuid)));
  data.nodes = (data.nodes || []).filter((n) => {
    if (n.status === 'removed') return false;
    if (n.is_me || n.status === 'online' || n.status === 'degraded') return true;
    if (dir.peers.some((p) => norm(p.url) === norm(n.url) && p.cms_uuid && String(p.cms_uuid) !== String(n.node_uuid))) return false;
    return !data.nodes.some((o) => o !== n && norm(o.url) === norm(n.url) && o.node_no > n.node_no);
  });
  return data;
}

router.get('/cluster', wrap(async (req, res) => { const dir = await directory.overview(); res.json({ ...tidy(await cluster.overview(), dir), build: require('../../services/autopilot').BUILD, directory: dir, auto: require('../../services/autopilot').statusInfo(), copies: String(require('../../config').cluster.footageCopies) }); }));

/** Rename / relocate THIS CMS. Works with or without a replication cluster (the name lives in cms_identity; a clustered CMS also updates its registry row). */
router.patch('/cluster/self', requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const name = b.name == null ? null : String(b.name).trim().slice(0, 80);
  if (name !== null && !name) throw badRequest('the name cannot be empty');
  const location = b.location == null ? null : String(b.location).trim().slice(0, 120);
  const me = await cluster.self({ fresh: true });
  if (me) {
    if (b.role != null && !['active', 'standby'].includes(b.role)) throw badRequest('role must be active or standby');
    const url = b.url == null ? null : String(b.url).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s]+$/.test(url)) throw badRequest('the address must look like http://10.1.2.3:7080');
    await pool.query(`UPDATE cms_node SET name = COALESCE($2, name), location = COALESCE($3, location), url = COALESCE($4, url), role = COALESCE($5, role) WHERE node_uuid = $1`, [me.node_uuid, name, location, url, b.role || null]);
    await cluster.self({ fresh: true });
  }
  const uid = await directory.rename({ name, location });
  await withTransaction(async (c) => { await audit(c, { user: req.user, action: 'cluster.edit', entity: 'cms_identity', entityId: 1, details: { cms_uid: uid, name, location } }); });
  res.json({ ok: true });
}));

/** "Add CMS": type the other PC's address; it then shares this CMS's data and its own records are added to it. */
router.post('/cluster/add', requireSuper, wrap(async (req, res) => {
  const b = req.body || {};
  let out;
  try { out = await require('../../services/addCms').add({ address: b.address }); } catch (e) {
    if (e.status) throw e;
    console.warn('add CMS:', e.stack || e.message);
    throw conflict(`could not add it: ${e.message}`);
  }
  await audit(null, { user: req.user, action: 'cluster.add', entity: 'cms_directory', entityId: 0, details: { address: String(b.address || '').slice(0, 200), result: out.status } });
  res.json(out);
}));

/** "Remove": any other CMS of the list, online or not. */
router.post('/cluster/remove', requireSuper, wrap(async (req, res) => {
  const b = req.body || {};
  const out = await require('../../services/addCms').remove({ uuid: b.uuid ? String(b.uuid) : null, uid: b.uid ? String(b.uid) : null, url: b.url ? String(b.url) : null });
  await audit(null, { user: req.user, action: 'cluster.remove', entity: 'cms_directory', entityId: 0, details: { url: String(b.url || ''), told: out.told } });
  await cluster.event('remove', null, `${String(b.name || b.url || 'a CMS').slice(0, 80)} was removed by ${req.user.username}`);
  res.json(out);
}));

/** Stop listing a CMS that is gone for good (only an offline one). It comes back by itself if it is ever heard again. */
router.post('/cluster/directory/:uid/forget', requireAdmin, wrap(async (req, res) => {
  const uid = String(req.params.uid);
  if (!/^CMS-[0-9A-F]{6}$/.test(uid)) throw badRequest('not a CMS id');
  const row = (await pool.query(`SELECT url FROM cms_directory WHERE cms_uid = $1`, [uid])).rows[0];
  if (row && row.url) require('../../services/addCms').forgetUrl(row.url);
  if (!(await directory.forget(uid))) throw conflict('that CMS is online (or not in the list)');
  await withTransaction(async (c) => { await audit(c, { user: req.user, action: 'cluster.forget', entity: 'cms_directory', entityId: 0, details: { cms_uid: uid } }); });
  res.json({ ok: true });
}));

/** Take a CMS out of the cluster list (for good: a CMS that was retired). Not this CMS. */
router.post('/cluster/nodes/:uuid/remove', requireAdmin, wrap(async (req, res) => {
  const me = await cluster.self();
  if (!me) throw conflict('this CMS is not part of a cluster yet');
  if (req.params.uuid === me.node_uuid) throw conflict('a CMS cannot remove itself - remove it from another CMS');
  const n = (await pool.query(`SELECT * FROM cms_node WHERE node_uuid = $1`, [req.params.uuid])).rows[0];
  if (!n) throw notFound('no such CMS');
  const alive = await cluster.isAlive(n.node_no);
  if (alive && !(req.body && req.body.force)) throw conflict(`"${n.name}" is online. Shut it down first, or confirm that you really want to remove a running CMS.`);
  await withTransaction(async (c) => {
    await c.query(`UPDATE cms_node SET removed_at = now() WHERE node_uuid = $1`, [n.node_uuid]);
    await audit(c, { user: req.user, action: 'cluster.remove', entity: 'cms_node', entityId: n.node_no, details: { name: n.name, location: n.location } });
  });
  await cluster.event('remove', n.node_no, `${n.name} was removed from the cluster by ${req.user.username}`);
  res.json({ ok: true });
}));
router.post('/cluster/nodes/:uuid/restore', requireAdmin, wrap(async (req, res) => {
  await pool.query(`UPDATE cms_node SET removed_at = NULL WHERE node_uuid = $1`, [req.params.uuid]);
  res.json({ ok: true });
}));

/** Ask every other CMS "are you there?" right now. */
router.post('/cluster/probe', wrap(async (req, res) => { await directory.refresh().catch(() => {}); await cluster.probe().catch(() => {}); res.json({ ...(await cluster.overview()), directory: await directory.overview() }); }));

/** What an administrator needs to add another computer to the cluster. */
router.get('/cluster/join-info', requireAdmin, wrap(async (req, res) => {
  const me = await cluster.self();
  if (!me) throw conflict('this CMS is not part of a cluster yet: run  node scripts/cluster.js create  on this computer first');
  res.json({ cluster_id: me.cluster_id, seed_url: me.url, secret_set: !!cluster.secret(), secret: req.user.role === 'super_admin' ? cluster.secret() : null });
}));

/** Connect THIS CMS's database to another CMS's database (one direction; the other CMS does the same towards this one). */
router.post('/cluster/replication/subscribe', requireSuper, wrap(async (req, res) => {
  const b = req.body || {};
  const peer = (await pool.query(`SELECT * FROM cms_node WHERE node_uuid = $1`, [b.node_uuid])).rows[0];
  if (!peer) throw notFound('choose the CMS to receive data from');
  for (const k of ['host', 'dbname', 'user', 'password']) if (!b[k]) throw badRequest(`${k} of the other CMS database is required`);
  const port = Number(b.port || 5432);
  if (!Number.isInteger(port)) throw badRequest('bad port');
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const conn = `host=${esc(b.host)} port=${port} dbname=${esc(b.dbname)} user=${esc(b.user)} password=${esc(b.password)}`;
  const subname = `cms_sub_n${peer.node_no}`;
  const copy = b.copy_data === true;
  try {
    const c = await pool.connect();
    try {
      // CREATE SUBSCRIPTION cannot run inside a transaction block
      await c.query(`CREATE SUBSCRIPTION ${subname} CONNECTION '${conn.replace(/'/g, "''")}' PUBLICATION cms_pub WITH (origin = none, copy_data = ${copy}, slot_name = '${subname}_${(await cluster.self()).node_no}')`);
    } finally { c.release(); }
  } catch (e) { throw conflict(`could not connect to "${peer.name}": ${e.message}`); }
  await audit(null, { user: req.user, action: 'cluster.subscribe', entity: 'cms_node', entityId: peer.node_no, details: { subscription: subname, copy_data: copy, host: b.host } });
  await cluster.event('replication', peer.node_no, `${req.user.username} connected to the database of ${peer.name} (${copy ? 'with an initial copy' : 'new changes only'})`);
  res.status(201).json({ ok: true, subscription: subname });
}));
router.post('/cluster/replication/:subname/drop', requireSuper, wrap(async (req, res) => {
  const sub = String(req.params.subname);
  if (!/^cms_sub_[a-z0-9_]+$/.test(sub)) throw badRequest('not a CMS subscription');
  const c = await pool.connect();
  try { await c.query(`ALTER SUBSCRIPTION ${sub} DISABLE`); await c.query(`ALTER SUBSCRIPTION ${sub} SET (slot_name = NONE)`); await c.query(`DROP SUBSCRIPTION ${sub}`); } catch (e) { throw conflict(e.message); } finally { c.release(); }
  await audit(null, { user: req.user, action: 'cluster.unsubscribe', entity: 'cms_node', entityId: 0, details: { subscription: sub } });
  res.json({ ok: true });
}));

module.exports = router;
