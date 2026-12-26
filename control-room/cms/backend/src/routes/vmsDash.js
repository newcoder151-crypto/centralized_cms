/**
 * Centralized VMS dashboard API  (mounted at /vms/api by hub.js)
 *
 *   GET  /me                    who is signed in, and what the dashboard can do
 *   GET  /trains                train -> M-NVR unit -> camera mapping, straight from the CMS database
 *                               search: ?q= (anything) | ?train= | ?mnvr= (unique id, number in the train or name) | ?camera=
 *   GET  /units/:id             one M-NVR: its train, cameras, tunnel and VMS status
 *   POST /units/:id/open        open that M-NVR's own VMS through the CMS: { url, read_only, unit }
 *   POST /units/:id/close       close it again (administrators)
 *
 * The VMS itself is the unchanged VMS of the train: the CMS tunnels to it (services/tunnel.js + vmsProxy.js), so every feature of
 * the train's VMS dashboard is there. This API only adds the CMS side: which train, which M-NVR, which cameras - and who may look.
 */
const express = require("express");
const { pool } = require("../db");
const config = require("../config");
const settings = require("../services/settings");
const tunnel = require("../services/tunnel");
const vmsProxy = require("../services/vmsProxy");
const directory = require("../services/directory");
const { audit } = require("../services/audit");
const { requireVms, requireVmsAdmin, vmsZoneScope, canSeeVmsZone } = require("../middleware/vmsAuth");
const { parseId, where, mnvrFilter } = require("../services/util");
const { notFound, conflict, wrap } = require("../errors");

const router = express.Router();
router.use(requireVms);

const clean = (v, n = 60) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const like = (v) => `%${v.replace(/[%_\\]/g, "")}%`;

router.get("/me", (req, res) => {
  const { id, username, role, zone_id, zone_name } = req.user;
  res.json({
    id, username, role, zone_id, zone_name,
    scope: role === "super_admin" || zone_id == null ? "all zones" : zone_name,
    can_close: role === "super_admin",
    read_only: vmsProxy.readOnlyFor(role),
    vms: { enabled: vmsProxy.enabled(), ports: vmsProxy.portCount(), idle_minutes: config.vms.idleMinutes },
  });
});

