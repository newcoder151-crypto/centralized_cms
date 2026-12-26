'use strict';
/**
 * CMS directory: every CMS on the network finds the others BY ITSELF - nothing to set up, nothing to join.
 *
 *   identity    each CMS has a unique id (CMS-3F9A2C), made once on its first start (table cms_identity), plus a name and a place.
 *   beacon      every few seconds a CMS broadcasts "I am CMS-3F9A2C, my console is on port N" (UDP, CMS_DISCOVERY_PORT). A CMS that hears it
 *               adds the sender to its directory (table cms_directory) - the sender's address is taken from the packet itself.
 *   hello       every 10 s a CMS asks each CMS in its directory over HTTP (GET /cluster/hello): who are you, what do you hold (M-NVRs, trains,
 *               alerts, disk), and which other CMS do you know. That is how CMS in other networks (where a broadcast does not reach)
 *               become known: through a CMS both can see, or through CMS_SEED_URLS in config/control-room.conf.
 *   trust       beacons and hello calls are signed with CMS_CLUSTER_KEY (config/control-room.conf). A CMS with another key is simply not seen:
 *               use different keys to keep two groups of CMS apart.
 *
 * This only makes the CMS VISIBLE to each other (Cluster tab). It does not share data: that is the optional replication of services/cluster.js.
 */
const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');
const { pool, withTransaction } = require('../db');
const { audit } = require('./audit');
const config = require('../config');

const ALIVE_S = 30;            // answered over HTTP within this long = online
const BEACON_EVERY_MS = 5000;
const HELLO_EVERY_MS = 10000;
const SCAN_EVERY_MS = 30000;
const MAX_SKEW_MS = 5 * 60 * 1000;
const startedAt = Date.now();

const D = config.discovery;
let sock = null; let scanTimer = null; let beaconTimer = null; let helloTimer = null; let running = false;
let idCache = { at: 0, row: null };

// ------------------------------------------------------------------------------------------------------------------
// who am I
// ------------------------------------------------------------------------------------------------------------------
async function identity({ fresh = false } = {}) {
  if (!fresh && idCache.row && Date.now() - idCache.at < 5000) return idCache.row;
  let row = (await pool.query(`SELECT cms_uid, cms_uuid, name, location FROM cms_identity WHERE id = 1`)).rows[0];
  if (!row) { // (the migration makes it; this only covers a database that has not been migrated yet)
    await pool.query(`INSERT INTO cms_identity (id, cms_uid, cms_uuid) SELECT 1, 'CMS-' || upper(substr(replace(u::text, '-', ''), 1, 6)), u FROM (SELECT gen_random_uuid() AS u) g ON CONFLICT (id) DO NOTHING`);
    row = (await pool.query(`SELECT cms_uid, cms_uuid, name, location FROM cms_identity WHERE id = 1`)).rows[0];
  }
  // .env / config only fill what is still empty: a name typed on the Cluster tab is kept across restarts
  if (!row.name || (!row.location && D.location)) {
    await pool.query(`UPDATE cms_identity SET name = COALESCE(NULLIF(name, ''), $1), location = COALESCE(NULLIF(location, ''), NULLIF($2, '')) WHERE id = 1`, [D.name || os.hostname(), D.location || '']);
    row = (await pool.query(`SELECT cms_uid, cms_uuid, name, location FROM cms_identity WHERE id = 1`)).rows[0];
  }
  idCache = { at: Date.now(), row };
  return row;
}

/** The address other CMS use to reach this one. */
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i);
  return out;
}
function ownUrl() {
  if (D.publicUrl) return D.publicUrl.replace(/\/+$/, '');
  const a = lanAddresses()[0];
  return a ? `http://${a.address}:${config.port}` : null;
}

// ------------------------------------------------------------------------------------------------------------------
// signing
// ------------------------------------------------------------------------------------------------------------------
const hmac = (...parts) => crypto.createHmac('sha256', D.key).update(parts.join('.')).digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const freshTs = (ts) => Number.isFinite(Number(ts)) && Math.abs(Date.now() - Number(ts)) < MAX_SKEW_MS;

