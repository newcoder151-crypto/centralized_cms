'use strict';
/**
 * Video integrity seals (the M-NVR's signed hash of every recorded segment) - the one place that checks, stores and describes them.
 * This file is identical in the CMS and in the RPF server (RPF only reads: load / describe).
 *
 *   ingest   attach(): a segment arrives with its seal. Checked: the signature (Ed25519, public key sent with it, key id = hash of the key),
 *            seal hash = SHA-256 of the signed payload, the payload says what the row says, the sealed SHA-256 / size equal the file the CMS
 *            received, the link to the neighbouring seals of the same camera, and that the unit still signs with the key it used before.
 *   display  describe(): every time a recording is shown the seal is checked AGAIN from the stored row, so a seal edited in the database
 *            shows as INVALID instead of looking fine.
 *
 * What is shown as "the integrity hash" of a recording: ONE segment -> the SHA-256 the M-NVR sealed for it; SEVERAL segments -> the
 * manifest hash = SHA-256 of their seal hashes, one per line, oldest first (anyone can recompute it from the list shown with it).
 * The delivered file itself is stitched and trimmed (no re-encoding), so its own hash can differ; the seals prove the footage it
 * was cut from is what the M-NVR recorded.
 */
const crypto = require('crypto');

const GENESIS = '0'.repeat(64);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;

function keyIdOf(publicKey) {
  return crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).digest('hex').slice(0, 16);
}

/**
 * Check one seal (as the M-NVR signed it) against the file the CMS holds.
 * Returns { seal: [problems with the seal itself], file: [problems with the file vs the seal] }.
 */
function verifySeal(seal, file) {
  const seals = []; const files = [];
  if (!seal || typeof seal !== 'object') return { seal: ['no seal'], file: [] };
  for (const k of ['payload', 'signature', 'key_id', 'public_key_pem', 'file_name']) if (typeof seal[k] !== 'string' || !seal[k]) seals.push(`seal has no ${k}`);
  for (const k of ['sha256', 'seal_hash', 'prev_hash']) if (!HEX64.test(String(seal[k] || ''))) seals.push(`seal ${k} is not a SHA-256`);
  if (!Number.isInteger(Number(seal.seq)) || Number(seal.seq) < 1) seals.push('seal has no sequence number');
  if (seals.length) return { seal: seals, file: [] };
  let key = null;
  try { key = crypto.createPublicKey(seal.public_key_pem); } catch (_) { seals.push('the public key is not readable'); }
  if (key) {
    if (key.asymmetricKeyType !== 'ed25519') seals.push('the public key is not Ed25519');
    else {
      if (keyIdOf(key) !== seal.key_id) seals.push('the key id does not belong to the public key');
      let ok = false;
      try { ok = crypto.verify(null, Buffer.from(seal.payload), key, Buffer.from(seal.signature, 'base64')); } catch (_) { ok = false; }
      if (!ok) seals.push('the signature does not match');
    }
  }
  if (sha(seal.payload) !== seal.seal_hash) seals.push('the seal hash does not match its signed payload');
  let p = null;
  try { p = JSON.parse(seal.payload); } catch (_) { seals.push('the signed payload is not JSON'); }
  if (p && (p.kind !== 'segment' || p.seq !== Number(seal.seq) || p.file !== seal.file_name || p.sha256 !== seal.sha256 || Number(p.size) !== Number(seal.size_bytes) || p.prev !== seal.prev_hash || p.key !== seal.key_id)) {
    seals.push('the stored seal differs from what was signed');
  }
  if (file) {
    if (seal.sha256 !== file.sha256) files.push('the file received differs from the file that was sealed (SHA-256)');
    else if (Number(seal.size_bytes) !== Number(file.size)) files.push('the file received has a different size than the sealed file');
  }
  return { seal: seals, file: files };
}

const shapeOf = (b) => ({
  mnvr_camera_id: Number(b.mnvr_camera_id), seq: Number(b.seq), file_name: String(b.file_name || ''), sha256: String(b.sha256 || ''), size_bytes: Number(b.size_bytes),
  payload: String(b.payload || ''), prev_hash: String(b.prev_hash || ''), seal_hash: String(b.seal_hash || ''), key_id: String(b.key_id || ''), signature: String(b.signature || ''),
  sealed_at: b.sealed_at ? String(b.sealed_at) : null, public_key_pem: String(b.public_key_pem || ''),
});

/**
 * CMS only. A segment is registered (or registered again) with its seal: check it and keep it. Never refuses the footage - a seal that does
 * not hold up is recorded as such (and audited) so the console and the RPF show it, instead of the segment silently going missing.
 */
