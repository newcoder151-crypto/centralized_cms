'use strict';
/**
 * Video evidence protection - against deletion and against tampering. Layers, from the database up:
 *
 *   database      evidence_flag cannot be deleted or rewritten (migration 013): not the recording, not who flagged it or why, not the section,
 *                 retention only ever gets longer, a released flag stays released, a recorded checksum changes only with a logged re-save.
 *                 audit_log is append-only; TRUNCATE is refused everywhere.
 *   custody       evidence_custody = the chain of custody. Hash-chained by the database (each entry holds the hash of the one before), so an
 *                 entry that is changed, removed or slipped in afterwards breaks the chain; the head hash is also written to a file outside the
 *                 database (the anchor), so cutting the END off the chain is caught too.
 *   seal          every flag is signed (HMAC-SHA256, key outside the database: EVIDENCE_SEAL_KEY) over what makes it evidence: flag, recording,
 *                 the recording's SHA-256 and size, the section, who flagged it and when. Editing the file AND the recorded checksum does not help.
 *   files         evidence files are made read-only (and immutable where the system allows it).
 *   audit         a job re-hashes every evidence copy (the delivered file and the archive) against the sealed checksum, oldest check first.
 *                 A copy that changed or vanished is moved to evidence-quarantine/ (kept as proof, never deleted) and rebuilt from a good copy;
 *                 whatever it finds is recorded in the chain and told to the post and the CMS console.
 *   trash         when a timed retention ends, the archive copy is not deleted but moved to evidence-trash/ and removed for good only after
 *                 EVIDENCE_TRASH_DAYS, so an early or mistaken expiry can be undone.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pool, withTransaction } = require('../db');
const config = require('../config');
const { absPath, exists, sha256File, ensureDir } = require('./fsutil');
const notify = require('./notify');
const { audit } = require('./audit');

const E = config.evidence;
const BAD = new Set(['tampered', 'missing', 'seal_broken']);
const RANK = { ok: 0, unchecked: 0, repaired: 1, seal_broken: 2, missing: 3, tampered: 4 };
const same = (a, b) => { const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ------------------------------------------------------------------------------------------------------------------
// chain of custody
// ------------------------------------------------------------------------------------------------------------------
/** Add an entry. With a transaction client it joins that transaction (and its failure fails it); without one it never throws. */
async function custody(q, { flagId = null, footageId = null, action, side = 'cms', user = null, detail = {} }) {
  const args = [flagId, footageId, action, side, user ? user.id : null, user ? user.username || null : null, JSON.stringify(detail || {})];
  const sql = `INSERT INTO evidence_custody (flag_id, footage_id, action, side, actor_id, actor_name, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  if (q) return q.query(sql, args);
  try { await pool.query(sql, args); } catch (e) { console.warn('[custody]', e.message); }
  return null;
}

async function history(flagId, limit = 200) {
  const { rows } = await pool.query(
    `SELECT seq, at, action, side, actor_name, detail FROM evidence_custody WHERE flag_id = $1 ORDER BY seq DESC LIMIT $2`, [flagId, limit]);
  return rows;
}

const anchorFile = () => absPath('.evidence/custody-anchor.log');
function readAnchor() {
  try {
    const lines = fs.readFileSync(anchorFile(), 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  } catch (_) { return null; }
}
/** The chain recomputed, and compared with the last anchor (the head hash kept outside the database). */
async function chainStatus() {
  const r = (await pool.query(`SELECT * FROM cms_custody_verify()`)).rows[0];
  const out = { ok: r.ok, entries: Number(r.entries), broken_seq: r.broken_seq == null ? null : Number(r.broken_seq), head_seq: r.head_seq == null ? null : Number(r.head_seq), anchor_ok: true, anchor_seq: null };
  const a = readAnchor();
  if (a) {
    out.anchor_seq = a.seq;
    const at = (await pool.query(`SELECT entry_hash FROM evidence_custody WHERE seq = $1`, [a.seq])).rows[0];
    if (!at || at.entry_hash !== a.hash) { out.anchor_ok = false; out.ok = false; }
  }
  return out;
}
async function writeAnchor() {
  try {
    const r = (await pool.query(`SELECT seq, entry_hash FROM evidence_custody ORDER BY seq DESC LIMIT 1`)).rows[0];
    if (!r) return;
    const last = readAnchor();
    if (last && last.seq === Number(r.seq)) return;
    ensureDir(anchorFile());
    fs.appendFileSync(anchorFile(), JSON.stringify({ at: new Date().toISOString(), seq: Number(r.seq), hash: r.entry_hash }) + '\n');
  } catch (e) { console.warn('[custody anchor]', e.message); }
}

// ------------------------------------------------------------------------------------------------------------------
// seal
// ------------------------------------------------------------------------------------------------------------------
const LOAD = `
  SELECT e.id, e.footage_id, e.flagged_by, e.flagged_at, e.section_start_s, e.section_end_s, e.copy_kind, e.seal, e.status, e.retention, e.storage,
         e.archive_status, e.archive_path, e.archive_sha256, e.integrity_status, f.sha256 AS footage_sha256, f.file_size_bytes AS footage_size, f.storage_path,
         p.zone_id, p.id AS post_id, p.name AS post_name
    FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id JOIN video_request r ON r.id = f.video_request_id JOIN rpf_post p ON p.id = r.post_id`;

const sealText = (f) => ['v1', f.id, f.footage_id, f.footage_sha256, f.footage_size ?? '', f.section_start_s ?? '', f.section_end_s ?? '', f.copy_kind || '', f.flagged_by, new Date(f.flagged_at).getTime()].join('|');
const sealOf = (f) => crypto.createHmac('sha256', E.sealKey).update(sealText(f)).digest('hex');

/** Sign a flag that has no seal yet (the post signs it when it makes the flag; this catches any that slipped through). */
async function sealFlag(id) {
  if (!E.sealKey) return false;
  const f = (await pool.query(`${LOAD} WHERE e.id = $1`, [id])).rows[0];
  if (!f || f.seal) return false;
  const up = await pool.query(`UPDATE evidence_flag SET seal = $2, sealed_at = now() WHERE id = $1 AND seal IS NULL`, [id, sealOf(f)]);
  return up.rowCount > 0;
}

// ------------------------------------------------------------------------------------------------------------------
// files: read-only, quarantine, trash
// ------------------------------------------------------------------------------------------------------------------
function lock(abs) {
  if (!E.lockFiles) return;
  try { fs.chmodSync(abs, 0o444); } catch (_) { /* not ours / read-only disk */ }
  if (E.immutable) { try { execFileSync('chattr', ['+i', abs], { stdio: 'ignore' }); } catch (_) { /* needs root: best effort */ } }
}
function unlock(abs) {
  if (E.immutable) { try { execFileSync('chattr', ['-i', abs], { stdio: 'ignore' }); } catch (_) { /* best effort */ } }
  try { fs.chmodSync(abs, 0o644); } catch (_) { /* ignore */ }
}
function moveTo(dirRel, abs, flagId) {
  const dir = absPath(dirRel);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `flag-${flagId}-${Date.now()}-${path.basename(abs)}`);
  unlock(abs);
  try { fs.renameSync(abs, dest); } catch (_) { fs.copyFileSync(abs, dest); fs.rmSync(abs, { force: true }); }
  try { fs.chmodSync(dest, 0o444); } catch (_) { /* ignore */ }
  return path.relative(config.mediaRoot, dest);
}
/** A damaged copy is kept as proof, never deleted. */
const quarantine = (abs, flagId) => moveTo('evidence-quarantine', abs, flagId);
/** An archive copy whose retention ended: recoverable for EVIDENCE_TRASH_DAYS. Returns where it went (or null when there was nothing). */
function trash(abs, flagId) {
  if (!exists(abs)) return null;
  if (E.trashDays <= 0) { unlock(abs); fs.rmSync(abs, { force: true }); return 'deleted'; }
  return moveTo('evidence-trash', abs, flagId);
}
async function purgeTrash() {
  let n = 0;
  let dir; try { dir = absPath('evidence-trash'); } catch (_) { return 0; }
  let names = []; try { names = fs.readdirSync(dir); } catch (_) { return 0; }
  for (const name of names) {
    const m = /^flag-(\d+)-(\d+)-/.exec(name); if (!m) continue;
    if (Date.now() - Number(m[2]) < E.trashDays * 86400000) continue;
    const fp = path.join(dir, name);
    try { unlock(fp); fs.rmSync(fp, { force: true }); n++; await custody(null, { flagId: Number(m[1]), action: 'purged', side: 'system', detail: { file: name, after_days: E.trashDays } }); } catch (_) { /* next time */ }
  }
  return n;
}

async function checkFile(rel, expected) {
  let abs; try { abs = absPath(rel); } catch (_) { return { state: 'missing', abs: null }; }
  if (!exists(abs)) return { state: 'missing', abs };
  const size = fs.statSync(abs).size;
  const sha = await sha256File(abs);
  return { state: sha === expected ? 'ok' : 'tampered', abs, sha, size };
}

/** Put a good copy where a bad one was: the bad one goes to quarantine, the new one is hashed before it is accepted, then locked. */
async function restore(targetAbs, goodAbs, expectedSha, flagId) {
  let quarantined = null;
  if (exists(targetAbs)) quarantined = quarantine(targetAbs, flagId);
  ensureDir(targetAbs);
  const tmp = `${targetAbs}.restore`;
  fs.rmSync(tmp, { force: true });
  fs.copyFileSync(goodAbs, tmp);
  const sha = await sha256File(tmp);
  if (sha !== expectedSha) { fs.rmSync(tmp, { force: true }); throw new Error('the copy used for the repair does not match its checksum either'); }
  fs.renameSync(tmp, targetAbs);
  lock(targetAbs);
  return quarantined;
}

// ------------------------------------------------------------------------------------------------------------------
// the audit of one flag, and of all of them
// ------------------------------------------------------------------------------------------------------------------
async function tell(f, title, body) {
  try {
    await withTransaction(async (client) => {
      await notify.send(client, { zone_id: f.zone_id, post_id: f.post_id, kind: 'evidence', ref_entity: 'evidence_flag', ref_id: f.id, title, body });
      await client.query(`INSERT INTO console_notice (zone_id, post_id, kind, title, body, ref_entity, ref_id) VALUES ($1,$2,'evidence',$3,$4,'evidence_flag',$5)`, [f.zone_id, f.post_id, title, body, f.id]);
    });
  } catch (e) { console.warn('[evidence notice]', e.message); }
}

/**
 * Check every CMS copy of a flag against its sealed checksum and repair what can be repaired.
 * Returns { status, checks:[{ok,text}], bytes, repaired:[...] }.
 */
async function auditFlag(id, { user = null, reason = 'scheduled', heal = true } = {}) {
  const f = (await pool.query(`${LOAD} WHERE e.id = $1`, [id])).rows[0];
  if (!f) return null;
  const whole = f.section_start_s == null || f.copy_kind === 'whole';
  const checks = []; const detected = []; const repaired = []; let bytes = 0;

  // 1. the seal
  let sealBroken = false;
  if (E.sealKey) {
    if (!f.seal) { if (await sealFlag(id)) { await custody(null, { flagId: id, footageId: f.footage_id, action: 'sealed', side: 'cms', user, detail: { late: true } }); checks.push({ ok: true, text: 'The flag was not sealed yet - sealed now' }); } }
    else if (same(f.seal, sealOf(f))) checks.push({ ok: true, text: 'The seal is intact: the recording, its checksum, the section and who flagged it are as they were when it was flagged' });
    else { sealBroken = true; checks.push({ ok: false, text: 'The SEAL IS BROKEN: the flag record or the recording it points to was altered after it was flagged' }); await custody(null, { flagId: id, footageId: f.footage_id, action: 'seal_broken', side: 'cms', user, detail: { reason } }); }
  } else checks.push({ ok: null, text: 'Seals are off (no EVIDENCE_SEAL_KEY): the files are still checked against the recorded checksums' });

  // 2. the copies
  const d = await checkFile(f.storage_path, f.footage_sha256);
  const a = f.archive_status === 'archived' && f.archive_path ? await checkFile(f.archive_path, whole ? f.footage_sha256 : f.archive_sha256) : null;
  bytes += (d.size || 0) + ((a && a.size) || 0);
  const label = { ok: 'matches', tampered: 'has been CHANGED', missing: 'is MISSING' };
  checks.push({ ok: d.state === 'ok', text: `The delivered file ${d.state === 'ok' ? 'matches the checksum it was delivered with' : label[d.state]}` });
  if (a) checks.push({ ok: a.state === 'ok', text: `The archive copy ${a.state === 'ok' ? (whole ? 'is identical to the delivered file' : 'matches the checksum recorded when it was archived') : label[a.state]}` });
  for (const [name, c] of [['delivered file', d], ['archive copy', a]]) if (c && c.state !== 'ok') detected.push({ copy: name, state: c.state, actual: c.sha || null });

  // 3. repair from a copy that is good
  const failed = new Set();
  if (heal && detected.length) {
    const dGood = d.state === 'ok'; const aGood = a && a.state === 'ok';
    try {
      if (a && a.state !== 'ok' && dGood) {
        let q;
        if (whole) q = await restore(a.abs, d.abs, f.footage_sha256, id);
        else { // a cut-out: cut it again from the delivered file, accept it only if it has the recorded checksum
          const { cutClip } = require('./footageService');
          const tmp = `${a.abs}.recut.mp4`; fs.rmSync(tmp, { force: true }); ensureDir(tmp);
          await cutClip(d.abs, tmp, f.section_start_s, f.section_end_s);
          q = await restore(a.abs, tmp, f.archive_sha256, id); fs.rmSync(tmp, { force: true });
        }
        repaired.push({ copy: 'archive copy', from: 'delivered file', quarantined: q });
      } else if (d.state !== 'ok' && aGood && whole) {
        const q = await restore(d.abs || absPath(f.storage_path), a.abs, f.footage_sha256, id);
        repaired.push({ copy: 'delivered file', from: 'archive copy', quarantined: q });
      }
    } catch (e) { checks.push({ ok: false, text: `Repair failed: ${e.message}` }); failed.add('repair'); }
  }
  const stillBad = detected.filter((x) => !repaired.some((r) => r.copy === x.copy));
  for (const r of repaired) checks.push({ ok: true, text: `The ${r.copy} was rebuilt from the ${r.from}; the damaged file was kept in quarantine` });

  // 4. verdict, record, tell
  let status = 'ok';
  if (stillBad.some((x) => x.state === 'tampered')) status = 'tampered';
  else if (stillBad.some((x) => x.state === 'missing')) status = 'missing';
  else if (sealBroken) status = 'seal_broken';
  else if (repaired.length) status = 'repaired';
  const detail = checks.filter((c) => c.ok === false || repaired.length).map((c) => c.text).join('; ').slice(0, 900) || null;

  for (const x of detected) await custody(null, { flagId: id, footageId: f.footage_id, action: x.state === 'missing' ? 'missing_detected' : 'tamper_detected', side: 'cms', user, detail: { copy: x.copy, found_sha256: x.actual, expected_sha256: whole || x.copy === 'delivered file' ? f.footage_sha256 : f.archive_sha256, reason } });
  for (const r of repaired) await custody(null, { flagId: id, footageId: f.footage_id, action: 'repaired', side: 'cms', user, detail: { ...r, reason } });
  if (reason !== 'scheduled' || status !== 'ok') await custody(null, { flagId: id, footageId: f.footage_id, action: status === 'ok' ? 'verified' : 'verify_failed', side: 'cms', user, detail: { status, reason } });
  if (detected.length || sealBroken) await audit(null, { user, action: 'evidence.integrity', entity: 'evidence_flag', entityId: id, zoneId: f.zone_id, details: { status, detected, repaired, seal_broken: sealBroken } });

  await pool.query(`UPDATE evidence_flag SET integrity_status = $2, integrity_checked_at = now(), integrity_detail = $3 WHERE id = $1`, [id, status, detail]);
  if (status !== f.integrity_status) {
    if (BAD.has(status) && !BAD.has(f.integrity_status)) {
      await tell(f, `ALERT: evidence flag #${id} - ${status === 'tampered' ? 'a copy was altered' : status === 'missing' ? 'a copy is missing' : 'the seal is broken'}`,
        `${detail || 'See the chain of custody.'} The damaged file is kept in quarantine as proof. Tell the CMS administrator.`);
    } else if (status === 'repaired') {
      await tell(f, `Evidence flag #${id}: a damaged copy was detected and restored`, `${detail} The damaged file is kept in quarantine as proof.`);
    }
  }
  return { status, checks, bytes, repaired, detected };
}

