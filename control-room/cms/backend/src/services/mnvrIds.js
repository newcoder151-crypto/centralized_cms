'use strict';
/**
 * ONE id per physical M-NVR, given ONCE.
 *
 * The CMS that first meets a unit (its certificate fingerprint) gives it its id (M-<CMS code>-<number>). Every other CMS receives the unit with
 * that id (data sharing), or - when the data is not shared - is TOLD the id before it would make one. So a CMS never makes a second id for a unit
 * the cluster already knows. Asking is done with a non-reversible tag of the fingerprint: the CMS never send each other the fingerprint itself.
 */
const { pool } = require('../db');
const cluster = require('./cluster');

/** Ask every CMS that answers whether it already gave this unit an id. Returns { mnvr_uid, origin_at } of the OLDEST id, or null. */
async function lookupInCluster(fingerprint) {
  const directory = require('./directory');
  const tag = directory.fpTag(fingerprint);
  if (!tag) return null;
  const peers = (await pool.query(`SELECT url FROM cms_directory WHERE url IS NOT NULL AND reachable AND (forgotten_at IS NULL OR last_seen > forgotten_at)`)).rows;
  if (!peers.length) return null;
  const answers = await Promise.all(peers.map(async (p) => {
    try {
      const r = await cluster.withPeerClock(async (at) => fetch(`${p.url.replace(/\/+$/, '')}/cluster/internal/mnvr-by-fp?tag=${tag}`, { headers: await cluster.signHeaders('GET', '/cluster/internal/mnvr-by-fp', at), signal: AbortSignal.timeout(1500) }));
      if (!r.ok) return null;
      const j = await r.json();
      return j.found ? j : null;
    } catch (_) { return null; }      // a CMS that does not answer cannot tell us anything: it is asked again by the periodic reconcile
  }));
  const found = answers.filter(Boolean).sort((a, b) => new Date(a.origin_at) - new Date(b.origin_at) || String(a.mnvr_uid).localeCompare(String(b.mnvr_uid)));
  return found[0] ? { mnvr_uid: found[0].mnvr_uid, origin_at: found[0].origin_at } : null;
}

/** Make the next INSERT INTO nvr_unit in this transaction use an id the cluster already gave. */
async function preassign(client, found) {
  await client.query(`SELECT set_config('cms.preassigned_mnvr_uid', $1, true), set_config('cms.preassigned_mnvr_origin', $2, true)`, [found.mnvr_uid, new Date(found.origin_at).toISOString()]);
}

module.exports = { lookupInCluster, preassign };