async function attach(pool, segmentId, body) {
  if (!body || typeof body !== 'object') return null;
  const { rows } = await pool.query(`SELECT id, nvr_id, camera_id, sha256, size_bytes, seal, seal_status FROM video_segment WHERE id = $1`, [segmentId]);
  const s = rows[0]; if (!s) return null;
  const seal = shapeOf(body);
  if (s.seal && s.seal.seal_hash === seal.seal_hash && s.seal_status === 'verified') return s.seal_status; // already filed and fine
  const r = verifySeal(seal, { sha256: s.sha256, size: s.size_bytes });
  const problems = [...r.seal, ...r.file];
  let status = r.seal.length ? 'invalid' : r.file.length ? 'file_mismatch' : 'verified';
  let chain = 'unchecked';
  if (status !== 'invalid') {
    const at = (seq) => pool.query(
      `SELECT seal->>'seal_hash' AS h, seal->>'prev_hash' AS p FROM video_segment
        WHERE nvr_id = $1 AND seal IS NOT NULL AND (seal->>'mnvr_camera_id')::int = $2 AND (seal->>'seq')::bigint = $3 AND id <> $4 LIMIT 1`, [s.nvr_id, seal.mnvr_camera_id, seq, s.id]);
    const [prev, next] = await Promise.all([seal.seq > 1 ? at(seal.seq - 1) : { rows: [] }, at(seal.seq + 1)]);
    const links = [];
    if (seal.seq === 1) links.push(seal.prev_hash === GENESIS);
    if (prev.rows[0]) links.push(prev.rows[0].h === seal.prev_hash);
    if (next.rows[0]) links.push(next.rows[0].p === seal.seal_hash);
    chain = !links.length ? 'unchecked' : links.every(Boolean) ? 'linked' : 'broken';
    if (chain === 'broken') { problems.push('the seal does not link to its neighbouring seals of this camera'); if (status === 'verified') status = 'chain_broken'; }
    if (status === 'verified') { // the unit keeps signing with the key it used before; a new key is allowed but flagged
      const k = await pool.query(`SELECT DISTINCT seal->>'key_id' AS k FROM video_segment WHERE nvr_id = $1 AND seal_status = 'verified' AND seal IS NOT NULL AND id <> $2 LIMIT 5`, [s.nvr_id, s.id]);
      if (k.rows.length && !k.rows.some((x) => x.k === seal.key_id)) { status = 'key_changed'; problems.push(`this M-NVR signed with key ${k.rows.map((x) => x.k).join(', ')} before; now ${seal.key_id}`); }
    }
  }
  await pool.query(`UPDATE video_segment SET seal = $2, seal_status = $3, seal_chain = $4, seal_checked_at = now() WHERE id = $1`, [segmentId, JSON.stringify({ ...seal, problems }), status, chain]);
  if (!['verified'].includes(status)) {
    console.warn(`segment #${segmentId} (${seal.file_name}): integrity seal ${status.toUpperCase()}: ${problems.join('; ')}`);
    try { await require('./audit').audit(null, { user: null, action: 'segment.seal_problem', entity: 'video_segment', entityId: segmentId, details: { status, problems, seq: seal.seq, key_id: seal.key_id } }); } catch (_) { /* audit is best-effort here */ }
  }
  return status;
}

/** What one segment's seal means right now (the stored seal is checked again, so a changed row shows). */
function segmentView(row) {
  const seal = row.seal;
  const base = { segment_id: Number(row.segment_id), start: row.start_time, end: row.end_time, size_bytes: row.size_bytes != null ? Number(row.size_bytes) : null };
  if (!seal) return { ...base, status: 'unsealed', problems: ['the M-NVR had not sealed this recording when it was sent'] };
  const r = verifySeal(seal, { sha256: row.received_sha256, size: row.size_bytes });
  let status = r.seal.length ? 'invalid' : r.file.length ? 'altered' : 'verified';
  const problems = [...r.seal, ...r.file];
  if (status === 'verified' && row.seal_chain === 'broken') { status = 'chain_broken'; problems.push('the seal does not link to its neighbouring seals of this camera'); }
  const warn = status === 'verified' && row.seal_status === 'key_changed' ? 'the M-NVR signed with a different key than before' : null;
  return { ...base, status, problems, warning: warn, chain: row.seal_chain || 'unchecked', seq: Number(seal.seq), file: seal.file_name, sha256: seal.sha256, seal_hash: seal.seal_hash, key_id: seal.key_id, signed_at: seal.sealed_at, mnvr_camera_id: seal.mnvr_camera_id };
}