/** Every M-NVR the other CMS that answer say they hold (their signed hello, kept in cms_directory). */
async function otherCms() {
  const { rows } = await pool.query(`SELECT cms_uid, name, url, trains FROM cms_directory WHERE reachable AND forgotten_at IS NULL AND url IS NOT NULL AND last_ok_at > now() - interval '45 seconds'`);
  const out = [];
  for (const p of rows) {
    if (!/^https?:\/\//.test(p.url)) continue;
    for (const t of p.trains || []) for (const unit of t.units || []) if (unit && unit.mnvr_uid) out.push({ cms: { url: p.url, name: p.name || p.cms_uid }, train_no: t.train_no, unit });
  }
  return out;
}
/** The dashboard's search, applied to a unit of another CMS (camera names are not sent between CMS, so a camera search lists local units only). */
function matches({ train_no, unit }, q, train, mnvr, camera) {
  if (camera) return false;
  const has = (v, part) => String(v || "").toLowerCase().includes(part.toLowerCase());
  if (train && !has(train_no, train)) return false;
  const isNo = (part) => { const m = /^[a-z]?[\s-]*0*(\d{1,9})$/i.exec(part); return !!m && Number(m[1]) === Number(unit.unit_no); };
  if (mnvr && !(has(unit.mnvr_uid, mnvr) || has(unit.name, mnvr) || isNo(mnvr))) return false;
  return !q || has(train_no, q) || has(unit.name, q) || has(unit.mnvr_uid, q) || isNo(q);
}

async function whyOffline(n, online) {
  if (online) return null;
  const cfg = await settings.all();
  const seen = n.last_seen && Date.now() - new Date(n.last_seen).getTime() < cfg.nvr_offline_after_s * 1000;
  if (!seen) return "this M-NVR is offline (no contact with the CMS) - its VMS opens as soon as the train has coverage again";
  return "this M-NVR is in contact with the CMS but its remote-access channel is not open: its bridge must be the version with remote access - restart it with  bash start.sh restart";
}

router.get("/trains", wrap(async (req, res) => {
  const cfg = await settings.all();
  const w = where();
  w.params.push(cfg.nvr_offline_after_s);
  w.raw("n.status <> 'removed'");
  w.raw(vmsZoneScope(req.user, "n.current_zone_id", w.params));
  const q = clean(req.query.q);
  const train = clean(req.query.train, 40);
  const camera = clean(req.query.camera);
  if (q) { // anything: a train number, an M-NVR (unique id / number / name) or a camera (name / number)
    w.params.push(like(q));
    const l = w.params.length;
    const parts = [`n.train_no ILIKE $${l}`, `n.name ILIKE $${l}`, `n.mnvr_uid ILIKE $${l}`, `n.id IN (SELECT nvr_id FROM nvr_uid_alias WHERE old_uid ILIKE $${l})`,
      `EXISTS (SELECT 1 FROM camera c WHERE c.nvr_id = n.id AND c.name ILIKE $${l})`];
    const m = /^[a-z]?[\s-]*0*(\d{1,9})$/i.exec(q);
    if (m) { w.params.push(Number(m[1])); parts.push(`COALESCE(n.unit_no, n.id) = $${w.params.length}`); }
    w.raw("(" + parts.join(" OR ") + ")");
  }
  if (train) { w.params.push(like(train)); w.raw(`n.train_no ILIKE $${w.params.length}`); }
  mnvrFilter(w, req.query.mnvr, { uid: "n.mnvr_uid", name: "n.name", no: "COALESCE(n.unit_no, n.id)" });
  if (camera) { w.params.push(like(camera)); w.raw(`EXISTS (SELECT 1 FROM camera c WHERE c.nvr_id = n.id AND c.name ILIKE $${w.params.length})`); }

  const { rows } = await pool.query(
    `SELECT n.id, n.mnvr_uid, n.name, n.train_no, COALESCE(n.unit_no, n.id) AS unit_no, n.status, n.current_zone_id AS zone_id, z.name AS zone_name,
            n.last_seen, (n.last_seen > now() - make_interval(secs => $1)) AS online
       FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id ${w.sql()}
      ORDER BY n.train_no NULLS LAST, 5, n.name LIMIT 600`,
    w.params,
  );
  const ids = rows.map((r) => r.id);
  const cams = ids.length
    ? (await pool.query(
        `SELECT c.nvr_id, c.id, c.name, COALESCE(c.mnvr_camera_id, c.id) AS camera_no, c.mount_position, c.active
           FROM camera c WHERE c.nvr_id = ANY($1::bigint[]) ORDER BY c.nvr_id, 3, c.name`, [ids])).rows
    : [];
  const byUnit = new Map();
  for (const c of cams) { if (!byUnit.has(c.nvr_id)) byUnit.set(c.nvr_id, []); byUnit.get(c.nvr_id).push(c); }

  const trains = new Map();
  const remote = await otherCms();
  for (const r of rows) {
    const key = r.train_no ? r.train_no.trim().toLowerCase() : "";
    if (!trains.has(key)) trains.set(key, { train_no: r.train_no ? r.train_no.trim() : null, units: [] });
    const cameras = byUnit.get(r.id) || [];
    trains.get(key).units.push({
      nvr_id: r.id, mnvr_uid: r.mnvr_uid, name: r.name, unit_no: Number(r.unit_no), status: r.status,
      zone_id: r.zone_id, zone_name: r.zone_name, last_seen: r.last_seen,
      online: !!r.online,                               // in contact with the CMS
      vms_online: tunnel.isOnline(r.id),               // its remote-access channel is open to THIS CMS: the VMS can be opened now
      vms_open: vmsProxy.status(r.id).open,
      cameras: cameras.filter((c) => c.active).length, camera_list: cameras,
    });
    // the unit's remote-access channel is open to another CMS: its VMS is opened there
    const there = !tunnel.isOnline(r.id) && remote.find((x) => x.unit.mnvr_uid === r.mnvr_uid && x.unit.vms);
    if (there) Object.assign(trains.get(key).units.at(-1), { remote_url: there.cms.url, remote_cms: there.cms.name });
  }
  // M-NVRs that only another CMS knows (the data is not shared, or not yet): they are listed too. Only for users who see every zone.
  let extra = 0;
  if (req.user.role === "super_admin" || req.user.zone_id == null) {
    const known = new Set((await pool.query(`SELECT mnvr_uid, cert_fingerprint FROM nvr_unit`)).rows.flatMap((r) => [r.mnvr_uid, directory.fpTag(r.cert_fingerprint)]));
    const listed = new Set();
    for (const { cms, train_no, unit } of remote) {
      if (known.has(unit.mnvr_uid) || (unit.fp && known.has(unit.fp)) || listed.has(unit.mnvr_uid)) continue;
      if (!matches({ train_no, unit }, q, train, clean(req.query.mnvr), camera)) continue;
      listed.add(unit.mnvr_uid); extra++;
      const key = train_no ? String(train_no).trim().toLowerCase() : "";
      if (!trains.has(key)) trains.set(key, { train_no: train_no ? String(train_no).trim() : null, units: [] });
      trains.get(key).units.push({
        nvr_id: `r:${unit.mnvr_uid}`, mnvr_uid: unit.mnvr_uid, name: unit.name, unit_no: Number(unit.unit_no), online: !!unit.online,
        vms_online: false, cameras: Number(unit.cameras) || 0, camera_list: [], remote_url: cms.url, remote_cms: cms.name,
      });
    }
  }
  const out = [...trains.values()].map((t) => ({
    ...t,
    units_total: t.units.length,
    units_online: t.units.filter((u) => u.online).length,
    cameras_total: t.units.reduce((a, u) => a + u.cameras, 0),
  }));
  res.json({ trains: out, units: rows.length + extra, truncated: rows.length >= 600 });
}));

async function loadUnit(req, id) {
  const { rows } = await pool.query(
    `SELECT n.id, n.mnvr_uid, n.name, n.train_no, COALESCE(n.unit_no, n.id) AS unit_no, n.status, n.last_seen, n.current_zone_id AS zone_id, z.name AS zone_name
       FROM nvr_unit n LEFT JOIN zone z ON z.id = n.current_zone_id WHERE n.id = $1 AND n.status <> 'removed'`, [id]);
  const n = rows[0];
  if (!n || !canSeeVmsZone(req.user, n.zone_id)) throw notFound("M-NVR not found");
  return n;
}

router.get("/units/:id", wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const n = await loadUnit(req, id);
  const cfg = await settings.all();
  const online = !!n.last_seen && Date.now() - new Date(n.last_seen).getTime() < cfg.nvr_offline_after_s * 1000;
  const cams = (await pool.query(
    `SELECT id, name, COALESCE(mnvr_camera_id, id) AS camera_no, mount_position, active FROM camera WHERE nvr_id = $1 ORDER BY 3, name`, [id])).rows;
  const vmsOnline = tunnel.isOnline(id);
  res.json({ ...n, online, cameras: cams, vms_online: vmsOnline, proxy: vmsProxy.status(id), read_only: vmsProxy.readOnlyFor(req.user.role), reason: await whyOffline(n, vmsOnline) });
}));

