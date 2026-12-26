'use strict';
/**
 * "Add CMS" of the Cluster tab. The administrator types the other PC's address; that CMS then takes over THIS CMS's shared data, without any
 * command line: it keeps its posts and accounts, and if it holds records of its own they are first written to a file on that PC (and only after
 * a confirmation). Both sides keep the address (data/cms-added.json), so they find each other again after a restart.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const cluster = require('./cluster');
const directory = require('./directory');
const autopilot = require('./autopilot');
const { badRequest, conflict } = require('../errors');

// the addresses are kept in config/cms-peers.conf (the file start.sh reads to open the database and firewall for them)
const file = () => path.resolve(process.env.CMS_PEERS_FILE || path.join(__dirname, '..', '..', '..', '..', 'config', 'cms-peers.conf'));
const read = () => { try { return fs.readFileSync(file(), 'utf8'); } catch (_) { return ''; } };
const entry = (line) => line.split('#')[0].trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const full = (e) => `http://${e.includes(':') ? e : `${e}:${config.port}`}`;
const load = () => read().split('\n').map(entry).filter(Boolean).map(full);
const seeds = () => config.discovery.seeds;

/** Append the addresses that are not listed yet. In an empty list the first one (the main CMS) comes first. */
function remember(...urls) {
  const have = new Set(load());
  const add = urls.filter((u) => u && !have.has(u));
  if (add.length) {
    const text = read();
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), `${text}${text && !text.endsWith('\n') ? '\n' : ''}${add.map((u) => u.replace(/^http:\/\//, '')).join('\n')}\n`);
  }
  for (const u of urls) if (u && !seeds().includes(u)) seeds().push(u);
  for (const u of load()) if (!config.discovery.peers.includes(u)) config.discovery.peers.push(u);
}
function forgetUrl(url) {
  if (load().includes(url)) fs.writeFileSync(file(), read().split('\n').filter((l) => !entry(l) || full(entry(l)) !== url).join('\n'));
  for (const list of [seeds(), config.discovery.peers]) { const i = list.indexOf(url); if (i >= 0) list.splice(i, 1); }
}
function restore() { for (const u of load()) if (!seeds().includes(u)) seeds().push(u); }

// ---- "Remove" on the Cluster tab -------------------------------------------------------------------------------------------------
const stateFile = (name) => path.join(__dirname, '..', '..', '..', 'data', name);
const removedList = () => { try { return JSON.parse(fs.readFileSync(stateFile('cms-removed.json'), 'utf8')); } catch (_) { return []; } };
const writeState = (name, value) => { fs.mkdirSync(path.dirname(stateFile(name)), { recursive: true }); fs.writeFileSync(stateFile(name), JSON.stringify(value)); };
/** Was this CMS removed here? (matched by any of its id, database id or address) */
const isRemoved = ({ uid, uuid, url }) => removedList().some((r) => (uid && r.uid === uid) || (uuid && r.uuid === String(uuid)) || (url && r.url === url));
const unremove = (url) => writeState('cms-removed.json', removedList().filter((r) => r.url !== url));
const selfRemoved = () => fs.existsSync(stateFile('cms-removed-self.json'));
const markSelfRemoved = () => writeState('cms-removed-self.json', { at: new Date().toISOString() });
const clearSelfRemoved = () => { try { fs.unlinkSync(stateFile('cms-removed-self.json')); } catch (_) { /* not set */ } };

/** Take a CMS off the list, online or not. It keeps its own data; it comes back only through "Add CMS". */
async function remove({ uuid, uid, url }) {
  const { pool } = require('../db');
  const mine = await directory.identity();
  const node = (await pool.query(`SELECT node_uuid, url FROM cms_node WHERE node_uuid::text = $1 OR url = $2 ORDER BY removed_at NULLS FIRST LIMIT 1`, [uuid || null, url || null])).rows[0];
  const row = (await pool.query(`SELECT cms_uid, cms_uuid, url FROM cms_directory WHERE cms_uid = $1 OR cms_uuid::text = $2 OR url = $3 LIMIT 1`, [uid || null, uuid || null, url || null])).rows[0];
  const gone = { uid: (row && row.cms_uid) || uid || null, uuid: String(uuid || (node && node.node_uuid) || (row && row.cms_uuid) || '') || null, url: url || (node && node.url) || (row && row.url) || null };
  if (!node && !row) throw badRequest('that CMS is not in the list');
  if (gone.uuid === String(mine.cms_uuid) || (gone.url && directory.isOwnUrl(gone.url))) throw conflict('a CMS cannot remove itself: remove it from another CMS');
  let told = false;
  if (gone.url) { try { await autopilot.callSigned(gone.url, 'POST', '/cluster/internal/leave', { body: {}, timeoutMs: 5000 }); told = true; } catch (_) { /* switched off: it is told when it is added again */ } }
  writeState('cms-removed.json', removedList().filter((r) => r.url !== gone.url && r.uuid !== gone.uuid).concat(gone));
  if (gone.url) forgetUrl(gone.url);
  await pool.query(`UPDATE cms_node SET removed_at = now() WHERE (node_uuid::text = $1 OR url = $2) AND node_uuid <> $3 AND removed_at IS NULL`, [gone.uuid, gone.url, mine.cms_uuid]);
  await pool.query(`DELETE FROM cms_directory WHERE cms_uid = $1 OR url = $2`, [gone.uid, gone.url]);
  return { ok: true, told };
}

