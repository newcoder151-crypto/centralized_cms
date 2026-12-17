'use strict';
/**
 * Evidence protection at the post (the RPF side of the CMS service of the same name):
 *   - the post SEALS every flag it makes (HMAC-SHA256 over the recording, its checksum, the section, who flagged it and when; same key as the CMS)
 *   - every step is written to the hash-chained chain of custody (evidence_custody)
 *   - the post's local copy is read-only and is re-checked against the sealed checksum on a timer; a copy that changed or vanished is moved to
 *     local-evidence/.quarantine/ (kept as proof) and rebuilt from the CMS copy; the post and the CMS console are told.
 * The database refuses to delete or rewrite a flag (migration 013), so none of this can be undone from here either.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pool, withTransaction } = require('../db');
const config = require('../config');
const { audit } = require('./audit');
const { resolveFootageFile } = require('./storage');
const localEvidence = require('./localEvidence');

const E = config.evidence;
const BAD = new Set(['tampered', 'missing', 'seal_broken']);
const same = (a, b) => { const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Add an entry to the chain. With a transaction client it joins it; without one it never throws. */
async function custody(q, { flagId = null, footageId = null, action, user = null, detail = {} }) {
  const args = [flagId, footageId, action, 'rpf', user ? user.id : null, user ? user.username || null : null, JSON.stringify(detail || {})];
  const sql = `INSERT INTO evidence_custody (flag_id, footage_id, action, side, actor_id, actor_name, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  if (q) return q.query(sql, args);
  try { await pool.query(sql, args); } catch (e) { console.warn('[custody]', e.message); }
  return null;
}
async function history(flagId, limit = 200) {
  const { rows } = await pool.query(`SELECT seq, at, action, side, actor_name, detail FROM evidence_custody WHERE flag_id = $1 ORDER BY seq DESC LIMIT $2`, [flagId, limit]);
  return rows;
}

// ---- seal (identical text and key to the CMS: services/evidenceProtection.js) ----
const sealText = (f) => ['v1', f.id, f.footage_id, f.footage_sha256, f.footage_size ?? '', f.section_start_s ?? '', f.section_end_s ?? '', f.copy_kind || '', f.flagged_by, new Date(f.flagged_at).getTime()].join('|');
const sealOf = (f) => crypto.createHmac('sha256', E.sealKey).update(sealText(f)).digest('hex');

/** Seal a flag just created (inside its transaction). Reads the row back so the values are exactly what the database holds. */
async function sealNew(client, flagId) {
  if (!E.sealKey) return null;
  const { rows } = await client.query(
    `SELECT e.id, e.footage_id, e.flagged_by, e.flagged_at, e.section_start_s, e.section_end_s, e.copy_kind, f.sha256 AS footage_sha256, f.file_size_bytes AS footage_size
       FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id WHERE e.id = $1`, [flagId]);
  const seal = sealOf(rows[0]);
  await client.query(`UPDATE evidence_flag SET seal = $2, sealed_at = now() WHERE id = $1 AND seal IS NULL`, [flagId, seal]);
  return seal;
}

// ---- local file protection ----
function lock(abs) {
  if (!E.lockFiles) return;
  try { fs.chmodSync(abs, 0o444); } catch (_) { /* not ours */ }
  if (E.immutable) { try { execFileSync('chattr', ['+i', abs], { stdio: 'ignore' }); } catch (_) { /* needs root */ } }
}
function unlock(abs) {
  if (E.immutable) { try { execFileSync('chattr', ['-i', abs], { stdio: 'ignore' }); } catch (_) { /* best effort */ } }
  try { fs.chmodSync(abs, 0o644); } catch (_) { /* ignore */ }
}
function quarantine(abs, flagId) {
  const dir = path.join(config.localEvidenceDir, '.quarantine');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `flag-${flagId}-${Date.now()}-${path.basename(abs)}`);
  unlock(abs);
  try { fs.renameSync(abs, dest); } catch (_) { fs.copyFileSync(abs, dest); fs.rmSync(abs, { force: true }); }
  try { fs.chmodSync(dest, 0o444); } catch (_) { /* ignore */ }
  return path.relative(config.localEvidenceDir, dest);
}

async function tell(f, title, body) {
  try {
    await withTransaction(async (client) => {
      await client.query(`INSERT INTO console_notice (zone_id, post_id, kind, title, body, ref_entity, ref_id) VALUES ($1,$2,'evidence',$3,$4,'evidence_flag',$5)`, [f.zone_id, f.post_id, title, body, f.id]);
      await client.query(`INSERT INTO notification (zone_id, post_id, kind, title, body, ref_entity, ref_id) VALUES ($1,$2,'evidence',$3,$4,'evidence_flag',$5)`, [f.zone_id, f.post_id, title, body, f.id]);
    });
  } catch (e) { console.warn('[evidence notice]', e.message); }
}

const LOAD = `
  SELECT e.id, e.footage_id, e.flagged_by, e.flagged_at, e.section_start_s, e.section_end_s, e.copy_kind, e.seal, e.status, e.storage,
         e.archive_status, e.archive_path, e.archive_sha256, e.local_path, e.local_sha256, e.local_integrity_status,
         f.sha256 AS footage_sha256, f.file_size_bytes AS footage_size, f.storage_path, p.zone_id, p.id AS post_id
    FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id JOIN video_request r ON r.id = f.video_request_id JOIN rpf_post p ON p.id = r.post_id`;

/** Check this post's own copy of a flag against the sealed checksum; rebuild it from the CMS copy when it changed or vanished. */
async function auditLocal(id, { user = null, reason = 'scheduled', heal = true } = {}) {
  const f = (await pool.query(`${LOAD} WHERE e.id = $1`, [id])).rows[0];
  if (!f || !f.local_path) return null;
  const whole = f.section_start_s == null || f.copy_kind === 'whole';
  const want = whole ? f.footage_sha256 : f.local_sha256; // what the copy must equal
  const checks = []; let bytes = 0; let sealBroken = false;
  if (E.sealKey) {
    if (!f.seal) checks.push({ ok: null, text: 'The flag is not sealed yet (the CMS seals it at its next check)' });
    else if (same(f.seal, sealOf(f))) checks.push({ ok: true, text: 'The seal is intact: the recording, its checksum, the section and who flagged it are as they were when it was flagged' });
    else { sealBroken = true; checks.push({ ok: false, text: 'The SEAL IS BROKEN: the flag record or the recording it points to was altered after it was flagged' }); await custody(null, { flagId: id, footageId: f.footage_id, action: 'seal_broken', user, detail: { reason } }); }
  }
  const abs = localEvidence.localAbs(f.local_path);
  let state; let actual = null;
  if (!localEvidence.exists(abs)) state = 'missing';
  else { bytes = fs.statSync(abs).size; actual = await localEvidence.sha256File(abs); state = actual === want ? 'ok' : 'tampered'; }
  checks.push({ ok: state === 'ok', text: state === 'ok' ? (whole ? "The post's copy is identical to the delivered file" : "The post's copy matches the checksum recorded when it was saved") : state === 'missing' ? "The post's copy is MISSING from the local evidence folder" : "The post's copy has CHANGED (its SHA-256 differs from the sealed checksum)" });

  let repaired = null;
  if (state !== 'ok' && heal) {
    try {
      let src = null;
      if (whole) src = await resolveFootageFile(f.storage_path, f.footage_sha256);
      if (!src && f.archive_status === 'archived' && f.archive_path) src = await resolveFootageFile(f.archive_path, f.archive_sha256);
      const from = src && src.file;
      if (!from) throw new Error('no good copy of the recording can be reached from this post');
      let q = null;
      if (localEvidence.exists(abs)) q = quarantine(abs, id);
      const sha = await localEvidence.replaceLocal(abs, from);
      if (sha !== want && whole) { throw new Error('the CMS copy used for the repair does not match its checksum either'); }
      lock(abs);
      repaired = { quarantined: q, from: whole ? 'delivered file' : 'CMS archive copy' };
      await pool.query(`UPDATE evidence_flag SET local_sha256 = $2, local_size_bytes = $3, local_saved_at = now(), local_error = NULL WHERE id = $1`, [id, sha, fs.statSync(abs).size]);
      checks.push({ ok: true, text: `The post's copy was rebuilt from the ${repaired.from}; the damaged file was kept in quarantine` });
    } catch (e) { checks.push({ ok: false, text: `Repair failed: ${e.message}` }); }
  }
  let status = 'ok';
  if (state !== 'ok' && !repaired) status = state; else if (sealBroken) status = 'seal_broken'; else if (repaired) status = 'repaired';
  const detail = checks.filter((c) => c.ok === false || repaired).map((c) => c.text).join('; ').slice(0, 900) || null;

  if (state !== 'ok') await custody(null, { flagId: id, footageId: f.footage_id, action: state === 'missing' ? 'missing_detected' : 'tamper_detected', user, detail: { copy: "post's copy", found_sha256: actual, expected_sha256: want, reason } });
  if (repaired) await custody(null, { flagId: id, footageId: f.footage_id, action: 'repaired', user, detail: { copy: "post's copy", ...repaired, reason } });
  if (reason !== 'scheduled' || status !== 'ok') await custody(null, { flagId: id, footageId: f.footage_id, action: status === 'ok' ? 'verified' : 'verify_failed', user, detail: { status, reason, copy: "post's copy" } });
  if (state !== 'ok' || sealBroken) await audit(null, { user, action: 'evidence.integrity.local', entity: 'evidence_flag', entityId: id, zoneId: f.zone_id, details: { status, state, repaired } }).catch(() => {});
  await pool.query(`UPDATE evidence_flag SET local_integrity_status = $2, local_integrity_checked_at = now(), local_integrity_detail = $3 WHERE id = $1`, [id, status, detail]);
  if (status !== f.local_integrity_status) {
    if (BAD.has(status) && !BAD.has(f.local_integrity_status)) await tell(f, `ALERT: evidence flag #${id} - the post's copy ${status === 'missing' ? 'is missing' : status === 'tampered' ? 'was altered' : 'has a broken seal'}`, `${detail || ''} The damaged file is kept in quarantine as proof.`);
    else if (status === 'repaired') await tell(f, `Evidence flag #${id}: the post's copy was damaged and has been restored`, `${detail} The damaged file is kept in quarantine as proof.`);
  }
  return { status, checks, repaired, bytes };
}