router.post("/units/:id/open", wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const n = await loadUnit(req, id);
  if (!vmsProxy.enabled()) throw Object.assign(conflict("remote VMS access is not configured on this CMS: set VMS_PROXY_PORTS (for example 7200-7299) in config/control-room.conf and restart"), { status: 503 });
  if (!tunnel.isOnline(id)) throw conflict(await whyOffline(n, false));
  const { port, reused } = await vmsProxy.open(id);
  const ticket = vmsProxy.issueTicket(req.user, id);
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").replace(/:\d+$/, "") || "localhost";
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "http").split(",")[0];
  const readOnly = vmsProxy.readOnlyFor(req.user.role);
  await audit(pool, { user: req.user, action: "vms.open", entity: "nvr_unit", entityId: id, zoneId: n.zone_id, details: { port, train_no: n.train_no, read_only: readOnly, reused, via: "vms-dashboard" } });
  res.json({ url: `${proto}://${host}:${port}/__cms/enter?t=${encodeURIComponent(ticket)}`, port, read_only: readOnly, unit: n.name, train_no: n.train_no, unit_no: Number(n.unit_no) });
}));

router.post("/units/:id/close", requireVmsAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  await loadUnit(req, id);
  res.json({ closed: await vmsProxy.close(id) });
}));

module.exports = router;