let running = false;
let lastRun = null;
/** One pass over the evidence, oldest check first, within a byte budget per pass. */
async function runAudit({ budgetMb = E.auditBudgetMb, user = null, reason = 'scheduled' } = {}) {
  if (running) return { skipped: true, text: 'an audit is already running' };
  running = true;
  const t0 = Date.now(); let checked = 0; let bad = 0; let fixed = 0; let bytes = 0;
  try {
    const { rows } = await pool.query(
      `SELECT e.id FROM evidence_flag e WHERE (e.status = 'active' OR e.archive_status = 'archived') AND cms_owns_strict(e.footage_id)
        ORDER BY e.integrity_checked_at NULLS FIRST, e.id LIMIT 1000`);
    for (const { id } of rows) {
      if (bytes > budgetMb * 1048576) break;
      try {
        const r = await auditFlag(id, { user, reason });
        if (!r) continue;
        checked++; bytes += r.bytes;
        if (BAD.has(r.status)) bad++; else if (r.status === 'repaired') fixed++;
      } catch (e) { console.warn(`[evidence audit] flag #${id}: ${e.message}`); }
    }
    const chain = await chainStatus();
    if (!chain.ok) await chainAlert(chain);
    await writeAnchor();
    lastRun = { at: new Date().toISOString(), checked, bad, repaired: fixed, bytes, ms: Date.now() - t0, chain_ok: chain.ok };
    return { ...lastRun, text: `${checked} flag(s) checked, ${bad} with a problem, ${fixed} repaired, chain of custody ${chain.ok ? 'intact' : 'BROKEN'}` };
  } finally { running = false; }
}

