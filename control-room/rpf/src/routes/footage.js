const express = require("express");
const crypto = require("crypto");
const { pool, withTransaction } = require("../db");
const seals = require("../services/sealService");
const config = require("../config");
const { FOOTAGE_SELECT } = require("../services/requests");
const {
  resolveFootageFile,
  playableInBrowser,
  diagnose,
} = require("../services/storage");
const { postScopeSql, canSeePost } = require("../services/scope");
const { audit } = require("../services/audit");
const {
  parseId,
  parseLimit,
  parseTs,
  requireText,
  rangeSql,
  likeSql,
  trainSql,
  mnvrSql,
} = require("../services/util");
const {
  HttpError,
  badRequest,
  notFound,
  conflict,
  wrap,
} = require("../errors");
const { hasFfmpeg } = require("../services/clip");
const localEvidence = require("../services/localEvidence");
const protection = require("../services/evidenceProtection");

const router = express.Router();

async function loadScoped(user, id) {
  const { rows } = await pool.query(`${FOOTAGE_SELECT} WHERE f.id = $1`, [id]);
  const f = rows[0];
  if (!f || !canSeePost(user, f.post_id, f.zone_id))
    throw notFound("footage not found");
  return f;
}

const TRAIN_COL = "COALESCE(f.train_no, n.train_no)";
const MNVR = { uid: "n.mnvr_uid", name: "n.name", no: "COALESCE(f.unit_no, n.unit_no, n.id)" };

/**
 * GET /api/footage?q=&train_no=&from=&to=&date_by=recorded|delivered&flagged=yes|no&limit=
 * Footage CMS has delivered to the caller's post. from/to are ISO timestamps (from inclusive, to exclusive) made by the
 * dashboard from the officer's calendar days. `q` also matches the SHA-256 or the file name.
 */
router.get(
  "/",
  wrap(async (req, res) => {
    const params = [];
    const where = [postScopeSql(req.user, "p", params)];
    const q = req.query;
    trainSql(where, params, q.train_no, TRAIN_COL);
    mnvrSql(where, params, q.mnvr, MNVR);
    rangeSql(
      where,
      params,
      q.from,
      q.to,
      q.date_by === "delivered"
        ? "f.delivered_at"
        : "COALESCE(f.start_time, r.window_start)",
    );
    likeSql(where, params, q.q, [
      "f.id",
      "f.video_request_id",
      "(SELECT string_agg(sg.seal->>'sha256', ' ') FROM footage_segments(f.id) fs JOIN video_segment sg ON sg.id = fs.segment_id)",
      "f.file_name",
      "c.name",
      "n.name",
      "n.mnvr_uid",
      TRAIN_COL,
    ]);
    if (q.flagged === "yes")
      where.push(
        `EXISTS (SELECT 1 FROM evidence_flag e WHERE e.footage_id = f.id AND e.status = 'active')`,
      );
    if (q.flagged === "no")
      where.push(
        `NOT EXISTS (SELECT 1 FROM evidence_flag e WHERE e.footage_id = f.id AND e.status = 'active')`,
      );
    const limit = parseLimit(q.limit);
    const { rows } = await pool.query(
      `${FOOTAGE_SELECT} WHERE ${where.join(" AND ")} ORDER BY COALESCE(f.start_time, r.window_start) DESC, f.id DESC LIMIT ${limit}`,
      params,
    );
    res.json(
      (await seals.attachTo(pool, rows, "id")).map((f) => ({ ...f, playable: playableInBrowser(f.format) })),
    );
  }),
);

/** GET /api/footage/trains - the train numbers this post has footage of: the choices offered while typing a train number. */
router.get(
  "/trains",
  wrap(async (req, res) => {
    const params = [];
    const { rows } = await pool.query(
      `SELECT DISTINCT ${TRAIN_COL} AS train_no
         FROM delivered_footage f JOIN video_request r ON r.id = f.video_request_id JOIN rpf_post p ON p.id = r.post_id
         JOIN camera c ON c.id = r.camera_id JOIN nvr_unit n ON n.id = c.nvr_id
        WHERE ${postScopeSql(req.user, "p", params)} AND ${TRAIN_COL} IS NOT NULL ORDER BY 1 LIMIT 1000`,
      params,
    );
    res.json(rows.map((x) => x.train_no));
  }),
);

