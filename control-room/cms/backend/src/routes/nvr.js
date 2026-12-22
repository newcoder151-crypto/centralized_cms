/**
 * M-NVR -> CMS interface. Everything here is called BY the train unit:
 *   POST /heartbeat            position, health, GPS track  ->  returns waiting commands
 *   POST /alerts               alert with GPS + original event time (idempotent)
 *   POST /segments             announce a recorded segment (catalogue entry)
 *   PUT  /segments/:id/chunks/:n   upload a chunk (resumable)
 *   POST /segments/:id/complete    verify + store
 *   GET  /commands, POST /commands/:id/(ack|done|fail)
 * The unit authenticates with its certificate fingerprint (mTLS at the gateway in production).
 */
const express = require("express");
const { pool, withTransaction } = require("../db");
const config = require("../config");
const settings = require("../services/settings");
const { audit } = require("../services/audit");
const { requireNvr, restoreRemoved } = require("../middleware/auth");
const { ingestAlert } = require("../services/alertService");
const seg = require("../services/segmentService");
const reqs = require("../services/requestService");
const { parseId } = require("../services/util");
const live = require("../services/live");
const {
  badRequest,
  notFound,
  conflict,
  forbidden,
  unauthorized,
  HttpError,
  wrap,
} = require("../errors");

const router = express.Router();

/** The train / M-NVR number a unit declares (over HTTP, together with its cameras): validated, then applied to its row. */
async function applyIdentity(nvrId, ib) {
  const trainNo =
    typeof ib.train_no === "string" ? ib.train_no.trim().slice(0, 60) : "";
  const wantUnit =
    ib.unit_no == null || ib.unit_no === "" ? null : Number(ib.unit_no);
  if (
    wantUnit != null &&
    (!Number.isInteger(wantUnit) || wantUnit < 1 || wantUnit > 99)
  )
    throw badRequest("unit_no must be 1..99");
  if (!trainNo && wantUnit == null) return;
  try {
    if (wantUnit != null)
      await pool.query(
        `UPDATE nvr_unit SET train_no = COALESCE(NULLIF($3::text, ''), train_no), unit_no = $2::int WHERE id = $1 AND (unit_no IS DISTINCT FROM $2::int OR ($3::text <> '' AND train_no IS DISTINCT FROM $3::text))`,
        [nvrId, wantUnit, trainNo],
      );
    else
      await pool.query(
        `UPDATE nvr_unit SET train_no = $2::text, unit_no = NULL WHERE id = $1 AND train_no IS DISTINCT FROM $2::text`,
        [nvrId, trainNo],
      ); // a different train: re-numbered by the next sync
  } catch (e) {
    if (e.code !== "23505") throw e;
    // The number the unit asked for is taken by another unit of the train: the CMS decides. A unit that already has a number keeps it;
    // a new one gets the lowest free number. (The unit's permanent id is mnvr_uid, given by the CMS - the number is only its place in the train.)
    await pool.query(
      `UPDATE nvr_unit SET train_no = COALESCE(NULLIF($2::text, ''), train_no),
              unit_no = COALESCE(unit_no, (SELECT MIN(g) FROM generate_series(1, 99) g WHERE NOT EXISTS
                (SELECT 1 FROM nvr_unit x WHERE lower(btrim(x.train_no)) = lower(btrim(COALESCE(NULLIF($2::text, ''), nvr_unit.train_no))) AND x.unit_no = g))) WHERE id = $1`,
      [nvrId, trainNo],
    );
  }
}
const clientIp = (req) =>
  String(req.ip || req.socket.remoteAddress || "").replace(/^::ffff:/, "");

/**
 * POST /enroll { fingerprint, name, train_no?, unit_no?, zone? } - the one call a unit makes WITHOUT being known yet (everything else needs its
 * fingerprint to be registered). It is how a new M-NVR appears in the fleet by itself:
 *   - its fingerprint is already known            -> nothing changes
 *   - a unit of that NAME was registered in the console and is still waiting -> the unit claims it
 *   - otherwise a NEW unit is added (name made unique: 'MNVR-001 (2)'), never taking over another unit's row - unless auto-enrolment is switched off.
 * An optional shared secret (NVR_ENROLL_KEY) can be required.
 */
