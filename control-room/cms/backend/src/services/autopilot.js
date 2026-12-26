'use strict';
/**
 * The CMS cluster builds and maintains itself. Nothing is created, joined, linked or copied by hand, and there is no limit on how many CMS take part.
 *
 *   found     The CMS that finds nobody else in a cluster founds one (it becomes node 1 and keeps the ids and data it has). When several CMS start
 *             together, every one of them computes the same founder from what they all heard: the CMS that already holds data, else the lowest id.
 *   join      A CMS that finds a running cluster joins it by itself: it gets its node number from the cluster's lowest numbered CMS, copies everything
 *             from it and is linked in both directions with EVERY other CMS. While it does that it takes no requests (HTTP 503: the M-NVRs and
 *             consoles simply retry) and does no background work, so nothing it does can be lost. A CMS that already holds data of its own cannot
 *             be merged into another cluster automatically; the Cluster tab says so.
 *   mesh      Every CMS keeps one subscription to every other CMS (any number of them), re-creates a missing one and drops the one of a CMS that
 *             was removed. Two CMS that are cut off from each other catch up by themselves when the network is back.
 *   trust     Everything is derived from CMS_CLUSTER_KEY (config/control-room.conf): the signature of CMS-to-CMS requests and the password of the
 *             read-only replication account. start.sh prepares PostgreSQL (wal_level, room for replication connections, the account, the
 *             network) - see start.sh: cluster_pg_settings / cluster_pg_roles.
 *
 * The hand-off of a join (why nothing is lost and nothing is seen twice): the new CMS first makes a replication slot on every OTHER CMS (it keeps
 * their changes from that moment), waits until the CMS it will copy from has received everything those CMS had written up to then, copies from
 * that one, and only then starts reading the slots. A change that is both in the copy and in a stream is skipped the second time (cms_apply_once).
 */
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const config = require('../config');
const cluster = require('./cluster');

const C = config.cluster;
const startedAt = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TICK_MS = 5000;

let timer = null; let busy = false; let joiningNow = false; let joiningState = false;
let status = { state: 'starting', reason: null, since: Date.now(), last_tick: null };
let warned = new Set();

const D = () => require('./directory');
const setStatus = (state, reason) => { if (status.state !== state || status.reason !== (reason || null)) status = { ...status, state, reason: reason || null, since: Date.now() }; };
async function warnOnce(key, kind, message) { if (warned.has(key)) return; warned.add(key); await cluster.event(kind, null, message).catch(() => {}); console.warn(`cluster: ${message}`); }

/** True while this CMS copies the cluster's data: it must not take requests or do background work. */
const isJoining = () => joiningNow || joiningState;

// ------------------------------------------------------------------------------------------------------------------
// what this CMS needs from PostgreSQL, and what it says about itself
// ------------------------------------------------------------------------------------------------------------------
async function prepared() {
  if (!cluster.secret() || !cluster.replPassword()) return { ok: false, reason: 'CMS_CLUSTER_KEY is not set in config/control-room.conf (every CMS of the cluster shares it)' };
  try {
    const r = (await pool.query(`SELECT current_setting('wal_level') AS wal, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
                                        pg_has_role(current_user, 'pg_create_subscription', 'member') AS can_sub`)).rows[0];
    if (r.wal !== 'logical') return { ok: false, reason: `PostgreSQL wal_level is "${r.wal}", it must be "logical": start.sh sets it and restarts PostgreSQL once (CMS_CLUSTER=on in config/control-room.conf)` };
    if (!r.su && !r.can_sub) return { ok: false, reason: 'the database account of the CMS may not create subscriptions: start.sh grants it (needs PostgreSQL 16 or newer)' };
  } catch (e) { return { ok: false, reason: e.message }; }
  return { ok: true };
}
let scoreCache = { at: 0, n: 0 };
/** How much work-data this CMS holds (M-NVRs, alerts, incidents, requests, recordings, evidence). Zero = nothing of its own: it can join another cluster. */
async function dataScore() {
  if (Date.now() - scoreCache.at < 8000) return scoreCache.n;
  let n = 0;
  try {
    n = Number((await pool.query(`SELECT (SELECT count(*) FROM nvr_unit) + (SELECT count(*) FROM alert) + (SELECT count(*) FROM incident) + (SELECT count(*) FROM video_request)
                                         + (SELECT count(*) FROM train_request) + (SELECT count(*) FROM delivered_footage) + (SELECT count(*) FROM evidence_flag) AS n`)).rows[0].n);
  } catch (_) { n = 0; }
  scoreCache = { at: Date.now(), n };
  return n;
}
/** What this CMS tells the others in its hello (services/directory.js). */
const BUILD = 10;   // raised with every change of the files that the CMS must have in common

/** Records that would be lost if this CMS took over another one's data. M-NVR registrations are not among them: a train enrols again by itself. */
async function workScore() {
  try {
    return Number((await pool.query(`SELECT (SELECT count(*) FROM alert) + (SELECT count(*) FROM incident) + (SELECT count(*) FROM video_request)
                                          + (SELECT count(*) FROM train_request) + (SELECT count(*) FROM delivered_footage) + (SELECT count(*) FROM evidence_flag) AS n`)).rows[0].n);
  } catch (_) { return 1; }                                          // unknown = treat as holding records
}

/** The main CMS = first line of config/cms-peers.conf (null = no list: automatic discovery decides). */
function mainCms() {
  const url = (config.discovery.peers || [])[0];
  if (!url) return null;
  const host = new URL(url).hostname;
  const local = ['localhost', '127.0.0.1'].concat(Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address));
  return { url, host, isMe: local.includes(host) };
}

async function publicState() {
  const me = await cluster.self();
  const score = await dataScore();
  const work = await workScore();
  return {
    clustered: !!me, cluster_id: me ? me.cluster_id : null, node_no: me ? me.node_no : null, state: me ? me.state : null,
    build: BUILD, pristine: work === 0, data_score: score, work_score: work, auto: C.auto, db: cluster.dbEndpoint(), status: status.state, reason: status.reason,
  };
}
const statusInfo = () => ({ enabled: C.auto, state: status.state, reason: status.reason, since: status.since, last_tick: status.last_tick, joining: isJoining() });