const BAD = new Set(['invalid', 'altered', 'chain_broken']);
/** The integrity of one recording from its segment views. */
function summarise(views) {
  if (!views.length) return { state: 'unknown', count: 0, sealed: 0, hash: null, hash_kind: null, segments: [], key_ids: [], text: 'The segments this recording was built from are not in the catalogue' };
  const sealed = views.filter((v) => v.status !== 'unsealed');
  const bad = views.filter((v) => BAD.has(v.status));
  const state = bad.length ? 'bad' : !sealed.length ? 'unsealed' : sealed.length < views.length ? 'partial' : 'verified';
  const hash = !sealed.length ? null : views.length === 1 ? sealed[0].sha256 : sha(sealed.map((v) => v.seal_hash).join('\n'));
  const text = {
    verified: views.length === 1 ? 'Sealed by the M-NVR; the seal and the received file check out' : `All ${views.length} segments are sealed by the M-NVR and check out`,
    partial: `${sealed.length} of ${views.length} segments are sealed by the M-NVR; the rest were sent before they were sealed`,
    unsealed: 'The M-NVR had not sealed this recording when it was sent (older recording, or sealing was off)',
    bad: `${bad.length} of ${views.length} segment${views.length === 1 ? '' : 's'} FAILED the integrity check: ${[...new Set(bad.flatMap((v) => v.problems))].join('; ')}`,
  }[state];
  return { state, count: views.length, sealed: sealed.length, bad: bad.length, hash, hash_kind: !hash ? null : views.length === 1 ? 'segment' : 'manifest', segments: views, key_ids: [...new Set(sealed.map((v) => v.key_id))], warnings: [...new Set(views.map((v) => v.warning).filter(Boolean))], text };
}

/** footage id -> integrity, for any number of delivered recordings in ONE query. Read-only; tolerates a database without the seal columns. */
async function load(pool, footageIds) {
  const ids = [...new Set((footageIds || []).map(Number).filter(Number.isInteger))];
  const out = new Map(ids.map((id) => [id, summarise([])]));
  if (!ids.length) return out;
  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT g.footage_id, s.id AS segment_id, s.start_time, s.end_time, s.size_bytes, s.sha256 AS received_sha256, s.seal, s.seal_status, s.seal_chain
         FROM unnest($1::bigint[]) AS g(footage_id)
        CROSS JOIN LATERAL footage_segments(g.footage_id) AS fs(segment_id)
         JOIN video_segment s ON s.id = fs.segment_id
        ORDER BY g.footage_id, s.start_time`, [ids]));
  } catch (e) { // migration 016 not applied yet / no right to read: show "unknown" rather than break the page
    console.warn(`video integrity seals unavailable: ${e.message}`);
    return out;
  }
  const by = new Map();
  for (const r of rows) { if (!by.has(r.footage_id)) by.set(r.footage_id, []); by.get(r.footage_id).push(segmentView(r)); }
  for (const [id, v] of by) out.set(Number(id), summarise(v));
  return out;
}

/** Put `integrity` on rows that have a footage id (footage list rows: `id`; evidence rows: `footage_id`). */
async function attachTo(pool, rows, idField = 'footage_id') {
  const m = await load(pool, rows.map((r) => r[idField]));
  return rows.map((r) => ({ ...r, integrity: m.get(Number(r[idField])) || summarise([]) }));
}

/**
 * CMS only: re-hash the stored segment files of a recording against the sealed hashes (what "Verify now" does for the footage).
 * Returns check lines [{ ok, text }].
 */
async function recheck(pool, footageId) {
  const { absPath, exists, sha256File } = require('./fsutil');
  const { rows } = await pool.query(
    `SELECT s.id AS segment_id, s.object_key, s.start_time, s.end_time, s.size_bytes, s.sha256 AS received_sha256, s.seal, s.seal_status, s.seal_chain
       FROM footage_segments($1) fs JOIN video_segment s ON s.id = fs.segment_id ORDER BY s.start_time`, [footageId]);
  const lines = [];
  if (!rows.length) return [{ ok: null, text: 'No segments are catalogued for this recording, so there is no M-NVR seal to check it against' }];
  let good = 0; let bad = 0; let none = 0; let gone = 0;
  for (const r of rows) {
    const v = segmentView(r);
    if (v.status === 'unsealed') { none++; continue; }
    if (BAD.has(v.status)) { bad++; lines.push({ ok: false, text: `Segment ${v.file} (seal ${v.seq}): ${v.problems.join('; ')}` }); continue; }
    const f = absPath(r.object_key);
    if (!exists(f)) { gone++; continue; } // the segment file may have been cleared after the recording was delivered; the seal still stands
    const now = await sha256File(f);
    if (now !== v.sha256) { bad++; lines.push({ ok: false, text: `Segment ${v.file} (seal ${v.seq}) is stored here with SHA-256 ${now.slice(0, 16)}..., the M-NVR sealed ${v.sha256.slice(0, 16)}...` }); } else good++;
  }
  if (good) lines.unshift({ ok: !bad, text: `${good} stored segment${good === 1 ? '' : 's'} re-hashed and equal to the hash the M-NVR sealed${bad ? ` (${bad} did not)` : ''}` });
  if (gone) lines.push({ ok: null, text: `${gone} segment file${gone === 1 ? ' is' : 's are'} no longer stored here; their seals are still checked` });
  if (none) lines.push({ ok: null, text: `${none} segment${none === 1 ? ' was' : 's were'} sent before the M-NVR sealed ${none === 1 ? 'it' : 'them'}` });
  if (!good && !bad && !none && !gone) lines.push({ ok: true, text: 'Seals checked' });
  return lines;
}

module.exports = { verifySeal, attach, load, attachTo, segmentView, summarise, recheck, GENESIS };
