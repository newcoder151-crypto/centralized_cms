'use strict';
/**
 * bash start.sh check-peers : for every CMS listed in config/cms-peers.conf say whether it is connected and, if not, what to do.
 * Settings come from start.sh (environment).
 */
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { Client } = require('pg');

const env = process.env;
const peers = String(env.CMS_PEERS || '').split(',').map((s) => s.trim()).filter(Boolean);
const key = env.CMS_CLUSTER_KEY || '';
const hmac = (...p) => crypto.createHmac('sha256', key).update(p.join('.')).digest('hex');
const replPassword = crypto.createHash('sha256').update(`ipvss-repl|${key}`).digest('hex').slice(0, 32);
const db = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD };
const mine = new Set(['localhost', '127.0.0.1', ...Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => i.address)]);

const open = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 2500 });
  const done = (r) => { s.destroy(); resolve(r); };
  s.on('connect', () => done('open')); s.on('timeout', () => done('no answer')); s.on('error', (e) => done(e.code || e.message));
});

async function main() {
  if (!peers.length) { console.log('  config/cms-peers.conf is empty: list the address of every CMS in it (one per line), then: bash start.sh restart'); return 0; }
  const c = new Client(db); await c.connect();
  const q = async (sql) => (await c.query(sql)).rows;
  const me = (await q('SELECT cms_uid FROM cms_identity'))[0];
  const cfg = (await q('SELECT cluster_id FROM cms_cluster_config'))[0];
  await c.end();
  const iAmMain = mine.has(new URL(peers[0]).hostname);
  console.log(`  this CMS: ${me.cms_uid}${iAmMain ? '  (MAIN: first line of cms-peers.conf)' : ''}, ${cfg ? 'sharing group ' + String(cfg.cluster_id).slice(0, 8) : 'not sharing yet'}`);
  let listed = 1; let connected = 1;
  for (const url of peers) {
    const u = new URL(url); const host = u.hostname; const port = Number(u.port);
    if (mine.has(host)) continue;
    listed++;
    const bad = (why) => console.log(`  [ NOT OK ] ${host}:${port}  ${why}`);
    const tcp = await open(host, port);
    if (tcp !== 'open') { bad(`cannot connect (${tcp}). Is the CMS running there? On that PC: sudo ufw allow ${port}/tcp. Can this PC ping ${host}? (guest Wi-Fi often blocks PC-to-PC traffic)`); continue; }
    let j;
    try {
      const ask = (ts) => fetch(`${url}/cluster/hello`, { headers: { 'X-Dir-Uid': me.cms_uid, 'X-Dir-Ts': String(ts), 'X-Dir-Sig': hmac('hello', me.cms_uid, ts) }, signal: AbortSignal.timeout(5000) });
      let r = await ask(Date.now());
      if (r.status === 401) { const e = await r.clone().json().catch(() => ({})); if (e.time) r = await ask(e.time); }
      if (r.status === 401) { bad('CMS_CLUSTER_KEY differs: make it the same in control-room.conf on every PC, then restart'); continue; }
      if (!r.ok) { bad(`answered HTTP ${r.status}: it is an old version or not a CMS - copy the same project files there and restart`); continue; }
      j = await r.json();
    } catch (e) { bad(`did not answer properly (${e.message})`); continue; }
    if (j.cms_uid === me.cms_uid) { bad('it has the SAME database id as this one: it uses a copy of this database. Give it its own database'); continue; }
    const their = j.cluster || {};
    if (their.work_score === undefined) { bad('runs older files: copy the same project files there and restart it'); continue; }
    const dbPort = (their.db && their.db.port) || db.port;
    const pgc = new Client({ host, port: dbPort, database: (their.db && their.db.name) || db.database, user: env.CMS_REPL_USER || 'cms_repl', password: replPassword, connectionTimeoutMillis: 4000 });
    try { await pgc.connect(); await pgc.end(); }
    catch (e) { bad(`CMS answers, but its database (port ${dbPort}) refuses this PC: ${e.message}. Run  bash start.sh restart  on THAT PC with sudo rights and the same cms-peers.conf`); continue; }
    connected++;
    if (cfg && their.cluster_id === cfg.cluster_id) console.log(`  [   OK   ] ${host}:${port}  ${j.cms_uid}  connected, sharing data`);
    else {
      console.log(`  [ WAIT   ] ${host}:${port}  ${j.cms_uid}  connected, joining by itself${their.reason ? ' - there: ' + their.reason : ''}`);
    }
  }
  console.log(`  connected: ${connected} of ${listed} listed CMS (this one included)`);
  return 0;
}
main().then((n) => process.exit(n)).catch((e) => { console.error('  check failed:', e.message); process.exit(1); });