/** Express middleware for GET /cluster/hello: the caller must hold the same cluster key. */
function requireKey(req, res, next) {
  if (!D.enabled) return res.status(404).json({ error: 'automatic discovery is switched off on this CMS' });
  const ts = req.get('x-dir-ts'); const uid = String(req.get('x-dir-uid') || ''); const sig = req.get('x-dir-sig');
  if (!ts || !sig || !same(sig, hmac('hello', uid, ts))) return res.status(401).json({ error: 'cluster key does not match' });
  // right key, but the two PCs' clocks differ (offline networks have no time server): tell the caller our time, it signs again with it
  if (!freshTs(ts)) return res.status(401).json({ error: 'clock differs', time: Date.now() });
  req.dirPeer = uid;
  next();
}

// ------------------------------------------------------------------------------------------------------------------
// what I tell the others
// ------------------------------------------------------------------------------------------------------------------
/** A stable, non-reversible tag of a unit's certificate fingerprint: lets the CMS recognise the same M-NVR without telling each other the fingerprint. */
const fpTag = (fp) => (fp && !String(fp).startsWith('pending-') ? crypto.createHash('sha256').update(String(fp)).digest('hex').slice(0, 24) : null);

async function trainsSummary() {
  try {
    const { rows } = await pool.query(
      `SELECT n.id, n.train_no, n.mnvr_uid, n.mnvr_uid_origin_at, n.cert_fingerprint, COALESCE(n.unit_no, n.id) AS unit_no, n.name, (n.last_seen > now() - interval '2 minutes') AS online,
              (SELECT COUNT(*) FROM camera c WHERE c.nvr_id = n.id AND c.active)::int AS cameras
         FROM nvr_unit n WHERE n.status <> 'removed' ORDER BY n.train_no NULLS LAST, 3`);   // every unit: there is no limit
    const by = new Map();
    const tunnel = require('./tunnel');
    for (const r of rows) {
      const k = (r.train_no || '').trim() || '-';
      if (!by.has(k)) by.set(k, { train_no: k === '-' ? null : k, units: [] });
      by.get(k).units.push({ mnvr_uid: r.mnvr_uid, unit_no: r.unit_no, name: r.name, online: r.online, cameras: r.cameras, vms: tunnel.isOnline(r.id), fp: fpTag(r.cert_fingerprint), origin: r.mnvr_uid_origin_at });
    }
    return [...by.values()];
  } catch (_) { return []; }
}
async function hello() {
  const me = await identity();
  const cluster = require('./cluster');
  const peers = (await pool.query(`SELECT cms_uid, name, location, url FROM cms_directory WHERE forgotten_at IS NULL AND url IS NOT NULL AND reachable`)).rows;
  const time = new Date().toISOString();
  return {
    cms_uid: me.cms_uid, cms_uuid: me.cms_uuid, name: me.name, location: me.location, url: ownUrl(), version: config.version, time,
    host: os.hostname(), stats: await cluster.localStats(), trains: await trainsSummary(), peers, cluster: await require('./autopilot').publicState(), sig: hmac('reply', me.cms_uid, me.cms_uuid, time),
  };
}

// ------------------------------------------------------------------------------------------------------------------
// directory writes
// ------------------------------------------------------------------------------------------------------------------
async function event(kind, message) { await pool.query(`INSERT INTO cluster_event (kind, node_no, message) VALUES ($1, NULL, $2)`, [kind, message]).catch(() => {}); }