// ------------------------------------------------------------------------------------------------------------------
// talking to other CMS before this one is in the cluster (signed with the key everybody shares)
// ------------------------------------------------------------------------------------------------------------------
const sigOf = (key, node, ts, method, p) => crypto.createHmac('sha256', key).update(`${node}.${ts}.${method.toUpperCase()}.${p}`).digest('hex');
async function callSigned(baseUrl, method, p, { body, query, timeoutMs = 15000 } = {}) {
  const id = await D().identity(); const key = cluster.secret();
  const r = await cluster.withPeerClock((at) => {
    const ts = at || Date.now();
    const headers = { 'X-Cluster-Node': id.cms_uuid, 'X-Cluster-Ts': String(ts), 'X-Cluster-Sig': sigOf(key, id.cms_uuid, ts, method, p) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(baseUrl.replace(/\/+$/, '') + p + (query ? `?${new URLSearchParams(query)}` : ''), { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw Object.assign(new Error(`HTTP ${r.status} ${t.slice(0, 200)}`), { status: r.status }); }
  return r.json();
}

const norm = (u) => String(u || '').replace(/\/+$/, '');
async function directoryRows() {
  return (await pool.query(`SELECT cms_uid, cms_uuid, name, url, version, reachable, last_ok_at, cluster FROM cms_directory WHERE forgotten_at IS NULL OR last_seen > forgotten_at`)).rows;
}
/** Where another CMS's database is (the host is the CMS's own address when the database runs on the same computer). */
async function peerDb(node, rows) {
  rows = rows || await directoryRows();
  const d = rows.find((r) => r.cms_uuid && String(r.cms_uuid) === String(node.node_uuid)) || rows.find((r) => norm(r.url) && norm(r.url) === norm(node.url));
  const url = (d && d.reachable && d.url) || node.url || (d && d.url);
  let db = (d && d.cluster && d.cluster.db) || node.db || {};
  if (url && (!db.port || !db.name)) {                      // not in the directory: ask that CMS itself (the registry knows its address)
    try { db = (await callSigned(url, 'GET', '/cluster/internal/info', { timeoutMs: 3000 })).db || {}; } catch (_) { db = {}; }
  }
  if (!url || !db.port || !db.name) return null;
  let host = db.host; if (!host) { try { host = new URL(url).hostname; } catch (_) { return null; } }
  return { host, port: db.port, name: db.name };
}
const quote = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const connString = (db) => `host=${quote(db.host)} port=${Number(db.port)} dbname=${quote(db.name)} user=${quote(C.replUser)} password=${quote(cluster.replPassword())} connect_timeout=5`;

// ------------------------------------------------------------------------------------------------------------------
// subscriptions
// ------------------------------------------------------------------------------------------------------------------
async function createSub(name, db, { copy, enabled = true, slot }) {
  await alignSchema(db);                                     // same columns first, or the copy stops
  const c = await pool.connect();   // CREATE SUBSCRIPTION cannot run inside a transaction block
  try {
    await c.query(`CREATE SUBSCRIPTION ${name} CONNECTION '${connString(db).replace(/'/g, "''")}' PUBLICATION cms_pub WITH (origin = none, copy_data = ${copy ? 'true' : 'false'}, enabled = ${enabled ? 'true' : 'false'}, slot_name = '${slot}')`);
  } finally { c.release(); }
}
/**
 * The two databases do not always have the same columns (one was also used with another version of the software). PostgreSQL then refuses to copy
 * the table and the join repeats for ever. So before receiving from a CMS, every column its shared tables have and ours lack is added here.
 * Only ADDS columns (empty, optional): nothing is changed or removed.
 */
const alignedAt = new Map();
async function alignSchema(db) {
  const key = `${db.host}:${db.port}`;
  if (Date.now() - (alignedAt.get(key) || 0) < 60000) return;
  const COLS = `SELECT n.nspname || '.' || c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
                  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
                 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''`;
  const { Client } = require('pg');
  const c = new Client({ host: db.host, port: Number(db.port), database: db.name, user: C.replUser, password: cluster.replPassword(), connectionTimeoutMillis: 6000 });
  let theirs;
  try { await c.connect(); theirs = (await c.query(COLS)).rows; } finally { await c.end().catch(() => {}); }
  const shared = new Set((await pool.query(`SELECT t::regclass::text AS t FROM cms_shared_tables() t`)).rows.map((r) => `public.${r.t.replace(/^public\./, '')}`));
  const mine = new Set((await pool.query(COLS)).rows.map((r) => `${r.tbl}.${r.col}`));
  const q = (name) => `"${name.replace(/"/g, '""')}"`;
  for (const x of theirs) {
    if (!shared.has(x.tbl) || mine.has(`${x.tbl}.${x.col}`)) continue;
    await pool.query(`ALTER TABLE public.${q(x.tbl.slice(7))} ADD COLUMN IF NOT EXISTS ${q(x.col)} ${x.type}`);
    await cluster.event('join', null, `added the column ${x.tbl.slice(7)}.${x.col}, which the other CMS has and this one did not`);
    console.warn(`cluster: added missing column ${x.tbl}.${x.col} (${x.type})`);
  }
  alignedAt.set(key, Date.now());
}

async function dropSub(name) {
  const c = await pool.connect();
  try {
    try { await c.query(`DROP SUBSCRIPTION IF EXISTS ${name}`); } catch (_) {
      // the other CMS cannot be reached to remove its slot: drop ours, the slot there is removed when that CMS sees it unused
      await c.query(`ALTER SUBSCRIPTION ${name} DISABLE`).catch(() => {});
      await c.query(`ALTER SUBSCRIPTION ${name} SET (slot_name = NONE)`).catch(() => {});
      await c.query(`DROP SUBSCRIPTION IF EXISTS ${name}`);
    }
  } finally { c.release(); }
}
async function mySubs() {
  return (await pool.query(`SELECT s.subname, s.subenabled, st.pid, COALESCE(ss.apply_error_count, 0) + COALESCE(ss.sync_error_count, 0) AS errors
                              FROM pg_subscription s LEFT JOIN pg_stat_subscription st ON st.subid = s.oid AND st.relid IS NULL
                              LEFT JOIN pg_stat_subscription_stats ss ON ss.subid = s.oid`)).rows;
}

// ------------------------------------------------------------------------------------------------------------------
// answers other CMS ask this one (routes/cluster.js)
// ------------------------------------------------------------------------------------------------------------------
/** "Has a worker of yours got everything node `origin` had written up to the moment you ask?" - the latest position I have received from it. */
async function appliedFrom(originNo) {
  const r = (await pool.query(`SELECT COALESCE(st.latest_end_lsn, st.received_lsn)::text AS lsn FROM pg_subscription s LEFT JOIN pg_stat_subscription st ON st.subid = s.oid AND st.relid IS NULL WHERE s.subname = $1`, [`cms_sub_n${Number(originNo)}`])).rows[0];
  return r ? { lsn: r.lsn } : { none: true };
}
const walLsn = async () => ({ lsn: (await pool.query(`SELECT pg_current_wal_lsn()::text AS lsn`)).rows[0].lsn });
/** Do I receive the changes of node `fromNo` (is there a running subscription to it)? */
async function meshStatus(fromNo) {
  const r = (await mySubs()).find((s) => s.subname === `cms_sub_n${Number(fromNo)}`);
  return { subscribed: !!r, streaming: !!(r && r.subenabled && r.pid) };
}
const nudge = () => { setTimeout(() => tick().catch(() => {}), 50).unref(); };

// ------------------------------------------------------------------------------------------------------------------
// the mesh: one subscription to every other CMS
// ------------------------------------------------------------------------------------------------------------------
/** Is the other CMS publishing its changes yet? */
async function publishes(db) {
  const { Client } = require('pg');
  const c = new Client({ host: db.host, port: Number(db.port), database: db.name, user: C.replUser, password: cluster.replPassword(), connectionTimeoutMillis: 6000 });
  try { await c.connect(); return !!(await c.query(`SELECT 1 FROM pg_publication WHERE pubname = 'cms_pub'`)).rowCount; }
  catch (_) { return false; } finally { await c.end().catch(() => {}); }
}

/** Has the other CMS lost the read position of our subscription (its database was rebuilt)? */
async function slotGone(db, slot) {
  const { Client } = require('pg');
  const c = new Client({ host: db.host, port: Number(db.port), database: db.name, user: C.replUser, password: cluster.replPassword(), connectionTimeoutMillis: 6000 });
  try {
    await c.connect();
    if (!(await c.query(`SELECT 1 FROM pg_publication WHERE pubname = 'cms_pub'`)).rowCount) return false;
    return !(await c.query('SELECT 1 FROM pg_replication_slots WHERE slot_name = $1', [slot])).rowCount;
  }
  catch (_) { return false; } finally { await c.end().catch(() => {}); }
}

async function ensureMesh(me) {
  const registry = (await cluster.nodes({ withRemoved: true })).filter((n) => n.node_uuid !== me.node_uuid);
  const live = registry.filter((n) => !n.removed_at);
  const subs = await mySubs();
  const rows = await directoryRows();
  let made = 0; let waiting = 0;
  for (const n of live) {
    const name = `cms_sub_n${n.node_no}`;
    const have = subs.find((s) => s.subname === name);
    if (have) {
      if (!have.subenabled) await pool.query(`ALTER SUBSCRIPTION ${name} ENABLE`).catch(() => {});
      const at = await peerDb(n, rows);
      if (at && !have.pid && Number(have.errors) > 0 && await slotGone(at, `${name}_${me.node_no}`)) {
        await dropSub(name).catch((e) => console.warn('cluster:', e.message));   // made again on the next round
        await cluster.event('replication', n.node_no, `the link to ${n.name} was broken (its database was rebuilt): making it again`);
        continue;
      }
      if (at) await alignSchema(at).catch((e) => console.warn('cluster: column check:', e.message));
      await repoint(name, n, rows).catch((e) => console.warn('cluster:', e.message));
      continue;
    }
    const db = await peerDb(n, rows);
    if (!db) { waiting++; continue; }                       // not heard yet (or its address unknown): tried again next round
    if (!(await publishes(db))) { waiting++; continue; }
    try {
      // no initial copy: that CMS and this one already hold the same data (a joining CMS copies once, through the hand-off in join())
      await createSub(name, db, { copy: false, slot: `${name}_${me.node_no}` });
      made++;
      await cluster.event('replication', n.node_no, `${me.name || 'this CMS'} now receives the data of ${n.name}`);
    } catch (e) { waiting++; await warnOnce(`sub-${n.node_no}-${e.message.slice(0, 40)}`, 'error', `could not connect to the database of ${n.name}: ${e.message}`); }
  }
  // a CMS that was removed (or is not in the registry any more): stop receiving from it, free its slot
  for (const s of subs) {
    const m = /^cms_sub_n(\d+)$/.exec(s.subname); if (!m) continue;
    const row = registry.find((n) => n.node_no === Number(m[1]));
    if (!row || row.removed_at) { await dropSub(s.subname).catch(() => {}); await cluster.event('replication', Number(m[1]), `stopped receiving from node ${m[1]} (removed)`); }
  }
  return { made, waiting, total: live.length };
}

// ------------------------------------------------------------------------------------------------------------------
// found a cluster / join one
// ------------------------------------------------------------------------------------------------------------------
async function sharedTables() { return (await pool.query(`SELECT t FROM cms_shared_tables() t`)).rows.map((r) => r.t); }

/**
 * A CMS that joins is replaced by the cluster's data, so what it holds (its set-up: accounts, zones, posts ...) is kept aside first and put back if the
 * join does not finish. Without this a failed join would leave the CMS with NO accounts at all (nobody could sign in).
 */
const PROTECTED = new Set(['public.audit_log', 'public.evidence_custody', 'public.evidence_flag', 'public.delivered_footage']);
async function backupLocal() {
  // copies left by an unfinished join are written to a file before they are replaced
  const left = (await pool.query(`SELECT c.relname AS bak, obj_description(c.oid, 'pg_class') AS tbl FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\\_join\\_bak\\_%'`)).rows;
  if (left.length) {
    const out = path.join(path.dirname(setupFile()), `backup-before-join-left-${Date.now()}.jsonl`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    for (const x of left) {
      const { rows } = await pool.query(`SELECT row_to_json(x)::text AS j FROM ${x.bak} x`);
      if (rows.length) fs.appendFileSync(out, rows.map((r) => `{"table":${JSON.stringify(x.tbl)},"row":${r.j}}\n`).join(''), { mode: 0o600 });
    }
  }
  await dropBackups();
  const tables = await sharedTables(); let i = 0;
  for (const t of tables) {
    if (!PROTECTED.has(t) && !Number((await pool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)) continue;
    i++; await pool.query(`CREATE TABLE cms_join_bak_${i} AS TABLE ${t}`);
    await pool.query(`COMMENT ON TABLE cms_join_bak_${i} IS '${t}'`);
  }
}
async function dropBackups() {
  const r = (await pool.query(`SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'cms\_join\_bak\_%'`)).rows;
  for (const x of r) await pool.query(`DROP TABLE IF EXISTS ${x.relname}`);
}
const columnsOf = async (table) => (await pool.query(`SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS c FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`, [table])).rows[0].c;

/**
 * After a join: put this CMS's own records into the shared data, so nothing has to be given up. Two CMS that ran apart both number their records
 * from 1, so a number that is taken by ANOTHER record is replaced by a free one (in this node's own range) and everything pointing at it follows.
 * A record that is there already (matched by what it is, not by its number) is not added twice. A file copy was written before the join.
 */
const REFS = {                                     // column -> what it points at
  nvr_id: 'nvr_unit', zone_id: 'zone', current_zone_id: 'zone', camera_id: 'camera', post_id: 'rpf_post', assigned_post_id: 'rpf_post',
  alert_id: 'alert', alert_delivery_id: 'alert_delivery', escalated_from: 'alert_delivery', incident_id: 'incident', train_request_id: 'train_request',
  video_request_id: 'video_request', request_id: 'video_request', footage_id: 'delivered_footage', flag_id: 'evidence_flag', segment_id: 'video_segment',
  actor_id: 'users', user_id: 'users', ack_by: 'users', forwarded_by: 'users', changed_by: 'users', operator_id: 'users', requested_by: 'users',
  closed_by: 'users', raised_by: 'users', ext_decided_by: 'users', ext_requested_by: 'users', flagged_by: 'users', released_by: 'users',
  created_by: 'users', read_by: 'users', updated_by: 'users',
};
const ORDER = ['zone', 'users', 'rpf_post', 'nvr_unit', 'camera', 'alert', 'alert_delivery', 'incident', 'train_request', 'video_request', 'delivered_footage', 'evidence_flag', 'video_segment'];
const SAME = {                                     // when is a record of the shared data (l) the same one as mine (b)
  zone: 'l.name = b.name', users: 'l.username = b.username', rpf_post: 'l.zone_id = b.zone_id AND lower(l.name) = lower(b.name)',
  nvr_unit: 'l.cert_fingerprint = b.cert_fingerprint', camera: 'l.nvr_id = b.nvr_id AND l.mnvr_camera_id = b.mnvr_camera_id',
  alert: 'l.nvr_id = b.nvr_id AND l.nvr_event_id = b.nvr_event_id',
};
// set-up is merged by name (mergeSetup); history lists and notices point at things in free text and stay in the file copy
const NOT_COPIED = new Set(['cms_node', 'users', 'zone', 'rpf_post', 'notification', 'notification_delivery', 'console_notice']);

/** M-NVRs one by one, each keeping the id it already had (the database would otherwise make a new one). */
async function insertUnits(x, sql) {
  let added = 0;
  for (const r of (await pool.query(`SELECT ctid::text AS id, mnvr_uid, mnvr_uid_origin_at AS at FROM ${x.bak}`)).rows) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('cms.preassigned_mnvr_uid', $1, true), set_config('cms.preassigned_mnvr_origin', $2, true)`, [r.mnvr_uid || '', r.at ? new Date(r.at).toISOString() : '']);
      added += (await c.query(`${sql} WHERE s.ctid = $1::tid ON CONFLICT DO NOTHING`, [r.id])).rowCount;
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); console.warn('cluster: M-NVR not added:', e.message); } finally { c.release(); }
  }
  return added;
}

async function mergeRecords(nodeNo) {
  const baks = (await pool.query(`SELECT c.relname AS bak, obj_description(c.oid, 'pg_class') AS tbl FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\\_join\\_bak\\_%'`)).rows;
  const tables = new Map();
  for (const x of baks) { const name = x.tbl.replace(/^public\./, ''); tables.set(name, { name, bak: x.bak, cols: (await columnsOf(x.tbl)).split(', ') }); }
  if (!tables.size) return;
  const free = nodeNo * 1000000000 + 500000000;                 // half way into this node's range: its own counters do not get there
  await pool.query('DROP TABLE IF EXISTS cms_join_map');
  await pool.query('CREATE TABLE cms_join_map (t text, old bigint, new bigint)');
  const names = ORDER.concat([...tables.keys()].filter((n) => !ORDER.includes(n)));
  for (const name of names) {
    const x = tables.get(name);
    if (!x || !x.cols.includes('id')) continue;
    const stamp = ['created_at', 'raised_at', 'requested_at', 'flagged_at', 'event_time', 'recorded_at', 'delivered_at', 'changed_at', 'at'].find((c) => x.cols.includes(c));
    const same = SAME[name] || (stamp ? `l.id = b.id AND l.${stamp} IS NOT DISTINCT FROM b.${stamp}` : 'l.id = b.id AND to_jsonb(l) = to_jsonb(b)');
    await pool.query(`INSERT INTO cms_join_map SELECT DISTINCT ON (b.id) '${name}', b.id, l.id FROM ${x.bak} b JOIN public.${name} l ON ${same} WHERE l.id <> b.id ORDER BY b.id, l.id`);
    await pool.query(`INSERT INTO cms_join_map SELECT '${name}', b.id, ${free} + b.id FROM ${x.bak} b
                       WHERE b.id < 1000000000 AND EXISTS (SELECT 1 FROM public.${name} l WHERE l.id = b.id) AND NOT EXISTS (SELECT 1 FROM public.${name} l WHERE ${same})`);
    await pool.query(`UPDATE ${x.bak} b SET id = m.new FROM cms_join_map m WHERE m.t = '${name}' AND b.id = m.old`);
    for (const y of tables.values()) {
      for (const col of y.cols) {
        if (REFS[col] === name) await pool.query(`UPDATE ${y.bak} b SET ${col} = m.new FROM cms_join_map m WHERE m.t = '${name}' AND b.${col} = m.old`);
      }
    }
  }
  let added = 0;
  let todo = names.map((n) => tables.get(n)).filter((x) => x && !NOT_COPIED.has(x.name));
  for (let pass = 0; pass < 6 && todo.length; pass++) {         // a record can only go in after the one it belongs to
    const left = [];
    for (const x of todo) {
      const list = x.cols.join(', ');
      const sql = `INSERT INTO public.${x.name} (${list}) OVERRIDING SYSTEM VALUE SELECT ${list} FROM ${x.bak} s`;
      if (x.name === 'nvr_unit') { added += await insertUnits(x, sql); continue; }
      try { added += (await pool.query(`${sql} ON CONFLICT DO NOTHING`)).rowCount; continue; } catch (_) { /* one by one below */ }
      let failed = 0; let why = '';
      for (const r of (await pool.query(`SELECT ctid::text AS id FROM ${x.bak}`)).rows) {
        try { added += (await pool.query(`${sql} WHERE s.ctid = $1::tid ON CONFLICT DO NOTHING`, [r.id])).rowCount; } catch (e) { failed++; why = e.message; }
      }
      if (failed) { left.push(x); if (pass === 5) console.warn(`cluster: ${failed} record(s) of ${x.name} not added: ${why}`); }
    }
    todo = left;
  }
  await pool.query('DROP TABLE IF EXISTS cms_join_map');
  if (added) await cluster.event('join', null, `${added} record(s) this CMS had on its own were added to the shared data`);
}

/** Put the kept-aside data back (tables that depend on each other are retried until all are in). */
async function restoreLocal() {
  let todo = (await pool.query(`SELECT c.relname AS bak, obj_description(c.oid, 'pg_class') AS tbl FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\_join\_bak\_%'`)).rows;
  for (let pass = 0; pass < 10 && todo.length; pass++) {
    const left = [];
    for (const x of todo) { try { const cols = await columnsOf(x.tbl); await pool.query(`INSERT INTO ${x.tbl} (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM ${x.bak}`); } catch (_) { left.push(x); } }
    if (left.length === todo.length) break;
    todo = left;
  }
  if (!todo.length) await dropBackups();
  return todo.length === 0;
}

// ------------------------------------------------------------------------------------------------------------------
// the set-up this CMS had before it joined (zones, posts, accounts) is added to the cluster's, so nothing registered here is lost
// ------------------------------------------------------------------------------------------------------------------
const setupFile = () => path.resolve(process.env.CLUSTER_SETUP_FILE || path.join(__dirname, '..', '..', '..', 'data', 'join-setup.json'));
async function saveSetup() {
  const file = setupFile();
  const data = {
    zones: (await pool.query(`SELECT name FROM zone`)).rows,
    posts: (await pool.query(`SELECT p.name, z.name AS zone, ST_Y(p.location::geometry) AS lat, ST_X(p.location::geometry) AS lon, p.active FROM rpf_post p JOIN zone z ON z.id = p.zone_id`)).rows,
    users: (await pool.query(`SELECT u.username, u.role, u.password_hash, u.status, z.name AS zone, p.name AS post, pz.name AS post_zone
                                FROM users u LEFT JOIN zone z ON z.id = u.zone_id LEFT JOIN rpf_post p ON p.id = u.post_id LEFT JOIN zone pz ON pz.id = p.zone_id
                               WHERE u.username <> 'system'`)).rows,
  };
  // a file left by an earlier, unfinished join (or by "start.sh join-cluster") is kept: its entries are added to these
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of ['zones', 'posts', 'users']) data[k] = data[k].concat(old[k] || []);
  } catch (_) { /* none */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}
async function mergeSetup() {
  let data; try { data = JSON.parse(fs.readFileSync(setupFile(), 'utf8')); } catch (_) { return; }
  let posts = 0; let users = 0; let failed = 0;
  const zoneId = async (name) => (name ? ((await pool.query(`SELECT id FROM zone WHERE name = $1`, [name])).rows[0] || {}).id || null : null);
  const postId = async (zone, name) => (name ? ((await pool.query(`SELECT p.id FROM rpf_post p JOIN zone z ON z.id = p.zone_id WHERE z.name = $1 AND lower(p.name) = lower($2)`, [zone, name])).rows[0] || {}).id || null : null);
  for (const z of data.zones) await pool.query(`INSERT INTO zone (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [z.name]).catch(() => { failed++; });
  for (const p of data.posts) {
    try {
      if (await postId(p.zone, p.name)) continue;
      await pool.query(`INSERT INTO rpf_post (zone_id, name, location, active) VALUES ($1, $2, ST_SetSRID(ST_MakePoint($4, $3), 4326)::geography, $5)`, [await zoneId(p.zone), p.name, p.lat, p.lon, p.active]);
      posts++;
    } catch (e) { failed++; console.warn('cluster: post not carried over:', p.name, e.message); }
  }
  for (const u of data.users) {
    try {
      const r = await pool.query(`INSERT INTO users (zone_id, post_id, role, username, password_hash, status) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (username) DO NOTHING`,
        [await zoneId(u.zone), await postId(u.post_zone, u.post), u.role, u.username, u.password_hash, u.status]);
      users += r.rowCount;
    } catch (e) { failed++; console.warn('cluster: account not carried over:', u.username, e.message); }
  }
  if (posts || users) await cluster.event('join', null, `added this CMS's own ${posts} post(s) and ${users} account(s) to the cluster`);
  if (!failed) fs.unlinkSync(setupFile());
}

/**
 * Clean-up of this database (leaving a group, clearing before the copy) must never be passed on: a CMS that still reads from this one - also one
 * that is switched off now and comes back - would delete its own records too. Nothing is published while `work` runs.
 */
async function unpublished(work) {
  const has = (await pool.query(`SELECT 1 FROM pg_publication WHERE pubname = 'cms_pub'`)).rowCount;
  if (has) await pool.query(`ALTER PUBLICATION cms_pub SET (publish = '')`);
  try { return await work(); } finally { if (has) await pool.query(`ALTER PUBLICATION cms_pub SET (publish = 'insert, update, delete')`); }
}

/** Leave a cluster in which this CMS is alone, so that it can join the other one on the next round. */
async function leaveLoneCluster() {
  for (const s of await mySubs()) if (/^cms_sub_n\d+$/.test(s.subname)) await dropSub(s.subname).catch(() => {});
  await saveSetup();
  await unpublished(async () => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`DELETE FROM cms_cluster_config`);
    await c.query(`DELETE FROM cms_node`);
    await c.query(`DELETE FROM cms_peer_status`);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  });
  await cluster.self({ fresh: true });
}

/**
 * How strong a group is: the one holding the main CMS (first line of config/cms-peers.conf), then the larger one, then the one with more data,
 * then the lower id. Every CMS computes the same order, so two groups never both move.
 */
function stronger(a, b) {
  return (b.main - a.main) || (b.size - a.size) || (b.data - a.data) || String(a.id).localeCompare(String(b.id));
}

/** The strongest group among the CMS that answer (null = none). */
function bestGroup(rows) {
  const main = mainCms();
  const groups = new Map();
  for (const r of rows) {
    const id = r.cluster.cluster_id;
    const g = groups.get(id) || { id, size: 0, data: 0, main: 0, row: r };
    g.size++; g.data = Math.max(g.data, Number(r.cluster.data_score) || 0);
    if (main && !main.isMe) { try { if (new URL(r.url).hostname === main.host) { g.main = 1; g.row = r; } } catch (_) { /* no address */ } }
    groups.set(id, g);
  }
  return [...groups.values()].sort(stronger)[0] || null;
}

/**
 * CMS that see each other but are in different groups come together by themselves: the one that is alone in the weaker group joins the stronger
 * one. It stays the same CMS (same id, same database) and its own records are added to the shared data. True when this CMS left its group.
 */
async function reunite(me) {
  const main = mainCms();
  if (main && main.isMe) return false;                                        // the others come to the main CMS
  for (const n of await cluster.nodes()) if (n.node_uuid !== me.node_uuid && await cluster.isAlive(n.node_no)) return false;   // only a CMS alone in its group moves
  const others = (await directoryRows()).filter((r) => r.reachable && r.url && r.cluster && r.cluster.clustered && r.cluster.auto !== false && r.cluster.cluster_id !== me.cluster_id);
  // another CMS is in (or just joining) MY group: they come here, I do not leave at the same moment
  if ((await directoryRows()).some((r) => r.reachable && r.cluster && r.cluster.cluster_id === me.cluster_id)) return false;
  const best = bestGroup(others);
  if (!best) return false;
  const mine = { id: me.cluster_id, size: 1, data: await dataScore(), main: 0 };
  if (stronger(mine, best) < 0) return false;                                 // mine is the stronger one: the other CMS comes here
  await canUse(best.row, best.row.url);                                       // nothing changes until that database can be read
  await leaveLoneCluster();
  await cluster.event('join', null, `joining ${best.row.name || best.row.cms_uid}`);
  return true;
}

/**
 * An address of another CMS that changed (DHCP, another network card): point the running subscription at the current one. The stored connection
 * cannot be read without superuser rights, so it is set once after a start and then whenever the address heard changes.
 */
const linkedTo = new Map();
async function repoint(name, node, rows) {
  const d = rows.find((r) => r.cms_uuid && String(r.cms_uuid) === String(node.node_uuid));
  if (!d || !d.reachable) return;                       // only an address that answers right now
  const db = await peerDb(node, rows);
  if (!db) return;
  const conn = connString(db);
  if (linkedTo.get(name) === conn) return;
  await pool.query(`ALTER SUBSCRIPTION ${name} CONNECTION '${conn.replace(/'/g, "''")}'`);
  linkedTo.set(name, conn);
}

/** Can this CMS really use the database of the seed? Checked BEFORE anything of this CMS is touched. */
async function preflight(seedDb, seedName) {
  const { Client } = require('pg');
  const c = new Client({ host: seedDb.host, port: Number(seedDb.port), database: seedDb.name, user: C.replUser, password: cluster.replPassword(), connectionTimeoutMillis: 6000 });
  try {
    await c.connect();
    const w = (await c.query('SHOW wal_level')).rows[0].wal_level;
    if (w !== 'logical') throw new Error(`PostgreSQL there has wal_level=${w}. Run  bash start.sh  on that PC (it sets logical and restarts PostgreSQL once)`);
    if (!(await c.query(`SELECT 1 FROM pg_publication WHERE pubname = 'cms_pub'`)).rowCount) throw new Error('that CMS has not prepared its database yet: run  bash start.sh  on that PC with this version');
  } catch (e) {
    const hint = /pg_hba|no pg_hba/i.test(e.message) ? ' - run  bash start.sh  on that PC: it opens its database for the other CMS' : /password authentication/i.test(e.message) ? ' - CMS_CLUSTER_KEY differs between the two PCs (it must be identical), or that PC was not started with this version' : /ECONNREFUSED|timeout|EHOSTUNREACH|ENOTFOUND/i.test(e.message) ? ' - the database port is blocked or the address is wrong (check the firewall of that PC)' : '';
    throw Object.assign(new Error(`cannot use the database of ${seedName} (${seedDb.host}:${seedDb.port}): ${e.message}${hint}`), { preflight: true });
  } finally { await c.end().catch(() => {}); }
}

/** Empty every shared table of a CMS that is joining (it is replaced by the cluster's data). Allowed for the protected evidence tables only in state 'joining'. */
async function truncateShared() {
  const tables = await sharedTables();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('cms.allow_truncate', 'on', true)`);
    await c.query(`TRUNCATE ${tables.join(', ')} CASCADE`);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

async function abortJoin(why) {
  for (const s of await mySubs()) if (/^cms_sub_n\d+$/.test(s.subname)) await dropSub(s.subname).catch(() => {});
  await unpublished(truncateShared).catch(() => {});
  await pool.query(`DELETE FROM cms_cluster_config`);
  const back = await unpublished(restoreLocal).catch(() => false);                   // this CMS's own accounts, zones, posts ... come back
  await cluster.self({ fresh: true });
  joiningState = false;
  await cluster.event('join', null, `a join that did not finish was cleaned up (${why}); this CMS's own set-up ${back ? 'is back' : 'could not be fully restored'}; it tries again`);
}

const STALL_MS = 3 * 60000;
// a failed join is not repeated at once: every attempt clears and refills the database, which signs people out and floods the screens
let joinFails = 0; let joinNotBefore = 0; let joinError = '';
const RETRY_MIN = [5, 30]; const MAX_TRIES = RETRY_MIN.length + 1;

async function waitSynced(subname, deadline) {
  let least = Infinity; let movedAt = Date.now();
  for (;;) {
    const r = (await pool.query(`SELECT count(*) FILTER (WHERE r.srsubstate <> 'r')::int AS pending, count(*)::int AS total,
                                        (SELECT COALESCE(ss.apply_error_count, 0) + COALESCE(ss.sync_error_count, 0) FROM pg_stat_subscription_stats ss WHERE ss.subid = s.oid) AS errors
                                   FROM pg_subscription s LEFT JOIN pg_subscription_rel r ON r.srsubid = s.oid WHERE s.subname = $1 GROUP BY s.oid`, [subname])).rows[0];
    if (r && r.total > 0 && r.pending === 0) return r.total;
    if (r && r.pending < least) { least = r.pending; movedAt = Date.now(); }
    if (r && Number(r.errors) > 0 && Date.now() - movedAt > STALL_MS) throw new Error(`the initial copy cannot finish (${r.pending} of ${r.total} tables fail, ${r.errors} errors). The reason is in the PostgreSQL log of this PC:  sudo grep -A3 ERROR /var/log/postgresql/*.log | tail -40`);
    if (Date.now() > deadline) throw new Error('the initial copy did not finish in time');
    await sleep(1500);
  }
}

async function foundCluster() {
  const id = await D().identity();
  await cluster.createCluster({ name: id.name || id.cms_uid, location: id.location, url: D().ownUrl() });
  await cluster.init();
  await cluster.event('create', 1, `${id.name || id.cms_uid} (${id.cms_uid}) founded the cluster`);
  setStatus('ready', null);
}

/**
 * The database rules a join depends on are installed by the program itself, at start and before every join, so they do not depend on start.sh
 * having applied the migrations (both files are safe to run again and again).
 */
async function installJoinRules() {
  for (const name of ['019_rejoin_id_space.sql', '020_join_with_records.sql', '021_custody_chain_per_cms.sql']) {
    const sql = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'sql', 'migrations', name), 'utf8');
    try { await pool.query(sql); } catch (e) { throw new Error(`the database rule ${name} could not be installed (${e.message})`); }
  }
}

async function joinCluster(seedRow) {
  if (joinFails >= MAX_TRIES) { setStatus('standalone', `stopped after ${joinFails} failed attempts: ${joinError}. After fixing it press "Add CMS" on the main CMS, or restart this one.`); return; }
  if (Date.now() < joinNotBefore) { setStatus('waiting', `the last attempt failed: ${joinError}. Next attempt in ${Math.ceil((joinNotBefore - Date.now()) / 60000)} min`); return; }
  const id = await D().identity();
  const deadline = Date.now() + C.joinTimeoutS * 1000;
  joiningNow = true;
  try {
    setStatus('joining', `joining the cluster through ${seedRow.name || seedRow.cms_uid}`);
    await installJoinRules();                                  // before anything is touched
    // 0. can this CMS use the database of the seed at all? (nothing is changed, no node number is taken, until it can)
    const preDb = await peerDb({ node_uuid: seedRow.cms_uuid, url: seedRow.url }, [seedRow]);
    if (!preDb) throw Object.assign(new Error(`the database address of ${seedRow.name || seedRow.cms_uid} is not known yet`), { preflight: true });
    await preflight(preDb, seedRow.name || seedRow.cms_uid);
    // 1. a node number from the cluster
    const j = await callSigned(seedRow.url, 'POST', '/cluster/internal/join', { body: { name: id.name || id.cms_uid, location: id.location || null, url: D().ownUrl(), node_uuid: id.cms_uuid, db: cluster.dbEndpoint() } });
    const seedDb = (j.seed && j.seed.db && j.seed.db.port ? { host: j.seed.db.host || new URL(seedRow.url).hostname, port: j.seed.db.port, name: j.seed.db.name } : null) || await peerDb({ node_uuid: j.seed.node_uuid, url: seedRow.url });
    if (!seedDb) throw new Error('the database address of the seed CMS is not known');
    const info = await callSigned(seedRow.url, 'GET', '/cluster/internal/info').catch(() => ({}));
    // 2. this database becomes a member: own node number, own range of record numbers, room for the older alerts / GPS
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(`DELETE FROM cms_cluster_config`);
      await tx.query(`INSERT INTO cms_cluster_config (id, cluster_id, node_uuid, node_no, state) VALUES (1, $1, $2, $3, 'joining')`, [j.cluster_id, id.cms_uuid, j.node_no]);
      await tx.query(`SELECT cms_assign_id_space($1)`, [j.node_no]);
      await tx.query('COMMIT');
    } catch (e) { await tx.query('ROLLBACK').catch(() => {}); throw e; } finally { tx.release(); }
    joiningState = true; await cluster.self({ fresh: true });
    const first = [info.alert_first, info.gps_first].filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b)[0] || new Date();
    await pool.query(`SELECT ensure_partitions_between($1::date, (now() + interval '4 months')::date)`, [first.toISOString().slice(0, 10)]);
    // what this CMS held before is kept aside, the cluster's data is copied in, then its own records are added back (mergeRecords)
    if (await workScore()) await cluster.event('join', j.node_no, `the records of this CMS were also saved to ${await exportRecords()}`);
    await saveSetup();
    await backupLocal();
    await unpublished(truncateShared);
    await pool.query(`SELECT cms_refresh_publication()`); await pool.query(`SELECT cms_enable_live_triggers()`); await pool.query(`SELECT cms_install_idempotent_apply()`);
    await cluster.event('join', j.node_no, `${id.name || id.cms_uid} is joining the cluster as node ${j.node_no}: copying the data`);

    // 3. a slot on every OTHER CMS first (disabled for now) ...
    setStatus('joining', `step 3/5: making a slot on ${j.nodes.length - 2} other CMS`);
    const rows = await directoryRows();
    const others = j.nodes.filter((n) => n.node_no !== j.node_no && n.node_uuid !== j.seed.node_uuid);
    const made = [];
    for (const n of others) {
      const db = await peerDb(n, rows);
      if (!db) { await cluster.event('join', n.node_no, `${n.name} cannot be reached now: it links to ${id.name || id.cms_uid} when it is back or when it joins`); continue; }
      await createSub(`cms_sub_n${n.node_no}`, db, { copy: false, enabled: false, slot: `cms_sub_n${n.node_no}_${j.node_no}` });
      made.push({ n });
    }
    setStatus('joining', 'step 3/5: waiting for the seed to receive what the other CMS had written');
    // ... then wait until the seed has received everything each of them had written when the slots were made ...
    for (const m of made) {
      const { lsn } = await callSigned(m.n.url, 'GET', '/cluster/internal/wal-lsn');
      for (;;) {
        const st = await callSigned(seedRow.url, 'GET', '/cluster/internal/applied', { query: { origin: String(m.n.node_no) } }).catch(() => null);
        if (st && st.none) break;                                                    // the seed has no link to that CMS at all: nothing to wait for
        if (st && st.lsn && (await pool.query(`SELECT $1::pg_lsn >= $2::pg_lsn AS ok`, [st.lsn, lsn])).rows[0].ok) break;
        if (Date.now() > deadline) throw new Error(`the seed did not catch up with node ${m.n.node_no} in time`);
        await sleep(500);
      }
    }
    setStatus('joining', 'step 4/5: copying the data from the seed');
    // ... copy everything from the seed ...
    await createSub(`cms_sub_n${j.seed.node_no}`, seedDb, { copy: true, slot: `cms_sub_n${j.seed.node_no}_${j.node_no}` });
    const n = await waitSynced(`cms_sub_n${j.seed.node_no}`, deadline);
    await cluster.event('join', j.node_no, `copied ${n} tables from ${seedRow.name || seedRow.cms_uid}`);
    // ... and only now read what the other CMS have written since their slots were made
    for (const m of made) await pool.query(`ALTER SUBSCRIPTION cms_sub_n${m.n.node_no} ENABLE`);

    setStatus('joining', 'step 5/5: waiting for every CMS to link to this one');
    // 4. every CMS reads this one too - the new CMS takes work only when all of them do
    const pending = new Map(j.nodes.filter((x) => x.node_no !== j.node_no).map((x) => [x.node_no, x]));
    while (pending.size) {
      for (const [no, x] of [...pending]) {
        if (!x.url || !(await cluster.isAlive(no).catch(() => false))) { pending.delete(no); continue; }   // a CMS that is down links to this one when it is back
        try { await callSigned(x.url, 'POST', '/cluster/internal/nudge', { body: {}, timeoutMs: 4000 }); } catch (_) { /* asked again below */ }
        try { const st = await callSigned(x.url, 'GET', '/cluster/internal/mesh-status', { query: { from: String(j.node_no) }, timeoutMs: 4000 }); if (st.streaming) pending.delete(no); } catch (_) { /* later */ }
      }
      if (!pending.size) break;
      if (Date.now() > deadline) throw new Error(`CMS ${[...pending.keys()].join(', ')} did not link to this one in time`);
      await sleep(2000);
    }
    // 5. member
    await pool.query(`UPDATE cms_cluster_config SET state = 'ready' WHERE id = 1`);
    joiningState = false; await cluster.self({ fresh: true });
    await cluster.init();
    await pool.query(`SELECT cms_assign_id_space($1)`, [j.node_no]);
    await mergeSetup().catch((e) => console.warn('cluster: set-up not carried over:', e.message));
    await mergeRecords(j.node_no).catch((e) => console.warn('cluster: own records not carried over:', e.message));
    await pool.query(`SELECT cms_assign_id_space($1)`, [j.node_no]);
    joinFails = 0; joinNotBefore = 0;      // count on after everything that is here now
    await dropBackups().catch(() => {});
    await cluster.event('join', j.node_no, `${id.name || id.cms_uid} joined the cluster as node ${j.node_no} and is ready`);
    setStatus('ready', null);
    await callSigned(seedRow.url, 'POST', '/cluster/internal/join-done', { body: { node_uuid: id.cms_uuid }, timeoutMs: 4000 }).catch(() => {});
  } catch (e) {
    const waiting = e.status === 503 || e.preflight;                       // another CMS is joining: this one waits its turn
    setStatus(waiting ? 'waiting' : 'joining', waiting ? e.message.replace(/^HTTP 503 /, '').replace(/^\{"error":"|"\}$/g, '') : `the join did not finish: ${e.message} - trying again`);
    if (!waiting || e.preflight) console.warn('cluster join:', e.message);
    if (!waiting && joiningState) {                                        // data was touched: wait before touching it again
      joinError = e.message; joinFails++; joinNotBefore = Date.now() + (RETRY_MIN[joinFails - 1] || 0) * 60000;
      setStatus('joining', `the join did not finish: ${e.message}. ${joinFails < MAX_TRIES ? `Next attempt in ${RETRY_MIN[joinFails - 1]} min` : 'No further attempts until "Add CMS" is pressed on the main CMS'}`);
    }
    if (joiningState) { try { await abortJoin(e.message); } catch (e2) { console.warn('cluster join cleanup:', e2.message); } }
    await callSigned(seedRow.url, 'POST', '/cluster/internal/join-done', { body: { node_uuid: id.cms_uuid }, timeoutMs: 4000 }).catch(() => {});
  } finally { joiningNow = false; }
}

