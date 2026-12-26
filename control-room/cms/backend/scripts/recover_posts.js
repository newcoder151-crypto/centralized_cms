'use strict';
/**
 * bash start.sh recover-posts [part of a name]
 * Looks for RPF posts (and their officers) in every safety copy a join writes. Without a name it only lists; with a name it puts back the
 * matching posts that are missing. It only adds: nothing that exists is changed. Environment from start.sh: DB_*, ROOT_DIR.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Client } = require('pg');

const env = process.env;
const root = env.ROOT_DIR;
const want = String(env.POST_NAME || '').trim().toLowerCase();

/** Tables {zone, rpf_post, users} as raw rows -> posts and officers by NAME (numbers differ between databases). */
function byName(t, from, posts, users) {
  const zone = new Map((t.zone || []).map((z) => [String(z.id), z.name]));
  const post = new Map();
  for (const p of t.rpf_post || []) {
    const x = { name: p.name, zone: p.zone || zone.get(String(p.zone_id)), location: p.location, lat: p.lat, lon: p.lon, active: p.active !== false && p.active !== 'f', from };
    post.set(String(p.id), x); posts.push(x);
  }
  for (const u of t.users || []) {
    const p = post.get(String(u.post_id));
    if (p || u.post) users.push({ username: u.username, role: u.role, password_hash: u.password_hash, status: u.status || 'active', post: u.post || p.name, zone: u.post_zone || (p && p.zone) });
  }
}

const unescapeCopy = (v) => (v === '\\N' ? null : v.replace(/\\t/g, '\t').replace(/\\n/g, '\n').replace(/\\\\/g, '\\'));
function readDump(file) {
  const sql = execFileSync('pg_restore', ['-a', '-t', 'zone', '-t', 'rpf_post', '-t', 'users', '-f', '-', file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const t = {}; let cur = null; let cols = [];
  for (const line of sql.split('\n')) {
    const m = /^COPY public\.(\w+) \((.*)\) FROM stdin;/.exec(line);
    if (m) { cur = m[1]; cols = m[2].split(', ').map((c) => c.replace(/"/g, '')); t[cur] = []; continue; }
    if (line === '\\.') { cur = null; continue; }
    if (cur) { const v = line.split('\t').map(unescapeCopy); t[cur].push(Object.fromEntries(cols.map((c, i) => [c, v[i]]))); }
  }
  return t;
}

async function main() {
  const db = new Client({ host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD });
  await db.connect();
  const q = async (sql, a) => (await db.query(sql, a)).rows;
  const posts = []; const users = [];

  for (const dir of [path.join(root, 'cms', 'data'), path.join(root, 'data')]) {
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort().reverse() : []) {
      const file = path.join(dir, f); const from = path.relative(root, file);
      try {
        if (f === 'join-setup.json') { const d = JSON.parse(fs.readFileSync(file, 'utf8')); byName({ rpf_post: d.posts, users: d.users }, from, posts, users); }
        else if (f.endsWith('.jsonl')) {
          const t = {};
          for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
            const x = JSON.parse(line); const name = x.table.replace(/^public\./, '');
            (t[name] = t[name] || []).push(x.row);
          }
          byName(t, from, posts, users);
        } else if (f.endsWith('.dump')) byName(readDump(file), from, posts, users);
      } catch (e) { console.log(`  (could not read ${from}: ${e.message.split('\n')[0]})`); }
    }
  }
  const baks = await q(`SELECT c.relname AS bak, obj_description(c.oid, 'pg_class') AS tbl FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\\_join\\_bak\\_%'`);
  const t = {};
  for (const b of baks) {
    const name = b.tbl.replace(/^public\./, '');
    if (['zone', 'rpf_post', 'users'].includes(name)) t[name] = await q(name === 'rpf_post' ? `SELECT *, location::text AS location FROM ${b.bak}` : `SELECT * FROM ${b.bak}`);
  }
  byName(t, 'the database (copy kept by an unfinished join)', posts, users);

  const here = await q(`SELECT p.name, z.name AS zone, p.active FROM rpf_post p JOIN zone z ON z.id = p.zone_id ORDER BY 2, 1`);
  console.log(`  posts in the database of this PC now: ${here.map((p) => `${p.name}${p.active ? '' : ' (inactive)'}`).join(', ') || 'none'}`);
  const has = (p) => here.some((h) => h.zone === p.zone && h.name.toLowerCase() === p.name.toLowerCase());
  const seen = new Set();
  const missing = posts.filter((p) => p.name && p.zone && !has(p) && !seen.has(`${p.zone}|${p.name}`.toLowerCase()) && seen.add(`${p.zone}|${p.name}`.toLowerCase()));
  if (!missing.length) { console.log('  no missing post found in any safety copy on this PC.'); await db.end(); return; }
  for (const p of missing) console.log(`  MISSING: ${p.name} (${p.zone}) - found in ${p.from}`);
  if (!want) { console.log('  to put one back:  bash start.sh recover-posts <part of its name>'); await db.end(); return; }

  for (const p of missing.filter((x) => x.name.toLowerCase().includes(want))) {
    await q(`INSERT INTO zone (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [p.zone]);
    const zone = (await q(`SELECT id FROM zone WHERE name = $1`, [p.zone]))[0].id;
    const where = p.location && typeof p.location === 'object' ? 'ST_GeomFromGeoJSON($3)::geography' : p.location ? '$3::geography' : 'ST_SetSRID(ST_MakePoint(($3::float8[])[1], ($3::float8[])[2]), 4326)::geography';
    const at = p.location ? (typeof p.location === 'object' ? JSON.stringify(p.location) : p.location) : [p.lon, p.lat];
    const id = (await q(`INSERT INTO rpf_post (zone_id, name, location, active) VALUES ($1, $2, ${where}, $4) RETURNING id`, [zone, p.name, at, p.active]))[0].id;
    console.log(`  RESTORED post: ${p.name}`);
    for (const u of users.filter((x) => x.post === p.name && x.zone === p.zone)) {
      const r = await db.query(`INSERT INTO users (zone_id, post_id, role, username, password_hash, status) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (username) DO NOTHING`, [zone, id, u.role, u.username, u.password_hash, u.status]);
      if (r.rowCount) console.log(`  RESTORED officer login: ${u.username} (same password as before)`);
    }
  }
  await db.end();
}
main().catch((e) => { console.error('  recovery failed:', e.message); process.exit(1); });