/** A CMS was heard (beacon) or named (gossip / config). `heard` = it spoke to us just now. */
async function note(p, { source, learnedFrom, heard }) {
  const me = await identity();
  if (!p.cms_uid || p.cms_uid === me.cms_uid || !/^CMS-[0-9A-F]{6}$/.test(p.cms_uid)) return;
  if (require('./addCms').isRemoved({ uid: p.cms_uid, uuid: p.cms_uuid, url: p.url })) return;      // removed by an administrator
  const prev = (await pool.query(`SELECT cms_uuid, url, forgotten_at FROM cms_directory WHERE cms_uid = $1`, [p.cms_uid])).rows[0];
  if (prev && p.cms_uuid && prev.cms_uuid && String(prev.cms_uuid) !== String(p.cms_uuid)) {
    await pool.query(`UPDATE cms_directory SET error = 'another CMS uses the same id - one of them must be reinstalled' WHERE cms_uid = $1`, [p.cms_uid]);
    return;
  }
  if (heard && p.url) await pool.query(`DELETE FROM cms_directory WHERE url = $1 AND cms_uid <> $2 AND (NOT reachable OR last_ok_at IS NULL OR last_ok_at < now() - interval '30 seconds')`, [p.url, p.cms_uid]);
  await pool.query(
    `INSERT INTO cms_directory (cms_uid, cms_uuid, name, location, url, version, source, learned_from, last_seen)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9 THEN now() END)
     ON CONFLICT (cms_uid) DO UPDATE SET
          cms_uuid = COALESCE(EXCLUDED.cms_uuid, cms_directory.cms_uuid), name = COALESCE(NULLIF(EXCLUDED.name, ''), cms_directory.name),
          location = COALESCE(EXCLUDED.location, cms_directory.location), url = COALESCE(EXCLUDED.url, cms_directory.url),
          version = COALESCE(EXCLUDED.version, cms_directory.version),
          last_seen = CASE WHEN $9 THEN now() ELSE cms_directory.last_seen END,
          forgotten_at = CASE WHEN $9 THEN NULL ELSE cms_directory.forgotten_at END`,
    [p.cms_uid, p.cms_uuid || null, p.name || null, p.location || null, p.url || null, p.version || null, source, learnedFrom || null, !!heard]);
  if (!prev) await event('found', `${p.name || p.cms_uid} (${p.cms_uid}) found on the network${p.url ? ` at ${p.url}` : ''}`);
}

// ------------------------------------------------------------------------------------------------------------------
// beacon (UDP)
// ------------------------------------------------------------------------------------------------------------------
function broadcastTargets() {
  const set = new Set(D.broadcast);
  for (const i of lanAddresses()) {
    const a = i.address.split('.').map(Number); const m = i.netmask.split('.').map(Number);
    set.add(a.map((x, k) => (x | (~m[k] & 255))).join('.'));
  }
  return [...set];
}
// Every running CMS process has its own random id in its beacon. Two processes with the SAME CMS id but different process ids are two PCs
// that use the SAME DATABASE (a copied folder pointing at the first PC's database): they are one CMS, not two. It is reported, never hidden.
const INSTANCE = crypto.randomBytes(8).toString('hex');
const duplicates = new Map();
const answered = new Map();   // address -> when its beacon was last answered directly

/**
 * Every address of this PC's own networks (at most the /24 around its address). Many switches, access points and virtual networks drop
 * broadcasts but carry ordinary packets: the announcement is therefore also sent to each address directly (CMS_DISCOVERY_SCAN, on by default).
 */