// ------------------------------------------------------------------------------------------------------------------
// one round
// ------------------------------------------------------------------------------------------------------------------
async function decide() {
  const prep = await prepared();
  if (!prep.ok) { setStatus('standalone', prep.reason); return; }
  const id = await D().identity();
  const rows = (await directoryRows()).filter((r) => r.reachable && r.url);
  const clustered = rows.filter((r) => r.cluster && r.cluster.clustered && r.cluster.auto !== false);
  const mine = await publicState();
  if (clustered.length) {
    const best = bestGroup(clustered);
    const seeds = clustered.filter((r) => r.cluster.cluster_id === best.id && r.cluster.state === 'ready').sort((a, b) => a.cluster.node_no - b.cluster.node_no);
    if (!seeds.length) { setStatus('waiting', 'the cluster is busy (a CMS is joining): waiting'); return; }
    if (seeds[0].version && seeds[0].version !== config.version) { setStatus('waiting', `waiting: the cluster runs version ${seeds[0].version}, this CMS ${config.version} - they must be the same`); return; }
    return joinCluster(seeds[0]);
  }
  // with a list of CMS, only the main one starts the shared data: the others wait for it, so two separate groups cannot come into being
  const main = mainCms();
  if (main && !main.isMe) { setStatus('waiting', `waiting for the main CMS ${main.host} (first line of config/cms-peers.conf): run  bash start.sh check-peers`); return; }
  if (main) { setStatus('founding', 'founding the cluster (this is the main CMS)'); await foundCluster(); return; }
  // nobody is in a cluster: the CMS that holds data founds it (else the lowest id); everybody computes the same answer
  const cands = [{ cms_uid: id.cms_uid, score: mine.data_score }].concat(rows.filter((r) => r.cluster && r.cluster.auto !== false).map((r) => ({ cms_uid: r.cms_uid, score: Number(r.cluster.data_score) || 0 })));
  cands.sort((a, b) => (b.score - a.score) || a.cms_uid.localeCompare(b.cms_uid));
  if (cands[0].cms_uid === id.cms_uid) { setStatus('founding', 'founding the cluster'); await foundCluster(); return; }
  setStatus('waiting', `waiting for ${cands[0].cms_uid} to found the cluster`);
}