/** GET /api/footage/mnvrs - the M-NVRs (unique id + name) this post has footage of: the choices offered while typing an M-NVR. */
router.get(
  "/mnvrs",
  wrap(async (req, res) => {
    const params = [];
    const { rows } = await pool.query(
      `SELECT DISTINCT n.mnvr_uid AS uid, n.name
         FROM delivered_footage f JOIN video_request r ON r.id = f.video_request_id JOIN rpf_post p ON p.id = r.post_id
         JOIN camera c ON c.id = r.camera_id JOIN nvr_unit n ON n.id = c.nvr_id
        WHERE ${postScopeSql(req.user, "p", params)} ORDER BY 1 LIMIT 1000`,
      params,
    );
    res.json(rows);
  }),
);

router.get(
  "/:id",
  wrap(async (req, res) => {
    const f = await loadScoped(req.user, parseId(req.params.id));
    const { rows: flags } = await pool.query(
      `SELECT e.id, e.retention, e.retain_from, e.retain_to, e.justification, e.status, e.flagged_at, u.username AS flagged_by_username,
            e.section_start_s, e.section_end_s, e.section_from, e.section_to, e.archive_status, e.archived_at, e.ext_status,
            CASE WHEN e.retention = 'permanent' OR e.retain_to IS NULL THEN NULL ELSE CEIL(EXTRACT(EPOCH FROM (e.retain_to - now())) / 86400.0)::int END AS days_left
       FROM evidence_flag e JOIN users u ON u.id = e.flagged_by
      WHERE e.footage_id = $1 ORDER BY e.id DESC`,
      [f.id],
    );
    res.json({
      footage: { ...f, playable: playableInBrowser(f.format) },
      flags,
    });
  }),
);

/**
 * POST /api/footage/:id/access { purpose: 'view' | 'download', start_s?, end_s? }
 * Issues a short-lived link (a video_access_grant with only the token hash stored) and writes the
 * VIEW/DOWNLOAD entry to the audit log. Nothing is served without a grant, so nothing is served
 * without a log entry. With start_s/end_s a download is just that section of the file (stream-copied,
 * not re-encoded); the range is recorded in the audit entry.
 */
router.post(
  "/:id/access",
  wrap(async (req, res) => {
    const f = await loadScoped(req.user, parseId(req.params.id));
    const body = req.body || {};
    const purpose = body.purpose;
    if (!["view", "download"].includes(purpose))
      throw badRequest("purpose must be 'view' or 'download'");

    let clip = null;
    if (body.start_s != null || body.end_s != null) {
      if (purpose !== "download")
        throw badRequest("a section can only be requested for download");
      clip = parseSection(body.start_s, body.end_s, f.duration_s);
      if (!(await hasFfmpeg()))
        throw new HttpError(
          501,
          "cutting a section needs ffmpeg on the RPF server; download the whole file instead",
        );
    }

    // Fail here, clearly, if the file is not reachable from this host.
    const { rows: pathRows } = await pool.query(
      "SELECT storage_path FROM delivered_footage WHERE id = $1",
      [f.id],
    );
    const file = await resolveFootageFile(pathRows[0].storage_path, f.sha256);
    if (!file)
      throw notFound(
        `footage file is not reachable from the RPF server [lookup v3] ${await diagnose(pathRows[0].storage_path)}`,
      );

    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + config.footageLinkMinutes * 60000);

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO video_access_grant (request_id, user_id, token_hash, expires_at, footage_id, clip_start_s, clip_end_s, purpose)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          f.request_id,
          req.user.id,
          tokenHash,
          expiresAt,
          f.id,
          clip && clip.start,
          clip && clip.end,
          purpose,
        ],
      );
      await audit(client, {
        user: req.user,
        action:
          purpose === "view"
            ? "footage.view"
            : clip
              ? "footage.download.section"
              : "footage.download",
        entity: "delivered_footage",
        entityId: f.id,
        zoneId: f.zone_id,
        details: {
          request_id: f.request_id,
          post_id: f.post_id,
          sha256: f.sha256,
          ...(clip ? { start_s: clip.start, end_s: clip.end } : {}),
        },
      });
    });

    res.json({
      url: `/api/media/${f.id}?token=${token}${purpose === "download" ? "&download=1" : ""}`,
      expires_at: expiresAt,
      format: clip ? "MP4" : f.format,
      playable: playableInBrowser(f.format),
      section: clip,
    });
  }),
);

/** Offsets are seconds from the start of the delivered file. */
function parseSection(startRaw, endRaw, duration) {
  const start = Number(startRaw);
  const end = Number(endRaw);
  if (!Number.isFinite(start) || !Number.isFinite(end))
    throw badRequest(
      "start_s and end_s must be numbers (seconds from the start of the file)",
    );
  if (start < 0) throw badRequest("start_s cannot be negative");
  if (end <= start) throw badRequest("end_s must be after start_s");
  if (end - start < 1)
    throw badRequest("a section must be at least 1 second long");
  if (duration != null && start >= duration)
    throw badRequest(
      `start_s is beyond the end of the footage (${Math.round(duration)} s long)`,
    );
  if (duration != null && end > duration + 0.5)
    throw badRequest(
      `end_s is beyond the end of the footage (${Math.round(duration)} s long)`,
    );
  return {
    start: Math.round(start * 100) / 100,
    end:
      duration != null
        ? Math.min(Math.round(end * 100) / 100, duration)
        : Math.round(end * 100) / 100,
  };
}

