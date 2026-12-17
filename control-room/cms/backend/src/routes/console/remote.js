/**
 * Console API: change the settings of several M-NVRs at once, read what a unit has now, open a unit's VMS.
 *
 *   GET  /remote/catalog                      what can be configured (forms are drawn from it)
 *   GET  /remote/targets                      the units that can be picked (search by train / M-NVR), with their remote-access state
 *   POST /remote/push                         { nvr_ids[], train_nos[], sections{}, note, expire_hours, dry_run }  -> one command per unit
 *   GET  /remote/pushes                       the pushes made (one row per push, counts per state)
 *   GET  /remote/pushes/:ref                  one push: every unit, its state and the result of every operation
 *   POST /remote/pushes/:ref/cancel           withdraw what no unit has taken yet
 *   POST /remote/pushes/:ref/retry            send the failed / withdrawn units' operations again as a new push
 *   POST /remote/units/:id/read               ask the unit for its current settings
 *   GET  /remote/units/:id/settings           the answer (to pre-fill the form / compare)
 *   POST /remote/read-many                    { nvr_ids[], scope: core|camera, max_age_s, force } ask several units for their current settings
 *   GET  /remote/current?nvr_ids=1,2,3        what those units have now, merged (one value, or "mixed"), their AI models and who has not answered yet
 *   GET  /remote/units/:id/vms                is the VMS reachable (tunnel), is its port open
 *   POST /remote/units/:id/vms                open the VMS: { url }   (administrators: full, operators: read-only)
 *   POST /remote/units/:id/vms/close          close the port
 *
 * A push is NOT executed here: every selected unit gets an nvr_command (kind apply_settings) that its bridge takes the moment it is connected
 * (at once, or when the train has coverage again) and applies to its own VMS. Nothing is lost while a train is in a tunnel.
 */
const express = require("express");
const crypto = require("crypto");
const { pool, withTransaction } = require("../../db");
const config = require("../../config");
const { zoneScope, canSeeZone, requireAdmin } = require("../../middleware/auth");
const settings = require("../../services/settings");
const { audit } = require("../../services/audit");
const remote = require("../../services/remoteSettings");
const tunnel = require("../../services/tunnel");
const vmsProxy = require("../../services/vmsProxy");
const { parseId, where, mnvrFilter } = require("../../services/util");
const { badRequest, notFound, conflict, wrap } = require("../../errors");

const router = express.Router();
const isSuper = (u) => u.role === "super_admin";
const REMOTE_V_MIN = 1;   // the bridge reports health.remote_v >= 1 when it can apply settings and open the tunnel

const UNIT_COLS = `n.id, n.mnvr_uid, n.name, n.train_no, COALESCE(n.unit_no, n.id) AS unit_no, n.status, n.last_seen, n.current_zone_id AS zone_id, z.name AS zone_name,
  n.health, (n.last_seen > now() - make_interval(secs => $1)) AS online`;

const shape = (n) => {
  const v = Number(n.health && n.health.remote_v) || 0;
  return {
    id: n.id, mnvr_uid: n.mnvr_uid, name: n.name, train_no: n.train_no, unit_no: n.unit_no, zone_id: n.zone_id, zone_name: n.zone_name,
    last_seen: n.last_seen, online: n.online, cameras: n.cameras == null ? undefined : Number(n.cameras),
    remote_ready: v >= REMOTE_V_MIN,                 // its bridge is new enough
    vms_online: tunnel.isOnline(n.id),               // the tunnel is open right now (this CMS)
    ip: n.health && n.health.ip,
  };
};

async function loadUnit(req, id) {
  const cfg = await settings.all();
  const { rows } = await pool.query(`SELECT ${UNIT_COLS} FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id WHERE n.id = $2 AND n.status <> 'removed'`, [cfg.nvr_offline_after_s, id]);
  if (!rows[0]) throw notFound("M-NVR not found");
  if (!canSeeZone(req.user, rows[0].zone_id)) throw notFound("M-NVR not found");
  return rows[0];
}

router.get("/remote/catalog", wrap(async (req, res) => {
  res.json({ ...remote.catalog({ isSuper: isSuper(req.user) }), vms: { enabled: vmsProxy.enabled(), ports: vmsProxy.portCount(), operator_read_only: config.vms.operatorReadonly, idle_minutes: config.vms.idleMinutes }, can_push: ["zone_admin", "super_admin"].includes(req.user.role) });
}));