// ------------------------------------------------------------------------------------------------------------------
// "Add CMS" (services/addCms.js): this CMS was asked to take over another CMS's shared data
// ------------------------------------------------------------------------------------------------------------------
const adoptFile = () => path.join(path.dirname(setupFile()), 'cms-adopt.json');
const adoptTarget = () => { try { return JSON.parse(fs.readFileSync(adoptFile(), 'utf8')).url || null; } catch (_) { return null; } };
function requestAdopt(url) {
  joinFails = 0; joinNotBefore = 0;                              // an administrator asked: try now
  fs.mkdirSync(path.dirname(adoptFile()), { recursive: true });
  fs.writeFileSync(adoptFile(), JSON.stringify({ url }));
  setTimeout(() => tick().catch(() => {}), 500).unref();
}
/** Can this CMS read the database of the CMS that sent this hello? Throws the reason when not. */
async function canUse(hello, url) {
  const db = await peerDb({ node_uuid: hello.cms_uuid, url }, [{ cms_uuid: hello.cms_uuid, url, reachable: true, cluster: hello.cluster }]);
  if (!db) throw new Error(`${hello.name || url} did not say where its database is`);
  await preflight(db, hello.name || url);
}
/** Every shared record of this CMS, one JSON line each, before they are replaced. */
async function exportRecords() {
  const out = path.join(path.dirname(setupFile()), `backup-before-join-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const t of await sharedTables()) {
    for (let off = 0; ; off += 2000) {
      const { rows } = await pool.query(`SELECT row_to_json(x)::text AS j FROM ${t} x OFFSET ${off} LIMIT 2000`);
      if (rows.length) fs.appendFileSync(out, rows.map((r) => `{"table":${JSON.stringify(t)},"row":${r.j}}\n`).join(''), { mode: 0o600 });
      if (rows.length < 2000) break;
    }
  }
  return out;
}
async function doAdopt(url) {
  setStatus('joining', `joining the shared data of ${url}`);
  const h = await D().lookup(url);
  const me = await cluster.self({ fresh: true });
  if (me && h.cluster && me.cluster_id === h.cluster.cluster_id) { fs.unlinkSync(adoptFile()); return; }
  if (!h.cluster || !h.cluster.clustered || h.cluster.state !== 'ready') { setStatus('waiting', `waiting for the CMS at ${url} to be ready`); return; }
  await canUse(h, url);                                                  // nothing is given up before this works
  if (me) await leaveLoneCluster();
  await joinCluster({ cms_uid: h.cms_uid, cms_uuid: h.cms_uuid, name: h.name, url, version: h.version, cluster: h.cluster, reachable: true });
  const now = await cluster.self({ fresh: true });
  if (now && now.state === 'ready' && now.cluster_id === h.cluster.cluster_id) fs.unlinkSync(adoptFile());
}

let setupRetried = false;
async function tick() {
  if (!C.auto || busy) return;
  busy = true;
  try {
    status.last_tick = Date.now();
    if (Date.now() - startedAt < C.startDelayS * 1000) { setStatus('starting', 'looking for the other CMS on the network'); return; }
    const me = await cluster.self({ fresh: true });
    joiningState = !!(me && me.state === 'joining');
  await installJoinRules().catch((e) => console.warn('CMS cluster:', e.message));
    if (me && me.state === 'joining' && !joiningNow) { await abortJoin('this CMS was restarted during a join'); return; }
    const addCms = require('./addCms');
    if (me && (await pool.query(`SELECT 1 FROM cms_node WHERE node_uuid = $1 AND removed_at IS NOT NULL`, [me.node_uuid])).rowCount) addCms.markSelfRemoved();
    if (addCms.selfRemoved()) {
      if (me) await leaveLoneCluster();
      setStatus('standalone', 'this CMS was removed from the group: use "Add CMS" on the main CMS to bring it back');
      return;
    }
    const adopt = adoptTarget();
    if (adopt && !joiningNow) { await doAdopt(adopt); return; }
    // a member that is missing from its own member list cannot work: it leaves cleanly and joins again (same id, same database)
    if (me && me.state === 'ready' && !setupRetried && fs.existsSync(setupFile())) {
      setupRetried = true;
      await mergeSetup().catch((e) => console.warn('cluster: set-up not carried over:', e.message));
    }
    if (me && !me.name && me.state === 'ready') { await cluster.event('join', me.node_no, 'this CMS was missing from the member list: joining again'); await leaveLoneCluster(); return; }
    if (me) {
      if (await reunite(me)) { setStatus('waiting', 'moving to the other cluster'); return; }
      const m = await ensureMesh(me);
      setStatus('ready', m.waiting ? `${m.waiting} CMS not linked yet (not heard / not reachable)` : null);
      return;
    }
    await decide();
  } catch (e) { setStatus('error', e.message); console.warn('cluster autopilot:', e.message); } finally { busy = false; }
}

async function start() {
  require('./addCms').restore();                                  // CMS added by address on the Cluster tab
  if (!C.auto) { console.log('CMS cluster: automatic data sharing is off (CMS_CLUSTER in config/control-room.conf)'); setStatus('off', 'automatic data sharing is off (CMS_CLUSTER=off)'); return; }
  const me = await cluster.self({ fresh: true }).catch(() => null);
  joiningState = !!(me && me.state === 'joining');
  timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS); timer.unref();
  setTimeout(() => tick().catch(() => {}), 1000).unref();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { BUILD, requestAdopt, canUse, workScore, foundCluster, callSigned, saveSetup, mergeSetup, reunite, backupLocal, restoreLocal, truncateShared, start, stop, tick, nudge, isJoining, publicState, statusInfo, prepared, appliedFrom, walLsn, meshStatus, ensureMesh };