function scanTargets() {
  if (!D.scan) return [];
  const out = new Set();
  for (const i of lanAddresses()) {
    const a = i.address.split('.').map(Number); const m = i.netmask.split('.').map(Number);
    m[0] = 255; m[1] = 255; m[2] = 255;                      // never more than 254 addresses per network card
    const base = a[3] & m[3]; const size = 256 - m[3];
    for (let h = base + 1; h < base + size - 1; h++) if (h !== a[3]) out.add(`${a[0]}.${a[1]}.${a[2]}.${h}`);
  }
  return [...out];
}
async function sendBeacon(only) {
  if (!sock) return;
  try {
    const me = await identity(); const ts = Date.now();
    const msg = Buffer.from(JSON.stringify({ v: 1, uid: me.cms_uid, uuid: me.cms_uuid, name: me.name, location: me.location, port: config.port, version: config.version, inst: INSTANCE, ts, sig: hmac('beacon', me.cms_uid, me.cms_uuid, config.port, ts) }));
    for (const t of only || broadcastTargets()) sock.send(msg, D.port, t, () => { /* a network without broadcast: the other ways (seeds, gossip) still work */ });
  } catch (_) { /* next time */ }
}
async function onBeacon(buf, rinfo) {
  let m; try { m = JSON.parse(buf.toString('utf8')); } catch (_) { return; }
  if (!m || m.v !== 1 || !m.uid || !m.port || !same(m.sig || '', hmac('beacon', m.uid, m.uuid, m.port, m.ts))) return;
  try {
    const own = await identity();
    if (m.uid === own.cms_uid) {
      if (m.inst && m.inst !== INSTANCE) {
        const url = `http://${rinfo.address}:${Number(m.port)}`;
        if (!duplicates.has(url)) await event('error', `Another computer (${url}) runs a CMS with the SAME database id (${m.uid}). A CMS needs its own database on its own computer: it is the same CMS twice, so it cannot be shown or shared as a second one.`);
        duplicates.set(url, { url, name: m.name, at: Date.now() });
      }
      return;
    }
    await note({ cms_uid: m.uid, cms_uuid: m.uuid, name: m.name, location: m.location, version: m.version, url: `http://${rinfo.address}:${Number(m.port)}` }, { source: 'broadcast', heard: true });
    // answer it directly, so it also learns about us when our broadcasts do not reach it
    if (Date.now() - (answered.get(rinfo.address) || 0) > 30000) { answered.set(rinfo.address, Date.now()); sendBeacon([rinfo.address]); }
  } catch (e) { console.warn('directory:', e.message); }
}