router.get("/remote/targets", wrap(async (req, res) => {
  const cfg = await settings.all();
  const w = where();
  w.params.push(cfg.nvr_offline_after_s);
  w.raw("n.status <> 'removed'");
  w.raw(zoneScope(req.user, "n.current_zone_id", w.params, req.query.zone_id));
  const train = typeof req.query.train === "string" ? req.query.train.trim().slice(0, 40) : "";
  if (train) { w.params.push(`%${train.replace(/[%_\\]/g, "")}%`); w.raw(`n.train_no ILIKE $${w.params.length}`); }
  mnvrFilter(w, req.query.mnvr, { uid: "n.mnvr_uid", name: "n.name", no: "COALESCE(n.unit_no, n.id)" });
  const { rows } = await pool.query(
    `SELECT ${UNIT_COLS}, (SELECT COUNT(*) FROM camera c WHERE c.nvr_id = n.id AND c.active) AS cameras
       FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id ${w.sql()} ORDER BY n.train_no NULLS LAST, 5, n.name`, w.params);
  res.json(rows.map(shape));
}));

// ------------------------------------------------------------------------------------------------------------------
// push
// ------------------------------------------------------------------------------------------------------------------
const newRef = () => `P${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

async function resolveTargets(req, b) {
  const ids = Array.isArray(b.nvr_ids) ? b.nvr_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  const trains = Array.isArray(b.train_nos) ? b.train_nos.map((s) => String(s).trim().toLowerCase()).filter(Boolean) : [];
  if (!ids.length && !trains.length) throw badRequest("select at least one M-NVR or train");
  const cfg = await settings.all();
  const w = where();
  w.params.push(cfg.nvr_offline_after_s);
  w.raw("n.status <> 'removed'");
  w.raw(zoneScope(req.user, "n.current_zone_id", w.params, null));
  w.params.push(ids); const a = w.params.length;
  w.params.push(trains); const t = w.params.length;
  w.raw(`(n.id = ANY($${a}::bigint[]) OR lower(btrim(n.train_no)) = ANY($${t}::text[]))`);
  const { rows } = await pool.query(`SELECT ${UNIT_COLS} FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id ${w.sql()} ORDER BY n.train_no NULLS LAST, 5`, w.params);
  if (!rows.length) throw notFound("none of the selected M-NVRs exists in your zone");
  if (rows.length > 300) throw badRequest(`${rows.length} M-NVRs selected: at most 300 at once`);
  return rows;
}

async function queue(client, req, units, ops, summary, { ref, note, expireHours, kind = "apply_settings", retryOf }) {
  const expiresAt = expireHours > 0 ? new Date(Date.now() + expireHours * 3600000).toISOString() : null;
  const out = [];
  for (const n of units) {
    const payload = { ops, summary, ...(expiresAt ? { expires_at: expiresAt } : {}), ...(retryOf ? { retry_of: retryOf } : {}) };
    const { rows } = await client.query(
      `INSERT INTO nvr_command (nvr_id, kind, payload, batch_ref, note, created_by) VALUES ($1,$2,$3::jsonb,$4,$5,$6) RETURNING id`,
      [n.id, kind, JSON.stringify(payload), ref, note || null, req.user.id]);
    await audit(client, { user: req.user, action: `remote.${kind === "apply_settings" ? "settings.push" : "settings.read"}`, entity: "nvr_unit", entityId: n.id, zoneId: n.zone_id,
      details: { batch: ref, command_id: rows[0].id, note: note || null, sections: summary.map((s) => s.label), operations: ops.map((o) => `${o.method} ${o.path}`), ...(retryOf ? { retry_of: retryOf } : {}) } });
    out.push({ nvr_id: n.id, name: n.name, train_no: n.train_no, online: n.online, command_id: rows[0].id });
  }
  return out;
}

router.post("/remote/push", requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const units = await resolveTargets(req, b);
  const { ops, summary } = remote.build(b.sections, { targetCount: units.length, isSuper: isSuper(req.user) });
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 300) : "";
  const hours = b.expire_hours === undefined ? 72 : Number(b.expire_hours);
  if (![0, 1, 6, 24, 72, 168].includes(hours)) throw badRequest("expire_hours must be 0 (never), 1, 6, 24, 72 or 168");
  const warnings = [];
  const old = units.filter((n) => !(Number(n.health && n.health.remote_v) >= REMOTE_V_MIN));
  if (old.length) warnings.push(`${old.length} unit${old.length === 1 ? "" : "s"} (${old.slice(0, 4).map((n) => n.name).join(", ")}${old.length > 4 ? ", ..." : ""}) ${old.length === 1 ? "has" : "have"} not reported remote-settings support yet: the bridge there must be the new version, otherwise the command fails with 'unsupported command'`);
  const offline = units.filter((n) => !n.online);
  if (offline.length) warnings.push(`${offline.length} unit${offline.length === 1 ? " is" : "s are"} offline: ${offline.length === 1 ? "it gets" : "they get"} the change when the train has coverage again${hours ? ` (within ${hours} hour${hours === 1 ? "" : "s"}, then it is withdrawn)` : ""}`);
  const targets = units.map((n) => ({ nvr_id: n.id, name: n.name, train_no: n.train_no, online: n.online }));
  if (b.dry_run) return res.json({ dry_run: true, units: targets, operations: ops, summary, warnings });
  const ref = newRef();
  const queued = await withTransaction((client) => queue(client, req, units, ops, summary, { ref, note, expireHours: hours }));
  res.status(201).json({ batch_ref: ref, units: queued, operations: ops.length, summary, warnings });
}));

const SCOPE_JOIN = `FROM nvr_command m JOIN nvr_unit n ON n.id = m.nvr_id LEFT JOIN users u ON u.id = m.created_by`;

router.get("/remote/pushes", wrap(async (req, res) => {
  const w = where();
  w.raw("m.kind = 'apply_settings' AND m.batch_ref IS NOT NULL");
  w.raw(zoneScope(req.user, "n.current_zone_id", w.params, req.query.zone_id));
  const { rows } = await pool.query(
    `SELECT m.batch_ref, MIN(m.created_at) AS created_at, MAX(u.username) AS by, MAX(m.note) AS note, COUNT(*) AS units,
            COUNT(*) FILTER (WHERE m.status = 'done') AS done, COUNT(*) FILTER (WHERE m.status = 'failed') AS failed,
            COUNT(*) FILTER (WHERE m.status = 'cancelled') AS cancelled, COUNT(*) FILTER (WHERE m.status IN ('queued','sent','acked')) AS open,
            (ARRAY_AGG(m.payload -> 'summary'))[1] AS summary, (ARRAY_AGG(m.payload -> 'ops'))[1] AS ops
       ${SCOPE_JOIN} ${w.sql()} GROUP BY m.batch_ref ORDER BY MIN(m.created_at) DESC LIMIT 60`, w.params);
  res.json(rows.map((r) => ({ ...r, units: +r.units, done: +r.done, failed: +r.failed, cancelled: +r.cancelled, open: +r.open, operations: Array.isArray(r.ops) ? r.ops.length : 0, ops: undefined })));
}));

async function loadPush(req, ref) {
  const w = where();
  w.add("m.batch_ref = ?", ref);
  w.raw("m.kind = 'apply_settings'");
  w.raw(zoneScope(req.user, "n.current_zone_id", w.params, null));
  const { rows } = await pool.query(
    `SELECT m.id AS command_id, m.status, m.created_at, m.sent_at, m.acked_at, m.completed_at, m.result, m.note, m.payload, u.username AS by,
            n.id AS nvr_id, n.name, n.train_no, COALESCE(n.unit_no, n.id) AS unit_no, n.current_zone_id AS zone_id, n.last_seen
       ${SCOPE_JOIN} ${w.sql()} ORDER BY n.train_no NULLS LAST, 14, n.name`, w.params);
  if (!rows.length) throw notFound("no such push");
  return rows;
}

router.get("/remote/pushes/:ref", wrap(async (req, res) => {
  const rows = await loadPush(req, String(req.params.ref).slice(0, 40));
  const first = rows[0];
  res.json({
    batch_ref: first.payload && req.params.ref, created_at: first.created_at, by: first.by, note: first.note,
    summary: (first.payload && first.payload.summary) || [], operations: ((first.payload && first.payload.ops) || []).map((o) => ({ label: o.label, method: o.method, path: o.path, each_camera: !!o.each_camera, camera_nos: o.camera_nos })),
    expires_at: first.payload && first.payload.expires_at, retry_of: first.payload && first.payload.retry_of,
    units: rows.map((r) => ({ command_id: r.command_id, nvr_id: r.nvr_id, name: r.name, train_no: r.train_no, unit_no: r.unit_no, status: r.status, created_at: r.created_at, sent_at: r.sent_at, completed_at: r.completed_at, last_seen: r.last_seen, result: r.result })),
  });
}));

router.post("/remote/pushes/:ref/cancel", requireAdmin, wrap(async (req, res) => {
  const ref = String(req.params.ref).slice(0, 40);
  const rows = await loadPush(req, ref);
  const ids = rows.filter((r) => ["queued", "sent"].includes(r.status)).map((r) => r.command_id);
  if (!ids.length) throw conflict("every unit has already taken this push (or it is finished): nothing left to withdraw");
  await pool.query(`UPDATE nvr_command SET status='cancelled', completed_at=now(), result = jsonb_build_object('error','withdrawn by ' || $2::text) WHERE id = ANY($1::bigint[]) AND status IN ('queued','sent')`, [ids, req.user.username]);
  await audit(pool, { user: req.user, action: "remote.settings.cancel", entity: "nvr_command", entityId: null, zoneId: rows[0].zone_id, details: { batch: ref, withdrawn: ids.length } });
  res.json({ withdrawn: ids.length });
}));

router.post("/remote/pushes/:ref/retry", requireAdmin, wrap(async (req, res) => {
  const ref = String(req.params.ref).slice(0, 40);
  const rows = await loadPush(req, ref);
  const again = rows.filter((r) => ["failed", "cancelled"].includes(r.status));
  if (!again.length) throw conflict("no unit failed or was withdrawn in this push");
  const { ops, summary } = rows[0].payload || {};
  // the operations were validated when the push was made, but the rules may have changed since: check again
  const bad = (ops || []).flatMap((o) => remote.checkOp(o));
  if (!ops || !ops.length || bad.length) throw badRequest(bad[0] || "this push has no operations to repeat");
  const units = again.map((r) => ({ id: r.nvr_id, name: r.name, train_no: r.train_no, zone_id: r.zone_id, online: true }));
  const newRefValue = newRef();
  const queued = await withTransaction((client) => queue(client, req, units, ops, summary || [], { ref: newRefValue, note: `retry of ${ref}`, expireHours: 72, retryOf: ref }));
  res.status(201).json({ batch_ref: newRefValue, units: queued });
}));

// ------------------------------------------------------------------------------------------------------------------
// read the current settings of one unit
// ------------------------------------------------------------------------------------------------------------------
router.post("/remote/units/:id/read", requireAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const n = await loadUnit(req, id);
  const open = (await pool.query(`SELECT id FROM nvr_command WHERE nvr_id = $1 AND kind = 'read_settings' AND status IN ('queued','sent','acked') ORDER BY id DESC LIMIT 1`, [id])).rows[0];
  if (open) return res.json({ command_id: open.id, reused: true });
  const ops = remote.readOps();
  const ref = newRef();
  const out = await withTransaction((client) => queue(client, req, [{ id: n.id, name: n.name, train_no: n.train_no, zone_id: n.zone_id, online: n.online }], ops, [{ label: "read settings" }], { ref, note: null, expireHours: 1, kind: "read_settings" }));
  res.status(201).json({ command_id: out[0].command_id, online: n.online });
}));

router.get("/remote/units/:id/settings", requireAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  await loadUnit(req, id);
  const { rows } = await pool.query(`SELECT id, status, created_at, completed_at, result FROM nvr_command WHERE nvr_id = $1 AND kind = 'read_settings' ORDER BY id DESC LIMIT 1`, [id]);
  const c = rows[0];
  if (!c) return res.json({ command: null, values: null });
  const done = c.status === "done" && c.result;
  res.json({ command: { id: c.id, status: c.status, created_at: c.created_at, completed_at: c.completed_at }, values: done ? remote.normalizeRead(c.result) : null, error: c.status === "failed" ? (c.result && c.result.error) || "failed" : null });
}));

/** Units of the ids given that this operator may see (zone scope). */
async function scopedUnits(req, idsRaw) {
  const ids = (Array.isArray(idsRaw) ? idsRaw : String(idsRaw || "").split(",")).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 300);
  if (!ids.length) return [];
  const cfg = await settings.all();
  const w = where();
  w.params.push(cfg.nvr_offline_after_s);
  w.raw("n.status <> 'removed'");
  w.raw(zoneScope(req.user, "n.current_zone_id", w.params, null));
  w.params.push(ids); w.raw(`n.id = ANY($${w.params.length}::bigint[])`);
  return (await pool.query(`SELECT ${UNIT_COLS} FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id ${w.sql()}`, w.params)).rows;
}

const SCOPES = ["core", "camera"];
const SCOPE_SQL = `COALESCE(payload -> 'summary' -> 0 ->> 'scope', 'core')`;

router.post("/remote/read-many", requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const scope = SCOPES.includes(b.scope) ? b.scope : "core";
  const maxAge = Math.min(3600, Math.max(0, Number.isFinite(Number(b.max_age_s)) ? Number(b.max_age_s) : 120));
  const units = await scopedUnits(req, b.nvr_ids);
  if (!units.length) throw badRequest("select at least one M-NVR");
  const ids = units.map((u) => u.id);
  const busy = new Set((await pool.query(`SELECT DISTINCT nvr_id FROM nvr_command WHERE kind = 'read_settings' AND status IN ('queued','sent','acked') AND ${SCOPE_SQL} = $2 AND nvr_id = ANY($1::bigint[])`, [ids, scope])).rows.map((r) => r.nvr_id));
  const fresh = b.force ? new Set() : new Set((await pool.query(`SELECT DISTINCT nvr_id FROM nvr_command WHERE kind = 'read_settings' AND status = 'done' AND ${SCOPE_SQL} = $2 AND completed_at > now() - make_interval(secs => $3) AND nvr_id = ANY($1::bigint[])`, [ids, scope, maxAge])).rows.map((r) => r.nvr_id));
  const todo = units.filter((u) => !busy.has(u.id) && !fresh.has(u.id));
  if (todo.length) await withTransaction((client) => queue(client, req, todo, remote.readOps(scope), [{ label: "read settings", scope }], { ref: newRef(), note: null, expireHours: 1, kind: "read_settings" }));
  res.status(201).json({ queued: todo.length, already_waiting: busy.size, fresh: fresh.size });
}));

router.get("/remote/current", requireAdmin, wrap(async (req, res) => {
  const units = await scopedUnits(req, req.query.nvr_ids);
  const ids = units.map((u) => u.id);
  if (!ids.length) return res.json({ units: [], merged: remote.merge([]), waiting: [], unread: [], failed: [], total: 0 });
  const done = (await pool.query(
    `SELECT nvr_id, scope, id, completed_at, result FROM (
       SELECT nvr_id, ${SCOPE_SQL} AS scope, id, completed_at, result, ROW_NUMBER() OVER (PARTITION BY nvr_id, ${SCOPE_SQL} ORDER BY id DESC) AS rn
         FROM nvr_command WHERE kind = 'read_settings' AND status = 'done' AND nvr_id = ANY($1::bigint[])) t WHERE rn = 1`, [ids])).rows;
  const open = (await pool.query(`SELECT nvr_id, ${SCOPE_SQL} AS scope FROM nvr_command WHERE kind = 'read_settings' AND status IN ('queued','sent','acked') AND nvr_id = ANY($1::bigint[])`, [ids])).rows;
  const lastFail = (await pool.query(`SELECT DISTINCT ON (nvr_id) nvr_id, status FROM nvr_command WHERE kind = 'read_settings' AND ${SCOPE_SQL} = 'core' AND nvr_id = ANY($1::bigint[]) ORDER BY nvr_id, id DESC`, [ids])).rows;
  const failedIds = new Set(lastFail.filter((r) => r.status === "failed").map((r) => r.nvr_id));
  const list = []; const info = []; const waiting = new Set(open.map((r) => r.nvr_id)); const unread = []; const failed = [];
  for (const u of units) {
    const core = done.find((d) => d.nvr_id === u.id && d.scope === "core");
    const cam = done.find((d) => d.nvr_id === u.id && d.scope === "camera");
    if (!core) { if (failedIds.has(u.id) && !waiting.has(u.id)) failed.push(u.id); else if (!waiting.has(u.id)) unread.push(u.id); info.push({ id: u.id, name: u.name, answered: false, waiting: waiting.has(u.id), failed: failedIds.has(u.id), online: u.online }); continue; }
    const n = remote.normalizeRead(core.result);
    if (cam) { const c = remote.normalizeRead(cam.result); n.settings = { ...n.settings, ...Object.fromEntries(["camera_image", "camera_audio"].filter((k) => c.settings[k]).map((k) => [k, c.settings[k]])) }; }
    list.push({ id: u.id, ...n });
    info.push({ id: u.id, name: u.name, answered: true, at: core.completed_at, camera_at: cam ? cam.completed_at : null, waiting: waiting.has(u.id), failed: failedIds.has(u.id), online: u.online, camera_level: !!(n.ai || (cam && true)), remote_v: Number(u.health && u.health.remote_v) || 0 });
  }
  res.json({ units: info, merged: remote.merge(list), waiting: [...waiting], unread, failed, total: ids.length, camera_answered: info.filter((i) => i.camera_at).length });
}));

// ------------------------------------------------------------------------------------------------------------------
// the VMS of a unit
// ------------------------------------------------------------------------------------------------------------------
async function whyNotConnected(n) {
  try {
    const { rows } = await pool.query(
      `SELECT n.home_node AS home, (SELECT node_no FROM cms_cluster_config WHERE id = 1) AS me, h.url AS home_url, h.name AS home_name
         FROM nvr_unit n LEFT JOIN cms_node h ON h.node_no = n.home_node WHERE n.id = $1`, [n.id]);
    const r = rows[0];
    if (n.online && r && r.home && r.me && r.home !== r.me && r.home_url)
      return `this M-NVR is connected to another CMS (${r.home_name || "node " + r.home}). Open the VMS from that CMS's console: ${r.home_url}/console/`;
  } catch (_) { /* not clustered */ }
  if (!n.online) return "this M-NVR is offline (no contact with the CMS) - its VMS can be opened as soon as the train has coverage again";
  return "this M-NVR is in contact with the CMS but its remote-access channel is not open: its bridge must be the new version (the one with remote access) - restart it with  bash start.sh restart";
}