/**
 * POST /api/footage/:id/flag { justification, retention: 'permanent' | 'timed', retain_to? | retain_days?, start_s?, end_s? }
 * Flags delivered footage - the whole file or one SECTION of it - for retention beyond the normal 30-day
 * policy (Cl. 3.15.6.2). The officer chooses the timeline: retention 'permanent' keeps it for the life of the
 * record; 'timed' keeps it until a date (retain_to) or for a number of days from now (retain_days); when neither is
 * given DEFAULT_RETENTION_DAYS applies. CMS copies the section to permanent storage and its retention job never
 * deletes anything under an active flag. Justification is mandatory.
 */
router.post(
  "/:id/flag",
  wrap(async (req, res) => {
    const f = await loadScoped(req.user, parseId(req.params.id));
    if (f.post_id !== req.user.post_id) throw notFound("footage not found");
    const body = req.body || {};
    const justification = requireText(body.justification, "justification");
    const retention = body.retention === "permanent" ? "permanent" : "timed";
    const storage = ["cms", "local", "both"].includes(body.storage)
      ? body.storage
      : "cms"; // where the recording is kept

    const from = new Date();
    let to = null;
    if (retention === "timed") {
      if (body.retain_days != null && body.retain_days !== "") {
        const n = Number(body.retain_days);
        if (!Number.isInteger(n) || n < 1 || n > config.maxRetentionDays)
          throw badRequest(
            `retain_days must be a whole number of days from 1 to ${config.maxRetentionDays}`,
          );
        to = new Date(from.getTime() + n * 86400000);
      } else if (body.retain_to) {
        to = parseTs(body.retain_to, "retain_to");
      } else {
        to = new Date(from.getTime() + config.defaultRetentionDays * 86400000);
      }
      if (to <= from) throw badRequest("retain_to is already in the past");
      if (to > new Date(from.getTime() + config.maxRetentionDays * 86400000))
        throw badRequest(
          `the retention cannot be longer than ${config.maxRetentionDays} days; choose "for life" instead`,
        );
    }

    let section = null;
    if (body.start_s != null || body.end_s != null)
      section = parseSection(body.start_s, body.end_s, f.duration_s);
    const base = f.start_time
      ? new Date(f.start_time)
      : new Date(f.window_start);
    const sectionFrom = section
      ? new Date(base.getTime() + section.start * 1000)
      : null;
    const sectionTo = section
      ? new Date(base.getTime() + section.end * 1000)
      : null;

    // 'whole' (EVIDENCE_COPY in config/control-room.conf, the default): the CMS archive copy and this post's copy are byte-for-byte copies of
    // the delivered file, so all three SHA-256 are the same; the flagged section is kept as markers. 'section': only the cut-out is kept.
    const copyKind = section && String(process.env.EVIDENCE_COPY || "whole").toLowerCase() === "section" ? "section" : "whole";
    // A local copy is made BEFORE the flag row is written, so a failure (no ffmpeg, file missing) leaves nothing half-flagged.
    let tmpLocal = null;
    let localNote = null;
    if (storage !== "cms") {
      const { rows: sp } = await pool.query(
        "SELECT id, storage_path FROM delivered_footage WHERE id = $1",
        [f.id],
      );
      const prep = await localEvidence.prepare(sp[0], copyKind === "section" ? section : null);
      tmpLocal = prep.tmp;
      localNote = prep.why;
    }

    let flag;
    try {
      flag = await withTransaction(async (client) => {
        const { rows: dup } = await client.query(
          `SELECT id FROM evidence_flag WHERE footage_id = $1 AND status = 'active'
          AND section_start_s IS NOT DISTINCT FROM $2 AND section_end_s IS NOT DISTINCT FROM $3 AND retention = $4 AND storage = $5 LIMIT 1`,
          [
            f.id,
            section && section.start,
            section && section.end,
            retention,
            storage,
          ],
        );
        if (dup.length)
          throw conflict(
            `flag #${dup[0].id} already covers exactly this ${section ? "section" : "footage"}`,
          );

        const { rows: link } = await client.query(
          `SELECT r.incident_id AS rid, (SELECT i.id FROM incident i JOIN alert_delivery d ON d.id = i.alert_delivery_id
                                      WHERE d.alert_id = r.alert_id AND i.post_id = r.post_id ORDER BY i.id LIMIT 1) AS via_alert
         FROM video_request r WHERE r.id = $1`,
          [f.request_id],
        );
        const incidentId = link[0].rid || link[0].via_alert || null;

        const { rows } = await client.query(
          `INSERT INTO evidence_flag (footage_id, retention, retain_from, retain_to, justification, flagged_by, section_start_s, section_end_s, section_from, section_to, incident_id, storage, archive_status, copy_kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id, retention, retain_from, retain_to, status, flagged_at, archive_status, storage`,
          [
            f.id,
            retention,
            from,
            to,
            justification,
            req.user.id,
            section && section.start,
            section && section.end,
            sectionFrom,
            sectionTo,
            incidentId,
            storage,
            storage === "local" ? "not_requested" : "pending",
            copyKind,
          ],
        );
        // seal it (the facts that make it evidence, signed with a key outside the database) and start its chain of custody
        const seal = await protection.sealNew(client, rows[0].id);
        await protection.custody(client, {
          flagId: rows[0].id,
          footageId: f.id,
          action: "flagged",
          user: req.user,
          detail: { retention, retain_to: to, storage, copy_kind: copyKind, section, sha256: f.sha256, sealed: !!seal, justification },
        });
        await audit(client, {
          user: req.user,
          action: "footage.flag",
          entity: "evidence_flag",
          entityId: rows[0].id,
          zoneId: f.zone_id,
          details: {
            footage_id: f.id,
            retention,
            retain_to: to,
            storage,
            section,
            incident_id: incidentId,
          },
        });
        return rows[0];
      });
    } catch (e) {
      if (tmpLocal) localEvidence.discard(tmpLocal);
      throw e;
    }

    // Local copy: move it into the post's store and record where it is. Failure here is reported, never hidden.
    let localError = null;
    if (tmpLocal) {
      try {
        const cam = await pool.query(
          `SELECT c.name AS camera_name, n.name AS nvr_name, n.train_no, u.username FROM video_request r JOIN camera c ON c.id = r.camera_id JOIN nvr_unit n ON n.id = c.nvr_id JOIN users u ON u.id = $2 WHERE r.id = $1`,
          [f.request_id, req.user.id],
        );
        const saved = await localEvidence.finalize(tmpLocal, flag, {
          post_id: f.post_id,
          post_name: f.post_name,
          footage_id: f.id,
          request_id: f.request_id,
          incident_id: null,
          camera: cam.rows[0] && cam.rows[0].camera_name,
          nvr: cam.rows[0] && cam.rows[0].nvr_name,
          train_no: cam.rows[0] && cam.rows[0].train_no,
          footage_start: f.start_time || f.window_start,
          section_start_s: section && section.start,
          section_end_s: section && section.end,
          section_from: sectionFrom,
          section_to: sectionTo,
          // everything the officer entered at the RPF
          entered: {
            retention,
            retain_until: to,
            storage,
            justification,
            flagged_by: cam.rows[0] && cam.rows[0].username,
            flagged_at: flag.flagged_at,
          },
          source_footage_sha256: f.sha256,
          ...(localNote ? { saved_whole_recording_because: localNote } : {}),
        });
        await pool.query(
          `UPDATE evidence_flag SET local_path = $2, local_sha256 = $3, local_size_bytes = $4, local_saved_at = now(), local_error = NULL WHERE id = $1`,
          [flag.id, saved.rel, saved.sha256, saved.size],
        );
        await audit(null, {
          user: req.user,
          action: "evidence.local_save",
          entity: "evidence_flag",
          entityId: flag.id,
          zoneId: f.zone_id,
          details: { path: saved.rel, size: saved.size, sha256: saved.sha256 },
        });
        protection.lock(localEvidence.localAbs(saved.rel)); // read-only from now on
        await protection.custody(null, { flagId: flag.id, footageId: f.id, action: "local_copy_saved", user: req.user, detail: { path: saved.rel, size: saved.size, sha256: saved.sha256 } });
        flag.local_saved = true;
      } catch (e) {
        localEvidence.discard(tmpLocal);
        localError = String(e.message).slice(0, 300);
        await pool
          .query(`UPDATE evidence_flag SET local_error = $2 WHERE id = $1`, [
            flag.id,
            localError,
          ])
          .catch(() => {});
      }
    }
    res
      .status(201)
      .json({
        ...flag,
        local_error: localError,
        local_note: localError ? null : localNote,
      });
  }),
);

module.exports = router;