router.post(
  "/enroll",
  wrap(async (req, res) => {
    if (config.nvrEnrollKey && req.get("x-enroll-key") !== config.nvrEnrollKey)
      throw unauthorized("wrong or missing enrolment key");
    const b = req.body || {};
    const fp = typeof b.fingerprint === "string" ? b.fingerprint.trim() : "";
    if (fp.length < 16 || fp.length > 200 || fp.startsWith("pending-"))
      throw badRequest("fingerprint is required");
    const name =
      (typeof b.name === "string" ? b.name.trim() : "").slice(0, 70) || "MNVR";
    const attempt = () =>
      withTransaction(async (client) => {
        let { rows } = await client.query(
          "SELECT id, mnvr_uid, name, status, current_zone_id FROM nvr_unit WHERE cert_fingerprint = $1",
          [fp],
        );
        if (rows[0]) {
          if (rows[0].status !== "removed") return { ...rows[0], how: "known" };
          if (!(await settings.get("reenrol_removed_nvr")))
            throw forbidden("NVR is removed");
          const back = await restoreRemoved(rows[0].id);
          return { ...rows[0], ...(back || {}), how: "restored" };
        }
        ({ rows } = await client.query(
          `SELECT id, mnvr_uid, name, status, current_zone_id FROM nvr_unit WHERE lower(name) = lower($1) AND cert_fingerprint LIKE 'pending-%' AND status <> 'removed' FOR UPDATE`,
          [name],
        ));
        if (rows[0]) {
          await client.query(
            "UPDATE nvr_unit SET cert_fingerprint = $2 WHERE id = $1",
            [rows[0].id, fp],
          );
          await audit(client, {
            user: null,
            action: "nvr.claim",
            entity: "nvr_unit",
            entityId: rows[0].id,
            zoneId: rows[0].current_zone_id,
            details: { name, from: clientIp(req) },
          });
          return { ...rows[0], how: "claimed" };
        }
        if (!(await settings.get("auto_enroll_nvr")))
          throw forbidden(
            `automatic enrolment is switched off - register this M-NVR in the CMS console first (Fleet -> Register NVR, name '${name}')`,
          );
        const zones = (
          await client.query("SELECT id, name FROM zone ORDER BY id")
        ).rows;
        if (!zones.length)
          throw conflict(
            "the CMS has no zones yet - create one in the console first",
          );
        const zone =
          (typeof b.zone === "string" &&
            zones.find((z) => z.name === b.zone)) ||
          zones[0];
        // The unit may already have its id on another CMS (it was enrolled there). Never make a second one: with shared data the unit is about to
        // arrive here (the M-NVR retries in a moment); without shared data this CMS uses the id that CMS gave.
        const known = await require("../services/mnvrIds").lookupInCluster(fp);
        if (known) {
          if (await require("../services/cluster").isClustered())
            throw new HttpError(503, "this M-NVR is already known to the CMS cluster - its record is being shared with this CMS, retry in a few seconds");
          await require("../services/mnvrIds").preassign(client, known);
        }
        let unique = name;
        for (
          let n = 2;
          (
            await client.query(
              "SELECT 1 FROM nvr_unit WHERE lower(name) = lower($1)",
              [unique],
            )
          ).rowCount;
          n++
        )
          unique = `${name} (${n})`;
        const ins = await client.query(
          `INSERT INTO nvr_unit (name, cert_fingerprint, current_zone_id) VALUES ($1,$2,$3) RETURNING id, mnvr_uid, name, status, current_zone_id`,
          [unique, fp, zone.id],
        );
        await client.query(
          `INSERT INTO nvr_zone_assignment (nvr_id, zone_id, assigned_from) VALUES ($1,$2, now() - interval '1 day')`,
          [ins.rows[0].id, zone.id],
        );
        await audit(client, {
          user: null,
          action: "nvr.enrol",
          entity: "nvr_unit",
          entityId: ins.rows[0].id,
          zoneId: zone.id,
          details: { name: unique, asked_name: name, from: clientIp(req) },
        });
        return { ...ins.rows[0], how: "new" };
      });
    let u;
    try {
      u = await attempt();
    } catch (e) {
      if (e.code === "23505") u = await attempt();
      else throw e;
    } // two enrolments of one unit at once
    await applyIdentity(u.id, b);
    await pool.query(
      `UPDATE nvr_unit SET last_seen = now(), health = COALESCE(health, '{}'::jsonb) || jsonb_build_object('ip', $2::text) WHERE id = $1`,
      [u.id, clientIp(req)],
    );
    res
      .status(u.how === "new" ? 201 : 200)
      .json({
        id: u.id,
        mnvr_uid: u.mnvr_uid,
        name: u.name,
        status: u.status,
        zone_id: u.current_zone_id,
        enrolled: u.how,
      });
  }),
);