// ------------------------------------------------------------------------------------------------------------------
// hello (HTTP): ask a CMS who it is and what it knows
// ------------------------------------------------------------------------------------------------------------------
async function callHello(url) {
  const me = await identity();
  const ask = (ts) => fetch(url.replace(/\/+$/, '') + '/cluster/hello', { headers: { 'X-Dir-Uid': me.cms_uid, 'X-Dir-Ts': String(ts), 'X-Dir-Sig': hmac('hello', me.cms_uid, ts) }, signal: AbortSignal.timeout(2500) });
  let t0 = Date.now();
  let r = await ask(t0);
  if (r.status === 401) {
    const j = await r.clone().json().catch(() => ({}));
    if (Number.isFinite(j.time)) { t0 = Date.now(); r = await ask(j.time); }
  }
  const rtt = Date.now() - t0;
  if (r.status === 401) throw Object.assign(new Error('answers, but with another cluster key'), { code: 'KEY' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!j.cms_uid || !same(j.sig || '', hmac('reply', j.cms_uid, j.cms_uuid, j.time))) throw new Error('the answer is not signed with this cluster key');
  return { j, rtt, skew: j.time ? Math.round(new Date(j.time).getTime() - (t0 + rtt / 2)) : null };
}
const errText = (e) => (e.name === 'TimeoutError' ? 'no answer (timed out)' : (e.cause && e.cause.code) || e.message);

async function checkPeer(row) {
  const prevOk = row.reachable;
  let ok = false; let rtt = null; let skew = null; let err = null; let info = null;
  if (!row.url) err = 'no address known yet';
  else {
    try { const r = await callHello(row.url); info = r.j; rtt = r.rtt; skew = r.skew; ok = info.cms_uid === row.cms_uid; if (!ok) err = 'answered, but it is a different CMS than the directory says'; } catch (e) { err = errText(e); }
  }
  await pool.query(
    `UPDATE cms_directory SET reachable = $2, rtt_ms = $3, skew_ms = $4, error = $5, last_check_at = now(),
            last_ok_at = CASE WHEN $2 THEN now() ELSE last_ok_at END, last_seen = CASE WHEN $2 THEN now() ELSE last_seen END,
            name = COALESCE($6, name), location = COALESCE($7, location), version = COALESCE($8, version), host = COALESCE($9, host),
            stats = CASE WHEN $2 THEN $10::jsonb ELSE stats END, trains = CASE WHEN $2 THEN $11::jsonb ELSE trains END,
            url = COALESCE($12, url), cluster = CASE WHEN $2 THEN $13::jsonb ELSE cluster END, forgotten_at = CASE WHEN $2 THEN NULL ELSE forgotten_at END
      WHERE cms_uid = $1`,
    [row.cms_uid, ok, rtt, skew, err, ok ? info.name : null, ok ? info.location : null, ok ? info.version : null, ok ? info.host : null,
      JSON.stringify(ok ? info.stats || {} : {}), JSON.stringify(ok ? info.trains || [] : []), null, JSON.stringify(ok ? info.cluster || {} : {})]);
  const label = row.name || row.cms_uid;
  if (ok && !prevOk && row.last_ok_at) await event('up', `${label} (${row.cms_uid}) is reachable again`);
  else if (!ok && prevOk) await event('down', `${label} (${row.cms_uid}) cannot be reached (${err})`);
  // gossip: the CMS it knows that I do not
  if (ok && Array.isArray(info.peers)) for (const p of info.peers) if (p && p.url) await note({ cms_uid: p.cms_uid, name: p.name, location: p.location, url: p.url }, { source: 'gossip', learnedFrom: row.cms_uid }).catch(() => {});
  return ok;
}

/**
 * ONE id per physical M-NVR. The other CMS tell us (in their hello) which units they hold: a tag of the certificate fingerprint, the id they
 * gave it and when that id was first created. A unit we hold under ANOTHER id is settled by the same rule on every CMS: the id created first wins
 * (the id itself breaks a tie). If the winner is not ours we adopt it; the id we give up stays in nvr_uid_alias, so the old id still finds the unit.
 */
async function reconcileUids() {
  const local = (await pool.query(`SELECT id, mnvr_uid, mnvr_uid_origin_at, cert_fingerprint FROM nvr_unit WHERE cert_fingerprint NOT LIKE 'pending-%'`)).rows;
  if (!local.length) return 0;
  const byTag = new Map(local.map((r) => [fpTag(r.cert_fingerprint), r]));
  const peers = (await pool.query(`SELECT cms_uid, name, trains FROM cms_directory WHERE reachable AND forgotten_at IS NULL ORDER BY cms_uid`)).rows;
  let adopted = 0;
  for (const p of peers) {
    for (const t of p.trains || []) {
      for (const u of t.units || []) {
        const mine = u.fp && byTag.get(u.fp);
        if (!mine || !u.mnvr_uid || u.mnvr_uid === mine.mnvr_uid || !/^M-[0-9A-F]{6}-\d+$/.test(u.mnvr_uid)) continue;
        const theirs = new Date(u.origin).getTime(); const ours = new Date(mine.mnvr_uid_origin_at).getTime();
        if (!Number.isFinite(theirs)) continue;
        if (!(theirs < ours || (theirs === ours && u.mnvr_uid < mine.mnvr_uid))) continue; // ours is older (or wins the tie): the others adopt it
        try {
          await withTransaction(async (c) => {
            await c.query(`SELECT set_config('cms.adopt_mnvr_uid', 'on', true)`);
            const up = await c.query(`UPDATE nvr_unit SET mnvr_uid = $2, mnvr_uid_origin_at = $3 WHERE id = $1 AND mnvr_uid = $4`, [mine.id, u.mnvr_uid, new Date(theirs).toISOString(), mine.mnvr_uid]);
            if (!up.rowCount) return;
            await audit(c, { user: null, action: 'nvr.uid_adopted', entity: 'nvr_unit', entityId: mine.id, details: { from: mine.mnvr_uid, to: u.mnvr_uid, learned_from: p.cms_uid } });
            await c.query(`INSERT INTO cluster_event (kind, node_no, message) VALUES ('adopt', NULL, $1)`, [`M-NVR ${u.name || mine.id}: one id across the CMS - ${mine.mnvr_uid} replaced by ${u.mnvr_uid} (first created on ${p.name || p.cms_uid})`]);
          });
          mine.mnvr_uid = u.mnvr_uid; mine.mnvr_uid_origin_at = new Date(theirs); adopted++;
        } catch (e) { console.warn(`directory: could not adopt ${u.mnvr_uid}: ${e.message}`); }
      }
    }
  }
  return adopted;
}

/** One round: ask every CMS of the directory, then every address of CMS_SEED_URLS that is not in it yet. */
async function refresh() {
  if (!D.enabled) return 'automatic discovery is off';
  const rows = (await pool.query(`SELECT * FROM cms_directory WHERE forgotten_at IS NULL OR last_seen > forgotten_at`)).rows;
  let up = 0;
  await Promise.all(rows.map(async (r) => { if (await checkPeer(r).catch(() => false)) up++; }));
  const known = new Set(rows.map((r) => (r.url || '').replace(/\/+$/, '')));
  await Promise.all(D.seeds.filter((url) => !known.has(url.replace(/\/+$/, ''))).map(async (url) => {
    try {
      const r = await callHello(url);
      await note({ cms_uid: r.j.cms_uid, cms_uuid: r.j.cms_uuid, name: r.j.name, location: r.j.location, version: r.j.version, url: url.replace(/\/+$/, '') }, { source: 'config', heard: true });
    } catch (_) { /* not up yet: tried again next round */ }
  }));
  const adopted = await reconcileUids().catch((e) => { console.warn('directory: reconcile:', e.message); return 0; });
  return `${rows.length} other CMS known, ${up} answering${adopted ? `, ${adopted} M-NVR id(s) unified` : ''}`;
}

// ------------------------------------------------------------------------------------------------------------------
// lifecycle
// ------------------------------------------------------------------------------------------------------------------
async function start() {
  if (running) return;
  if (!D.enabled) { console.log('CMS discovery: off (CMS_DISCOVERY in config/control-room.conf)'); return; }
  if (!D.port || !D.key) { console.warn('CMS discovery: CMS_DISCOVERY_PORT / CMS_CLUSTER_KEY are not set in config/control-room.conf - this CMS will not find the others'); return; }
  running = true;
  const me = await identity({ fresh: true });
  await event('start', `${me.name} (${me.cms_uid}) started - version ${config.version}`);
  sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (b, r) => { onBeacon(b, r); });
  sock.on('error', (e) => { console.warn(`CMS discovery: beacon socket: ${e.message} - the other CMS can still be found through CMS_SEED_URLS or by the CMS that know both`); try { sock.close(); } catch (_) { /* gone */ } sock = null; });
  await new Promise((resolve) => sock.bind(D.port, () => { try { sock.setBroadcast(true); } catch (_) { /* no broadcast */ } resolve(); })).catch(() => {});
  console.log(`CMS ${me.cms_uid} "${me.name}" looks for other CMS (beacon port ${D.port}/udp)`);
  const tick = async () => { try { await refresh(); } catch (e) { console.warn('directory refresh:', e.message); } };
  sendBeacon();
  beaconTimer = setInterval(() => sendBeacon(), BEACON_EVERY_MS); beaconTimer.unref();
  const scan = () => { const t = scanTargets(); if (t.length) sendBeacon(t); };
  scan(); scanTimer = setInterval(scan, SCAN_EVERY_MS); scanTimer.unref();
  setTimeout(tick, 1500).unref();
  helloTimer = setInterval(tick, HELLO_EVERY_MS); helloTimer.unref();
}
function stop() {
  running = false;
  clearInterval(beaconTimer); clearInterval(helloTimer); clearInterval(scanTimer);
  if (sock) { try { sock.close(); } catch (_) { /* gone */ } sock = null; }
}