let running = false;
/** One pass over this post's local copies, oldest check first, within a byte budget. */
async function auditAll(postId, { user = null, reason = 'scheduled' } = {}) {
  if (running || !postId) return null;
  running = true;
  try {
    const { rows } = await pool.query(
      `SELECT e.id FROM evidence_flag e JOIN delivered_footage f ON f.id = e.footage_id JOIN video_request r ON r.id = f.video_request_id
        WHERE r.post_id = $1 AND e.local_path IS NOT NULL ORDER BY e.local_integrity_checked_at NULLS FIRST, e.id LIMIT 500`, [postId]);
    let bytes = 0; let checked = 0; let bad = 0;
    for (const { id } of rows) {
      if (bytes > E.auditBudgetMb * 1048576) break;
      try { const r = await auditLocal(id, { user, reason }); if (r) { checked++; bytes += r.bytes; if (BAD.has(r.status)) bad++; } } catch (e) { console.warn(`[evidence audit] flag #${id}: ${e.message}`); }
    }
    return { checked, bad };
  } finally { running = false; }
}

function start(getPostId) {
  const tick = async () => { try { const id = await getPostId(); if (id) await auditAll(id); } catch (e) { console.warn('[evidence audit]', e.message); } };
  setTimeout(tick, 20000).unref();
  setInterval(tick, E.auditEveryMin * 60000).unref();
}

module.exports = { custody, history, sealNew, sealOf, lock, unlock, quarantine, auditLocal, auditAll, start, BAD };