let lastChainAlertKey = null;
async function chainAlert(chain) {
  const key = `${chain.broken_seq}|${chain.anchor_ok}`;
  if (key === lastChainAlertKey) return;
  lastChainAlertKey = key;
  const body = chain.anchor_ok ? `The chain of custody is broken at entry #${chain.broken_seq}: an entry was changed, removed or inserted after it was written.` : 'The chain of custody no longer matches the head hash kept outside the database: entries were cut off or replaced.';
  try { await pool.query(`INSERT INTO console_notice (zone_id, post_id, kind, title, body) VALUES (NULL, NULL, 'evidence', 'ALERT: the evidence chain of custody was tampered with', $1)`, [body]); } catch (e) { console.warn('[chain alert]', e.message); }
  await audit(null, { user: null, action: 'evidence.chain_broken', entity: 'evidence_custody', entityId: chain.broken_seq || 0, details: chain });
}

async function summary(user) {
  const where = user && user.role !== 'super_admin' && user.zone_id ? `AND p.zone_id = ${Number(user.zone_id)}` : '';
  const { rows } = await pool.query(
    `SELECT e.integrity_status AS s, e.local_integrity_status AS l, count(*)::int AS n
       FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id JOIN video_request r ON r.id = f.video_request_id JOIN rpf_post p ON p.id = r.post_id
      WHERE (e.status = 'active' OR e.archive_status = 'archived') ${where} GROUP BY 1, 2`);
  const by = {}; let local_bad = 0;
  for (const r of rows) { by[r.s] = (by[r.s] || 0) + r.n; if (BAD.has(r.l)) local_bad += r.n; }
  const last = (await pool.query(`SELECT max(integrity_checked_at) AS at FROM evidence_flag`)).rows[0].at;
  return { by_status: by, total: Object.values(by).reduce((a, b) => a + b, 0), problems: (by.tampered || 0) + (by.missing || 0) + (by.seal_broken || 0), local_problems: local_bad,
    last_checked_at: last, last_run: lastRun, chain: await chainStatus(), sealing: !!E.sealKey, files_locked: E.lockFiles, trash_days: E.trashDays };
}

module.exports = { custody, history, chainStatus, writeAnchor, sealFlag, sealOf, auditFlag, runAudit, summary, lock, unlock, trash, purgeTrash, quarantine, RANK, BAD };
