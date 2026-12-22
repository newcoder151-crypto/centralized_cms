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
async function publicState() {
  const me = await cluster.self();
  const score = await dataScore();
  return {
    clustered: !!me, cluster_id: me ? me.cluster_id : null, node_no: me ? me.node_no : null, state: me ? me.state : null,
    pristine: score === 0, data_score: score, auto: C.auto, db: cluster.dbEndpoint(), status: status.state, reason: status.reason,
  };
}
const statusInfo = () => ({ enabled: C.auto, state: status.state, reason: status.reason, since: status.since, last_tick: status.last_tick, joining: isJoining() });

// ------------------------------------------------------------------------------------------------------------------
// talking to other CMS before this one is in the cluster (signed with the key everybody shares)
// ------------------------------------------------------------------------------------------------------------------
const sigOf = (key, node, ts, method, p) => crypto.createHmac('sha256', key).update(`${node}.${ts}.${method.toUpperCase()}.${p}`).digest('hex');
async function callSigned(baseUrl, method, p, { body, query, timeoutMs = 15000 } = {}) {
  const id = await D().identity(); const key = cluster.secret(); const ts = Date.now();
  const headers = { 'X-Cluster-Node': id.cms_uuid, 'X-Cluster-Ts': String(ts), 'X-Cluster-Sig': sigOf(key, id.cms_uuid, ts, method, p) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(baseUrl.replace(/\/+$/, '') + p + (query ? `?${new URLSearchParams(query)}` : ''), { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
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
  const url = node.url || (d && d.url);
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
  const c = await pool.connect();   // CREATE SUBSCRIPTION cannot run inside a transaction block
  try {
    await c.query(`CREATE SUBSCRIPTION ${name} CONNECTION '${connString(db).replace(/'/g, "''")}' PUBLICATION cms_pub WITH (origin = none, copy_data = ${copy ? 'true' : 'false'}, enabled = ${enabled ? 'true' : 'false'}, slot_name = '${slot}')`);
  } finally { c.release(); }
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
async function ensureMesh(me) {
  const registry = (await cluster.nodes({ withRemoved: true })).filter((n) => n.node_uuid !== me.node_uuid);
  const live = registry.filter((n) => !n.removed_at);
  const subs = await mySubs();
  const rows = await directoryRows();
  let made = 0; let waiting = 0;
  for (const n of live) {
    const name = `cms_sub_n${n.node_no}`;
    const have = subs.find((s) => s.subname === name);
    if (have) { if (!have.subenabled) await pool.query(`ALTER SUBSCRIPTION ${name} ENABLE`).catch(() => {}); continue; }
    const db = await peerDb(n, rows);
    if (!db) { waiting++; continue; }                       // not heard yet (or its address unknown): tried again next round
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
async function backupLocal() {
  await dropBackups();
  const tables = await sharedTables(); let i = 0;
  for (const t of tables) {
    if (!Number((await pool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)) continue;
    i++; await pool.query(`CREATE TABLE cms_join_bak_${i} AS TABLE ${t}`);
    await pool.query(`COMMENT ON TABLE cms_join_bak_${i} IS '${t}'`);
  }
}
async function dropBackups() {
  const r = (await pool.query(`SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'cms\_join\_bak\_%'`)).rows;
  for (const x of r) await pool.query(`DROP TABLE IF EXISTS ${x.relname}`);
}
/** Put the kept-aside data back (tables that depend on each other are retried until all are in). */
async function restoreLocal() {
  let todo = (await pool.query(`SELECT c.relname AS bak, obj_description(c.oid, 'pg_class') AS tbl FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\_join\_bak\_%'`)).rows;
  for (let pass = 0; pass < 10 && todo.length; pass++) {
    const left = [];
    for (const x of todo) { try { await pool.query(`INSERT INTO ${x.tbl} SELECT * FROM ${x.bak}`); } catch (_) { left.push(x); } }
    if (left.length === todo.length) break;
    todo = left;
  }
  if (!todo.length) await dropBackups();
  return todo.length === 0;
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
  await truncateShared().catch(() => {});
  await pool.query(`DELETE FROM cms_cluster_config`);
  const back = await restoreLocal().catch(() => false);                   // this CMS's own accounts, zones, posts ... come back
  await cluster.self({ fresh: true });
  joiningState = false;
  await cluster.event('join', null, `a join that did not finish was cleaned up (${why}); this CMS's own set-up ${back ? 'is back' : 'could not be fully restored'}; it tries again`);
}

async function waitSynced(subname, deadline) {
  for (;;) {
    const r = (await pool.query(`SELECT count(*) FILTER (WHERE r.srsubstate <> 'r')::int AS pending, count(*)::int AS total,
                                        (SELECT COALESCE(ss.apply_error_count, 0) + COALESCE(ss.sync_error_count, 0) FROM pg_stat_subscription_stats ss WHERE ss.subid = s.oid) AS errors
                                   FROM pg_subscription s LEFT JOIN pg_subscription_rel r ON r.srsubid = s.oid WHERE s.subname = $1 GROUP BY s.oid`, [subname])).rows[0];
    if (r && r.total > 0 && r.pending === 0) return r.total;
    if (r && Number(r.errors) > 0) throw new Error('the initial copy stopped with an error (see the PostgreSQL log)');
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

async function joinCluster(seedRow) {
  const id = await D().identity();
  const deadline = Date.now() + C.joinTimeoutS * 1000;
  joiningNow = true;
  try {
    setStatus('joining', `joining the cluster through ${seedRow.name || seedRow.cms_uid}`);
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
    // what this CMS held before (set-up data only: a CMS with data of its own never gets here) is replaced by the cluster's - kept aside until the join is done
    await backupLocal();
    await truncateShared();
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
    await dropBackups().catch(() => {});
    joiningState = false; await cluster.self({ fresh: true });
    await cluster.init();
    await cluster.event('join', j.node_no, `${id.name || id.cms_uid} joined the cluster as node ${j.node_no} and is ready`);
    setStatus('ready', null);
    await callSigned(seedRow.url, 'POST', '/cluster/internal/join-done', { body: { node_uuid: id.cms_uuid }, timeoutMs: 4000 }).catch(() => {});
  } catch (e) {
    const waiting = e.status === 503 || e.preflight;                       // another CMS is joining: this one waits its turn
    setStatus(waiting ? 'waiting' : 'joining', waiting ? e.message.replace(/^HTTP 503 /, '').replace(/^\{"error":"|"\}$/g, '') : `the join did not finish: ${e.message} - trying again`);
    if (!waiting || e.preflight) console.warn('cluster join:', e.message);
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
    const groups = new Map();
    for (const r of clustered) { const g = groups.get(r.cluster.cluster_id) || []; g.push(r); groups.set(r.cluster.cluster_id, g); }
    if (groups.size > 1) await warnOnce('split', 'error', `${groups.size} separate clusters are visible (${[...groups.keys()].map((k) => String(k).slice(0, 8)).join(', ')}). They cannot be merged automatically: keep one and reinstall the CMS of the others.`);
    const best = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])))[0][1];
    const seeds = best.filter((r) => r.cluster.state === 'ready').sort((a, b) => a.cluster.node_no - b.cluster.node_no);
    if (!seeds.length) { setStatus('waiting', 'the cluster is busy (a CMS is joining): waiting'); return; }
    if (!mine.pristine) { setStatus('standalone', `this CMS holds data of its own (${mine.data_score} records), so it cannot be merged into the cluster of ${seeds[0].name || seeds[0].cms_uid} automatically`); await warnOnce('data', 'error', `${id.name || id.cms_uid} holds data of its own and was not merged into the running cluster. Start it with an empty database to let it join.`); return; }
    if (seeds[0].version && seeds[0].version !== config.version) { setStatus('waiting', `waiting: the cluster runs version ${seeds[0].version}, this CMS ${config.version} - they must be the same`); return; }
    return joinCluster(seeds[0]);
  }
  // nobody is in a cluster: the CMS that holds data founds it (else the lowest id); everybody computes the same answer
  const cands = [{ cms_uid: id.cms_uid, score: mine.data_score }].concat(rows.filter((r) => r.cluster && r.cluster.auto !== false).map((r) => ({ cms_uid: r.cms_uid, score: Number(r.cluster.data_score) || 0 })));
  cands.sort((a, b) => (b.score - a.score) || a.cms_uid.localeCompare(b.cms_uid));
  if (cands[0].cms_uid === id.cms_uid) { setStatus('founding', 'founding the cluster'); await foundCluster(); return; }
  setStatus('waiting', `waiting for ${cands[0].cms_uid} to found the cluster`);
}

async function tick() {
  if (!C.auto || busy) return;
  busy = true;
  try {
    status.last_tick = Date.now();
    if (Date.now() - startedAt < C.startDelayS * 1000) { setStatus('starting', 'looking for the other CMS on the network'); return; }
    const me = await cluster.self({ fresh: true });
    joiningState = !!(me && me.state === 'joining');
    if (me && me.state === 'joining' && !joiningNow) { await abortJoin('this CMS was restarted during a join'); return; }
    if (me) {
      const m = await ensureMesh(me);
      setStatus('ready', m.waiting ? `${m.waiting} CMS not linked yet (not heard / not reachable)` : null);
      return;
    }
    await decide();
  } catch (e) { setStatus('error', e.message); console.warn('cluster autopilot:', e.message); } finally { busy = false; }
}

async function start() {
  if (!C.auto) { console.log('CMS cluster: automatic data sharing is off (CMS_CLUSTER in config/control-room.conf)'); setStatus('off', 'automatic data sharing is off (CMS_CLUSTER=off)'); return; }
  const me = await cluster.self({ fresh: true }).catch(() => null);
  joiningState = !!(me && me.state === 'joining');
  timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS); timer.unref();
  setTimeout(() => tick().catch(() => {}), 1000).unref();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { backupLocal, restoreLocal, truncateShared, start, stop, tick, nudge, isJoining, publicState, statusInfo, prepared, appliedFrom, walLsn, meshStatus, ensureMesh };