// ------------------------------------------------------------------------------------------------------------------
// what the Cluster tab shows
// ------------------------------------------------------------------------------------------------------------------
async function localRow() {
  const me = await identity();
  const cluster = require('./cluster');
  return {
    cms_uid: me.cms_uid, cms_uuid: me.cms_uuid, name: me.name, location: me.location, url: ownUrl(), host: os.hostname(), version: config.version,
    is_me: true, status: 'online', reachable: true, rtt_ms: 0, skew_ms: 0, error: null, source: 'self', seen_age_s: 0,
    stats: await cluster.localStats(), trains: await trainsSummary(), uptime_s: Math.round((Date.now() - startedAt) / 1000),
  };
}
/** Is this an address of this very PC and port (an old entry of this CMS must not show as a second, offline one)? */
function isOwnUrl(url) {
  try {
    const u = new URL(url);
    const local = ['localhost', '127.0.0.1'].concat(Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address));
    return Number(u.port || 80) === Number(config.port) && local.includes(u.hostname);
  } catch (_) { return false; }
}
/** Ask the CMS at this address who it is (signed) and put it in the list. */
async function lookup(url) {
  const { j } = await callHello(url);
  await note({ cms_uid: j.cms_uid, cms_uuid: j.cms_uuid, name: j.name, location: j.location, version: j.version, url }, { source: 'config', heard: true });
  const row = (await pool.query(`SELECT * FROM cms_directory WHERE cms_uid = $1`, [j.cms_uid])).rows[0];
  if (row) await checkPeer(row).catch(() => {});
  return j;
}