router.use(requireNvr);
router.use(
  wrap(async (req, res, next) => {
    // any contact counts as "seen"
    await pool.query(
      `UPDATE nvr_unit SET last_seen = now(), home_node = COALESCE((SELECT node_no FROM cms_cluster_config WHERE id = 1), home_node) WHERE id = $1 AND (last_seen IS NULL OR last_seen < now() - interval '3 seconds' OR home_node IS DISTINCT FROM COALESCE((SELECT node_no FROM cms_cluster_config WHERE id = 1), home_node))`,
      [req.nvr.id],
    );
    next();
  }),
);

// Every command carries who it is for in the naming convention (train no., M-NVR no., camera no.), so the unit logs and
// labels its transfer the way the CMS will name the footage. A unit gets ALL its waiting commands at once - one per camera
// of a train request - the moment it connects.
async function waitingCommands(nvrId, markSent) {
  // a settings change that waited longer than the operator allowed is withdrawn instead of being applied late
  await pool.query(
    `UPDATE nvr_command SET status='cancelled', completed_at=now(), result='{"error":"expired before the unit connected"}'::jsonb
      WHERE nvr_id=$1 AND status IN ('queued','sent') AND payload ? 'expires_at' AND (payload->>'expires_at')::timestamptz < now()`,
    [nvrId],
  );
  if (markSent)
    await pool.query(
      `UPDATE nvr_command SET status='sent', sent_at=now() WHERE nvr_id=$1 AND status='queued'`,
      [nvrId],
    );
  const { rows } = await pool.query(
    `SELECT m.id, m.kind, m.camera_id, m.window_start, m.window_end, m.request_id, m.train_request_id, m.status, m.payload, m.batch_ref,
            n.train_no, COALESCE(n.unit_no, n.id) AS unit_no, COALESCE(c.mnvr_camera_id, c.id) AS camera_no, c.name AS camera_name, c.mnvr_camera_id
       FROM nvr_command m
       JOIN nvr_unit n ON n.id = m.nvr_id
       LEFT JOIN camera c ON c.id = m.camera_id
      WHERE m.nvr_id = $1 AND m.status IN ('queued','sent','acked') ORDER BY m.id LIMIT 200`,
    [nvrId],
  );
  return rows;
}