router.get("/remote/units/:id/vms", wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const n = await loadUnit(req, id);
  res.json({ enabled: vmsProxy.enabled(), tunnel: tunnel.info(id), proxy: vmsProxy.status(id), reason: tunnel.isOnline(id) ? null : await whyNotConnected(n), read_only: !["zone_admin", "super_admin"].includes(req.user.role) && config.vms.operatorReadonly });
}));

router.post("/remote/units/:id/vms", wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const n = await loadUnit(req, id);
  if (!vmsProxy.enabled()) throw Object.assign(conflict("remote VMS access is not configured on this CMS: set VMS_PROXY_PORTS (for example 7200-7299) in config/control-room.conf and restart the CMS"), { status: 503 });
  if (!tunnel.isOnline(id)) throw conflict(await whyNotConnected(n));
  const { port, reused } = await vmsProxy.open(id);
  const ticket = vmsProxy.issueTicket(req.user, id);
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").replace(/:\d+$/, "") || "localhost";
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "http").split(",")[0];
  const admin = ["zone_admin", "super_admin"].includes(req.user.role);
  await audit(pool, { user: req.user, action: "remote.vms.open", entity: "nvr_unit", entityId: id, zoneId: n.zone_id, details: { port, read_only: !admin && config.vms.operatorReadonly, reused } });
  res.json({ url: `${proto}://${host}:${port}/__cms/enter?t=${encodeURIComponent(ticket)}`, port, read_only: !admin && config.vms.operatorReadonly, unit: n.name });
}));

router.post("/remote/units/:id/vms/close", requireAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  await loadUnit(req, id);
  res.json({ closed: await vmsProxy.close(id) });
}));

module.exports = router;
