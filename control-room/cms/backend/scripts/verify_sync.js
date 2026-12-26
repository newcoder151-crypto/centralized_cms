'use strict';
/** After "bash start.sh resync": wait until this CMS has the same records as the main one, table by table. Environment from start.sh. */
const crypto = require('crypto');
const { Client } = require('pg');

const env = process.env;
const password = crypto.createHash('sha256').update(`ipvss-repl|${env.CMS_CLUSTER_KEY}`).digest('hex').slice(0, 32);
const TABLES = ['zone', 'rpf_post', 'users', 'nvr_unit', 'camera', 'alert', 'incident', 'video_request', 'delivered_footage', 'evidence_flag', 'evidence_custody'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counts = async (c) => { const out = {}; for (const t of TABLES) out[t] = Number((await c.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n); return out; };

async function main() {
  const local = new Client({ host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD });
  const other = new Client({ host: env.MAIN_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, user: env.CMS_REPL_USER || 'cms_repl', password });
  await local.connect(); await other.connect();
  const until = Date.now() + Number(env.VERIFY_SECONDS || 600) * 1000;
  let a; let b; let state = ''; let next = 0;
  for (;;) {
    a = await counts(local); b = await counts(other);
    state = ((await local.query('SELECT state FROM cms_cluster_config')).rows[0] || {}).state || 'not joined yet';
    const behind = TABLES.filter((t) => a[t] < b[t]);
    if (state === 'ready' && !behind.length) break;
    if (Date.now() > until) break;
    if (Date.now() > next) { next = Date.now() + 30000; console.log(`  waiting: ${state}; still copying: ${behind.join(', ') || 'nothing'}`); }
    await sleep(3000);
  }
  console.log('  table               this CMS   main CMS');
  for (const t of TABLES) console.log(`  ${t.padEnd(18)}${String(a[t]).padStart(10)}${String(b[t]).padStart(11)}${a[t] < b[t] ? '   <-- missing' : ''}`);
  const ok = state === 'ready' && TABLES.every((t) => a[t] >= b[t]);
  console.log(ok ? '\n  IN SYNC: this CMS has everything the main CMS has.' : `\n  NOT IN SYNC (state: ${state}). The reason:  bash start.sh logs   - send the lines containing "cluster"`);
  await local.end(); await other.end();
  return ok ? 0 : 1;
}
main().then((n) => process.exit(n)).catch((e) => { console.error('  check failed:', e.message); process.exit(1); });