/** The unit asks who it is: its registered cameras and the server clock (to check clock drift). */
router.get(
  "/self",
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.mount_position, COALESCE(c.mnvr_camera_id, c.id) AS camera_no, c.mnvr_camera_id FROM camera c WHERE c.nvr_id = $1 AND c.active ORDER BY 4`,
      [req.nvr.id],
    );
    const { rows: u } = await pool.query(
      `SELECT n.id, n.name, n.train_no, COALESCE(n.unit_no, n.id) AS unit_no FROM nvr_unit n WHERE n.id = $1`,
      [req.nvr.id],
    );
    const { rows: sib } =
      u[0] && u[0].train_no
        ? await pool.query(
            `SELECT COALESCE(unit_no, id) AS unit_no, name FROM nvr_unit WHERE lower(btrim(train_no)) = lower(btrim($1)) ORDER BY 1`,
            [u[0].train_no],
          )
        : { rows: [] };
    res.json({
      nvr: {
        id: req.nvr.id,
        name: req.nvr.name,
        zone_id: req.nvr.zone_id,
        train_no: u[0] && u[0].train_no,
        unit_no: u[0] && u[0].unit_no,
      },
      cameras: rows,
      units_of_train: sib,
      server_time: new Date().toISOString(),
    });
  }),
);

/**
 * POST /cameras/sync { cameras: [{ camera_id, name, location? }] } - the unit's cameras, read by its bridge straight from the
 * M-NVR database every time it connects. New cameras are added (numbered by the M-NVR's own camera id) and, for a train request
 * that is still open, get their own footage request. Cameras the M-NVR no longer reports are deactivated (never deleted).
 */
router.post(
  "/cameras/sync",
  wrap(async (req, res) => {
    // The unit also declares WHICH TRAIN it rides on (and its M-NVR number in it) over this same authenticated channel. Applied first: a bad camera list must not lose the identity.
    await applyIdentity(req.nvr.id, req.body || {});
    const list = Array.isArray(req.body && req.body.cameras)
      ? req.body.cameras
      : null;
    if (!list || !list.length || list.length > 200)
      throw badRequest(
        "cameras: a list of 1..200 { camera_id, name } is required",
      );
    let added = 0;
    let updated = 0;
    const skipped = [];
    const good = [];
    for (const c of list) {
      // One unusable entry must never hide the unit's other cameras (nor switch them off): it is skipped and reported, the rest is processed.
      const mid = Number(c && c.camera_id);
      const name =
        (c && typeof c.name === "string" ? c.name.trim().slice(0, 120) : "") ||
        (Number.isInteger(mid) ? `Camera ${mid}` : "");
      if (!Number.isInteger(mid) || mid < 1 || mid > 999 || !name) {
        skipped.push(c && c.camera_id != null ? c.camera_id : "?");
        continue;
      }
      good.push(mid);
      const { rows } = await pool.query(
        `SELECT id, mnvr_camera_id FROM camera WHERE nvr_id = $1 AND (mnvr_camera_id = $2::int OR (mnvr_camera_id IS NULL AND lower(name) = lower($3::text))) ORDER BY (mnvr_camera_id = $2::int) DESC NULLS LAST LIMIT 1`,
        [req.nvr.id, mid, name],
      );
      if (rows.length) {
        const r = await pool.query(
          `UPDATE camera SET mnvr_camera_id = $2::int, mount_position = COALESCE($3::text, mount_position) WHERE id = $1 AND (mnvr_camera_id IS DISTINCT FROM $2::int OR ($3::text IS NOT NULL AND mount_position IS DISTINCT FROM $3::text))`,
          [rows[0].id, mid, c.location || null],
        );
        updated += r.rowCount;
      } else {
        await pool.query(
          `INSERT INTO camera (nvr_id, name, mount_position, mnvr_camera_id) VALUES ($1,$2,$3,$4)`,
          [req.nvr.id, name, c.location || null, mid],
        );
        added++;
      }
    }
    // The M-NVR is the source of truth: a CMS camera it no longer reports (left over from an old registration or a demo seed) is switched
    // off, so it is never asked for footage again. Its past footage stays (it is only deactivated, never deleted); reported cameras come back on.
    if (!good.length)
      throw badRequest(
        `none of the ${list.length} cameras is usable (each needs a camera_id 1..999) - nothing was changed`,
      );
    const ids = good;
    const off = await pool.query(
      `UPDATE camera SET active = false WHERE nvr_id = $1 AND active AND NOT (COALESCE(mnvr_camera_id, -1) = ANY($2::int[]))`,
      [req.nvr.id, ids],
    );
    await pool.query(
      `UPDATE camera SET active = true WHERE nvr_id = $1 AND NOT active AND mnvr_camera_id = ANY($2::int[])`,
      [req.nvr.id, ids],
    );
    // a unit of a train with no M-NVR number yet gets the next free one of that train
    await pool.query(
      `UPDATE nvr_unit SET unit_no = (SELECT COALESCE(MAX(x.unit_no), 0) + 1 FROM nvr_unit x WHERE lower(btrim(x.train_no)) = lower(btrim(nvr_unit.train_no)))
                     WHERE id = $1 AND unit_no IS NULL AND train_no IS NOT NULL AND btrim(train_no) <> ''`,
      [req.nvr.id],
    );
    const requested = added
      ? await require("../services/trainRequestService").addCamerasToOpen(
          req.nvr.id,
        )
      : 0;
    const { rows: me } = await pool.query(
      `SELECT train_no, unit_no FROM nvr_unit WHERE id = $1`,
      [req.nvr.id],
    );
    res.json({
      added,
      updated,
      deactivated: off.rowCount,
      skipped,
      requests_added: requested,
      train_no: me[0].train_no,
      unit_no: me[0].unit_no,
    });
  }),
);

router.post(
  "/heartbeat",
  wrap(async (req, res) => {
    const b = req.body || {};
    const sets = [];
    const params = [req.nvr.id];
    const add = (col, v, cast = "") => {
      params.push(v);
      sets.push(`${col} = $${params.length}${cast}`);
    };
    if (
      Number.isFinite(Number(b.lat)) &&
      Number.isFinite(Number(b.lon)) &&
      b.lat != null
    ) {
      add("last_lat", Number(b.lat));
      add("last_lon", Number(b.lon));
    }
    if (b.speed_mps != null && Number.isFinite(Number(b.speed_mps)))
      add("last_speed_mps", Number(b.speed_mps));
    // the CMS learns the unit's network address by itself (shown in Fleet) - nothing to type in when registering
    if (b.health && typeof b.health === "object")
      add(
        "health",
        JSON.stringify({ ...b.health, ip: clientIp(req) }),
        "::jsonb",
      );
    else
      sets.push(
        `health = COALESCE(health, '{}'::jsonb) || jsonb_build_object('ip', $${params.push(clientIp(req))}::text)`,
      );
    if (typeof b.firmware === "string")
      add("firmware", b.firmware.slice(0, 60));
    await pool.query(
      `UPDATE nvr_unit SET last_seen = now()${sets.length ? ", " + sets.join(", ") : ""} WHERE id = $1`,
      params,
    );

    const pts = Array.isArray(b.gps)
      ? b.gps
          .slice(0, 500)
          .filter(
            (p) =>
              p &&
              Number.isFinite(Number(p.lat)) &&
              Number.isFinite(Number(p.lon)) &&
              !Number.isNaN(new Date(p.ts).getTime()),
          )
      : [];
    if (pts.length) {
      try {
        await pool.query(
          `INSERT INTO gps_point (nvr_id, ts, location, speed_mps, fix_quality)
         SELECT $1, t.ts, ST_SetSRID(ST_MakePoint(t.lon, t.lat), 4326)::geography, t.speed, $6
           FROM unnest($2::timestamptz[], $3::float8[], $4::float8[], $5::real[]) AS t(ts, lon, lat, speed)
         ON CONFLICT DO NOTHING`,
          [
            req.nvr.id,
            pts.map((p) => new Date(p.ts)),
            pts.map((p) => Number(p.lon)),
            pts.map((p) => Number(p.lat)),
            pts.map((p) => (p.speed_mps == null ? null : Number(p.speed_mps))),
            b.fix_quality || null,
          ],
        );
      } catch (e) {
        console.warn(`gps insert for ${req.nvr.name}: ${e.message}`);
      }
    }
    // A connected unit the CMS holds no active camera for (restored after a removal, a camera list that was refused ...) is asked to report its cameras again:
    // it then shows up for footage requests within seconds instead of waiting for its next periodic refresh.
    const { rows: ac } = await pool.query(
      "SELECT EXISTS (SELECT 1 FROM camera WHERE nvr_id = $1 AND active) AS has",
      [req.nvr.id],
    );
    res.json({
      server_time: new Date().toISOString(),
      resync_cameras: !ac[0].has || !!req.nvr.resync,
      commands: await waitingCommands(req.nvr.id, true),
    });
  }),
);

router.post(
  "/alerts",
  wrap(async (req, res) => {
    const r = await ingestAlert(req.nvr, req.body || {});
    res.status(r.duplicate ? 200 : 201).json(r);
  }),
);

router.post(
  "/segments",
  wrap(async (req, res) =>
    res.status(201).json(await seg.registerSegment(req.nvr, req.body || {})),
  ),
);
router.get(
  "/segments/:id",
  wrap(async (req, res) => {
    const s = await seg.loadOwned(req.nvr, parseId(req.params.id));
    res.json({
      id: s.id,
      upload_status: s.upload_status,
      bytes_received: s.bytes_received,
      last_chunk_index: s.last_chunk_index,
      size_bytes: s.size_bytes,
    });
  }),
);
router.put(
  "/segments/:id/chunks/:index",
  express.raw({ type: "*/*", limit: "8mb" }),
  wrap(async (req, res) => {
    res.json(
      await seg.uploadChunk(
        req.nvr,
        parseId(req.params.id),
        Number(req.params.index),
        Buffer.isBuffer(req.body) ? req.body : null,
        req.get("x-chunk-sha256"),
      ),
    );
  }),
);
router.post(
  "/segments/:id/complete",
  wrap(async (req, res) =>
    res.json(await seg.completeSegment(req.nvr, parseId(req.params.id))),
  ),
);

/**
 * Long poll: returns as soon as a command is waiting for this unit (instantly if one already is), or [] after
 * `timeout` seconds. A unit with coverage keeps one of these open, so "upload now" reaches it in milliseconds
 * rather than at the next heartbeat.
 */
router.get(
  "/commands/wait",
  wrap(async (req, res) => {
    const timeout =
      Math.min(30, Math.max(1, Number(req.query.timeout) || 25)) * 1000;
    const first = await waitingCommands(req.nvr.id, true);
    if (first.length) return res.json(first);
    let done = false;
    let off;
    let timer;
    const finish = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off && off();
      try {
        res.json(await waitingCommands(req.nvr.id, true));
      } catch (e) {
        if (!res.headersSent)
          res.status(500).json({ error: "internal server error" });
      }
    };
    off = live.subscribe((e) => {
      if (
        e.t === "nvr_command" &&
        Number(e.n) === Number(req.nvr.id) &&
        e.op === "INSERT"
      )
        finish();
    });
    timer = setTimeout(finish, timeout);
    req.on("close", () => {
      done = true;
      clearTimeout(timer);
      off && off();
    });
  }),
);
router.get(
  "/commands",
  wrap(async (req, res) => res.json(await waitingCommands(req.nvr.id, true))),
);

/** The detailed result a settings command may send (a list of operations with their outcome, or the answers of a read): bounded in size. */
function cmdResult(body) {
  const r = body && body.result;
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const json = JSON.stringify(r);
  return json.length > 900000 ? { truncated: true, ok: r.ok, failed: r.failed } : r;
}

async function loadCommand(req) {
  const { rows } = await pool.query(
    `SELECT id, request_id, status FROM nvr_command WHERE id = $1 AND nvr_id = $2`,
    [parseId(req.params.id), req.nvr.id],
  );
  if (!rows.length) throw notFound("command not found");
  return rows[0];
}
router.post(
  "/commands/:id/ack",
  wrap(async (req, res) => {
    const c = await loadCommand(req);
    await pool.query(
      `UPDATE nvr_command SET status='acked', acked_at=now() WHERE id=$1 AND status IN ('queued','sent')`,
      [c.id],
    );
    res.json({ ok: true });
  }),
);
router.post(
  "/commands/:id/done",
  wrap(async (req, res) => {
    const c = await loadCommand(req);
    const missing = Array.isArray(req.body && req.body.missing)
      ? req.body.missing.slice(0, 50)
      : [];
    const note =
      req.body && typeof req.body.note === "string"
        ? req.body.note.slice(0, 300)
        : undefined; // why the unit found nothing / only part
    const detail = cmdResult(req.body);   // settings commands report what each operation did
    await pool.query(
      `UPDATE nvr_command SET status='done', completed_at=now(), result=$2 WHERE id=$1 AND status IN ('queued','sent','acked')`,
      [c.id, JSON.stringify(detail || { missing, ...(note ? { note } : {}) })],
    );
    if (c.request_id)
      await reqs
        .processRequest(c.request_id)
        .catch((e) => console.error(e.message));
    res.json({ ok: true });
  }),
);
router.post(
  "/commands/:id/fail",
  wrap(async (req, res) => {
    const c = await loadCommand(req);
    const error = String((req.body && req.body.error) || "unspecified").slice(
      0,
      300,
    );
    const detail = cmdResult(req.body);
    await pool.query(
      `UPDATE nvr_command SET status='failed', completed_at=now(), result=$2 WHERE id=$1 AND status IN ('queued','sent','acked')`,
      [c.id, JSON.stringify({ error, ...(detail || {}) })],
    );
    if (c.request_id)
      await reqs
        .processRequest(c.request_id)
        .catch((e) => console.error(e.message));
    res.json({ ok: true });
  }),
);

module.exports = router;
