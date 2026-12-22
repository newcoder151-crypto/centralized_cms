#!/usr/bin/env node
'use strict';
/**
 * The CMS cluster builds itself (services/autopilot.js): there is nothing to create or join. This only shows what it does.
 *
 *   node scripts/cluster.js status     this CMS, the cluster it is in, the links to the other CMS
 *
 * Environment: the same as the CMS (DB_HOST, DB_NAME, CMS_CLUSTER_KEY, ...).
 */
const { pool } = require('../src/db');
const cluster = require('../src/services/cluster');
const autopilot = require('../src/services/autopilot');

(async () => {
  const cmd = process.argv[2] || 'status';
  if (cmd !== 'status') { console.log('usage: node scripts/cluster.js status   (the cluster is built by the CMS itself: run  bash start.sh  on each PC)'); return; }
  const me = await cluster.self({ fresh: true });
  const prep = await autopilot.prepared();
  console.log(me ? `this CMS: node ${me.node_no} of cluster ${me.cluster_id} (${me.state})` : 'this CMS is not in a cluster' + (prep.ok ? ' (yet: it joins or founds one a few seconds after the CMS starts)' : ` - ${prep.reason}`));
  if (!me) return;
  for (const n of await cluster.nodes({ withRemoved: true })) console.log(`  node ${n.node_no}  ${n.name}  ${n.url || '-'}  ${n.removed_at ? 'REMOVED' : (await cluster.isAlive(n.node_no)) || n.node_no === me.node_no ? 'running' : 'NOT running'}`);
  for (const s of (await cluster.replication()).subscriptions || []) console.log(`  receives ${s.subname}: ${s.pid ? 'running' : 'NOT running'}${+s.errors ? `, ${s.errors} errors` : ''}`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
