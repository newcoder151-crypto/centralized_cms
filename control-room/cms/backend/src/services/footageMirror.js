'use strict';
/**
 * N+1 for VIDEO. A recording is on the disk of the CMS that received it. With CMS_FOOTAGE_COPIES = K (default 2) K-1 other CMS keep a verified
 * copy too (K = "all": every CMS), so the recording stays available when its CMS is lost. Which CMS keep a copy is decided the same way on every
 * CMS (rendezvous hashing over the running CMS), so adding CMS spreads the copies and nothing needs to be told who copies what.
 * footage_replica (shared) says who holds a copy; the console plays from the recorder, else from a CMS with a copy (cluster.proxyMediaFailover).
 */
const crypto = require('crypto');
const fs = require('fs');
const { pool } = require('../db');
const config = require('../config');
const cluster = require('./cluster');
const { absPath, exists } = require('./fsutil');

const weight = (id, no) => crypto.createHash('sha1').update(`${id}:${no}`).digest().readUInt32BE(0);

async function mirror() {
  const me = await cluster.self();
  if (!me || me.state !== 'ready') return 'not clustered';
  const K = config.cluster.footageCopies;
  if (K <= 1) return 'copies of recordings are off (CMS_FOOTAGE_COPIES=1)';
  const alive = [];
  for (const n of await cluster.nodes()) if (n.node_no === me.node_no || (await cluster.isAlive(n.node_no))) alive.push(n.node_no);
  const { rows } = await pool.query(
    `SELECT f.id, f.storage_path, f.sha256, f.file_size_bytes FROM delivered_footage f
      WHERE NOT cms_owns_strict(f.id) AND NOT EXISTS (SELECT 1 FROM footage_replica r WHERE r.footage_id = f.id AND r.node_no = $1)
      ORDER BY f.id DESC LIMIT 500`, [me.node_no]);
  let got = 0; let failed = 0; let tried = 0;
  for (const f of rows) {
    if (got >= config.cluster.mirrorPerTick || tried >= config.cluster.mirrorPerTick * 3) break;
    const holder = cluster.nodeOfId(f.id);
    const mine = K === Infinity || alive.filter((no) => no !== holder).sort((a, b) => weight(f.id, b) - weight(f.id, a)).slice(0, K - 1).includes(me.node_no);
    if (!mine) continue;
    const dest = absPath(f.storage_path);
    tried++;
    try {
      if (!exists(dest)) {
        let sha = null;
        for (const n of await cluster.mediaCandidates(holder, 'footage', f.id)) {
          if (!(await cluster.isAlive(n.node_no))) continue;
          try { sha = await cluster.downloadFromNode(n, 'footage', f.id, dest); if (sha === f.sha256) break; fs.rmSync(dest, { force: true }); sha = null; } catch (_) { sha = null; }
        }
        if (sha !== f.sha256) { failed++; continue; }
      }
      await pool.query(`INSERT INTO footage_replica (footage_id, node_no, sha256, size_bytes) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [f.id, me.node_no, f.sha256, f.file_size_bytes]);
      got++;
    } catch (_) { failed++; }
  }
  return `${got} recording(s) copied from other CMS, ${failed} failed`;
}
module.exports = { mirror };