async function overview() {
  const me = await localRow();
  const rows = (await pool.query(`SELECT * FROM cms_directory ORDER BY cms_uid`)).rows;
  const now = Date.now();
  const peers = rows.map((r) => {
    const okAge = r.last_ok_at ? (now - new Date(r.last_ok_at).getTime()) / 1000 : null;
    const seenAge = r.last_seen ? (now - new Date(r.last_seen).getTime()) / 1000 : null;
    const forgotten = !!r.forgotten_at && !(r.last_seen && new Date(r.last_seen) > new Date(r.forgotten_at));
    const status = forgotten ? 'forgotten' : r.reachable && okAge != null && okAge < ALIVE_S ? 'online' : seenAge != null && seenAge < ALIVE_S ? 'unreachable' : 'offline';
    return { ...r, is_me: false, status, seen_age_s: seenAge == null ? null : Math.round(seenAge), ok_age_s: okAge == null ? null : Math.round(okAge) };
  });
  const live = new Set(peers.filter((p) => p.status === 'online').map((p) => p.url));
  const shown = peers.filter((p) => p.status !== 'forgotten' && !(p.url && isOwnUrl(p.url)) && !(p.status !== 'online' && live.has(p.url)));
  const online = 1 + shown.filter((p) => p.status === 'online').length;
  const all = [me, ...shown];
  // CMS that share their data all report the same units: every M-NVR and train is counted ONCE
  const unit = new Map(); const trainSet = new Set();
  for (const n of all) for (const t of n.trains || []) {
    if (t.train_no) trainSet.add(String(t.train_no).trim().toLowerCase());
    for (const u of t.units || []) unit.set(u.mnvr_uid, unit.get(u.mnvr_uid) || !!u.online);
  }
  const units = unit.size; const unitsOnline = [...unit.values()].filter(Boolean).length;
  return {
    enabled: D.enabled, port: D.port, self: me, peers: shown, duplicates: [...duplicates.values()].filter((d) => Date.now() - d.at < 120000), forgotten: peers.length - shown.length,
    summary: { cms: all.length, online, offline: all.length - online, mnvrs: units, mnvrs_online: unitsOnline, trains: trainSet.size },
  };
}
async function forget(uid) {
  const r = await pool.query(`UPDATE cms_directory SET forgotten_at = now() WHERE cms_uid = $1 AND NOT (reachable AND last_ok_at > now() - make_interval(secs => $2))`, [uid, ALIVE_S]);
  return r.rowCount > 0;
}
async function rename({ name, location }) {
  const me = await identity({ fresh: true });
  await pool.query(`UPDATE cms_identity SET name = COALESCE($1, name), location = COALESCE($2, location) WHERE id = 1`, [name, location]);
  idCache = { at: 0, row: null };
  sendBeacon();
  return me.cms_uid;
}

module.exports = { lookup, isOwnUrl, identity, hello, requireKey, start, stop, refresh, reconcileUids, overview, forget, rename, note, ownUrl, fpTag };