function toUrl(address) {
  const m = /^(?:https?:\/\/)?([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?(?:\/.*)?$/.exec(String(address || '').trim());
  if (!m) throw badRequest('type the address of the other CMS PC, for example the IP address it shows when it starts');
  const port = Number(m[2] || config.port);
  if (port < 1 || port > 65535) throw badRequest('bad port');
  return `http://${m[1]}:${port}`;
}

/** Called on the CMS where the administrator is working. */
async function add({ address }) {
  const url = toUrl(address);
  if (directory.isOwnUrl(url)) throw badRequest('that is the address of THIS CMS - type the address of the other one');
  unremove(url);                                          // adding again lifts an earlier "Remove"
  const prep = await autopilot.prepared();
  if (!prep.ok) throw conflict(`this CMS cannot share data yet: ${prep.reason}`);
  if (!(await cluster.self({ fresh: true }))) await autopilot.foundCluster();
  const me = await cluster.self({ fresh: true });
  if (me.state !== 'ready') throw conflict('this CMS is still joining: try again in a minute');
  remember(directory.ownUrl());                          // first line of an empty list: this CMS is the main one and stays where it is

  let other;
  try { other = await directory.lookup(url); } catch (e) {
    const why = e.message || '';
    throw conflict(/401|cluster key/i.test(why) ? 'CMS_CLUSTER_KEY in config/control-room.conf differs between the two PCs: make it the same and restart both'
      : `no CMS answers at ${url} (${(e.cause && e.cause.code) || why}). Check the address, that the CMS is running there, and its firewall (port ${new URL(url).port})`);
  }
  remember(url);
  if (other.cluster && other.cluster.cluster_id === me.cluster_id) return { status: 'sharing', name: other.name };
  // can this CMS read that one's database? (both directions are needed; the other direction is checked there)
  try { await autopilot.canUse(other, url); } catch (e) { throw conflict(e.message); }
  try {
    return await autopilot.callSigned(url, 'POST', '/cluster/internal/adopt', { body: { port: config.port, url: directory.ownUrl() }, timeoutMs: 30000 });
  } catch (e) {
    if (/HTTP 404/.test(e.message)) throw conflict('the CMS at that address runs older files: copy this version there and restart it');
    const m = /"error":"((?:[^"\\]|\\.)*)"/.exec(e.message);
    throw conflict(m ? m[1].replace(/\\"/g, '"') : e.message);
  }
}

/** Called (signed with the cluster key) on the CMS that is being added: share the data of the CMS that asks. */
async function adopt({ address, port, url: said }) {
  const prep = await autopilot.prepared();
  if (!prep.ok) throw conflict(`the other CMS cannot share data: ${prep.reason}`);
  // the address the asking CMS calls itself, else the one its request came from (they differ behind a router)
  const tries = [...new Set([said ? toUrl(said) : null, toUrl(`${address}:${Number(port)}`)].filter(Boolean))];
  let seed = null; let url = null; let why = '';
  for (const u of tries) { try { seed = await directory.lookup(u); url = u; break; } catch (e) { why = (e.cause && e.cause.code) || e.message; } }
  if (!seed) throw conflict(`the added PC cannot call back to ${tries.join(' or ')} (${why}). Open the firewall of this PC for it: run  bash start.sh restart  on both PCs`);
  clearSelfRemoved();
  unremove(url);
  remember(url, directory.ownUrl());
  const me = await cluster.self({ fresh: true });
  if (me && seed.cluster && me.cluster_id === seed.cluster.cluster_id) return { status: 'sharing' };
  if (!seed.cluster || !seed.cluster.clustered) throw conflict('the CMS you are working on is not ready yet: try again in a minute');
  if (seed.version && seed.version !== config.version) throw conflict(`the two CMS run different versions (${seed.version} and ${config.version}): copy the same files to both`);
  if (me) {
    let others = 0;
    for (const n of await cluster.nodes()) if (n.node_uuid !== me.node_uuid && await cluster.isAlive(n.node_no)) others++;
    if (others) throw conflict(`that CMS already shares data with ${others} other CMS: open it and add this one from there`);
  }
  await autopilot.canUse(seed, url).catch((e) => { throw conflict(`from the added PC: ${e.message}`); });
  autopilot.requestAdopt(url);
  return { status: 'joining' };
}

module.exports = { add, adopt, remove, isRemoved, selfRemoved, markSelfRemoved, restore, forgetUrl, toUrl };
