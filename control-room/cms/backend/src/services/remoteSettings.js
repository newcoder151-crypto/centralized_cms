/**
 * Remote settings of the M-NVR (its VMS), decided and checked in the CMS.
 *
 * The CMS knows WHAT can be configured (this catalog = the settings the VMS Settings page and its camera pages offer), validates what the
 * operator typed, and turns it into a list of plain operations ("ops"):
 *
 *     { label, method: 'PUT', path: '/api/settings/health', body: {...} [, each_camera: true, camera_nos: [1,2]] }
 *
 * The unit's bridge only EXECUTES such a list against the M-NVR on its own PC (it adds no knowledge of the settings), so adding or changing a
 * setting is a change in this file only. An op with each_camera is repeated for every camera of the unit (path placeholder {camera_id}),
 * or for the camera numbers listed in camera_nos.
 *
 * The same rules (path allow-list) are checked again on the train before anything is executed.
 */
const { badRequest } = require("../errors");

// ---------------------------------------------------------------------------------------------------------------------
// what an op may touch (checked here, and again by the bridge)
// ---------------------------------------------------------------------------------------------------------------------
const OP_PATH_RE =
  /^\/api\/(settings|config|analytics|cameras|onvif|auto-add|mediamtx)(\/[A-Za-z0-9_.\-]+|\/\{camera_id\})*(\?[A-Za-z0-9_=&.\-]{0,80})?$/;
const OP_FORBIDDEN_RE = /(\/users|\/auth|\/system|reboot|shutdown|\.\.|\/credentials)/i;
const OP_METHODS = ["GET", "PUT", "POST"];
const MAX_OPS = 40;
const MAX_BODY_BYTES = 16 * 1024;

function checkOp(op, { allowGet = true } = {}) {
  const errs = [];
  if (!op || typeof op !== "object") return ["operation is not an object"];
  const method = String(op.method || "").toUpperCase();
  if (!OP_METHODS.includes(method) || (!allowGet && method === "GET")) errs.push(`method must be ${allowGet ? "GET, " : ""}PUT or POST`);
  if (typeof op.path !== "string" || !OP_PATH_RE.test(op.path) || OP_FORBIDDEN_RE.test(op.path))
    errs.push(`path '${String(op.path).slice(0, 80)}' is not allowed (only the VMS settings, config, analytics, cameras, onvif, auto-add and mediamtx APIs; never users, auth, system or credentials)`);
  if (op.path && String(op.path).includes("{camera_id}") && !op.each_camera) errs.push("{camera_id} needs each_camera");
  if (op.body !== undefined && (op.body === null || typeof op.body !== "object" || Array.isArray(op.body))) errs.push("body must be a JSON object");
  if (op.body !== undefined && Buffer.byteLength(JSON.stringify(op.body)) > MAX_BODY_BYTES) errs.push("body is larger than 16 KB");
  if (op.pick !== undefined && (!Array.isArray(op.pick) || op.pick.length > 40 || op.pick.some((k) => !/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(String(k))))) errs.push("pick must be a list of field names");
  if (op.timeout_ms !== undefined && !(Number.isInteger(op.timeout_ms) && op.timeout_ms >= 1000 && op.timeout_ms <= 60000)) errs.push("timeout_ms must be 1000..60000");
  if (op.camera_nos !== undefined && (!Array.isArray(op.camera_nos) || op.camera_nos.some((n) => !Number.isInteger(n) || n < 1 || n > 999) || op.camera_nos.length > 100))
    errs.push("camera_nos must be a list of camera numbers 1..999");
  return errs;
}

// ---------------------------------------------------------------------------------------------------------------------
// field helpers
// ---------------------------------------------------------------------------------------------------------------------
const num = (name, label, min, max, hint, unit) => ({ name, label, type: "number", int: true, min, max, hint, unit });
const pct = (name, label, hint) => ({ name, label, type: "number", int: false, min: 0, max: 100, hint, unit: "%" });
const bool = (name, label, hint) => ({ name, label, type: "bool", hint });
const text = (name, label, max, hint, pattern) => ({ name, label, type: "text", max, hint, pattern });
/** options: plain strings, or [value, label] pairs (what the VMS shows) */
const pick = (name, label, options, hint) => ({ name, label, type: "enum", options: options.map((o) => (Array.isArray(o) ? o[0] : o)), labels: Object.fromEntries(options.map((o) => (Array.isArray(o) ? [o[0], o[1]] : [o, o]))), hint });
const slider = (name, label, min, max, hint) => ({ name, label, type: "number", int: true, min, max, ui: "slider", hint });

/** Each section: label, help, fields. `ops(values)` builds the operations for the VALUES the operator ticked (only those). */
const SECTIONS = {
  health: {
    label: "Health monitor",
    help: "How often the M-NVR measures CPU / memory / disk and at what level it warns.",
    read: [{ label: "health", method: "GET", path: "/api/settings/health" }],
    fields: [
      num("poll_interval_sec", "Poll Interval (sec)", 1, 3600, "Seconds between two measurements"),
      pct("cpu_warn_threshold", "CPU Warn %"),
      pct("cpu_critical_threshold", "CPU Critical %"),
      pct("mem_warn_threshold", "Mem Warn %"),
      pct("mem_critical_threshold", "Mem Critical %"),
      pct("disk_warn_threshold", "Disk Warn %"),
      pct("disk_critical_threshold", "Disk Critical %"),
      bool("enable_alerts", "Enable Alerts"),
    ],
    cross(v, errs) {
      for (const k of ["cpu", "mem", "disk"]) {
        const w = v[`${k}_warn_threshold`];
        const c = v[`${k}_critical_threshold`];
        if (w != null && c != null && w > c) errs.push(`${k.toUpperCase()}: the warning level (${w}) must not be above the critical level (${c})`);
      }
    },
    ops: (v) => [{ label: "Health monitor", method: "PUT", path: "/api/settings/health", body: v }],
  },

  recording: {
    label: "Recording",
    help: "Retention, segment size, storage limit, audio and watermark. (The storage folder itself is per unit and is not changed from here.)",
    read: [{ label: "recording", method: "GET", path: "/api/settings/recording" }],
    fields: [
      num("recording_retention_days", "Recording Retention (days)", 1, 3650, "Older footage is removed by the M-NVR"),
      num("log_retention_days", "Log Retention (days)", 1, 3650),
      num("segment_duration_sec", "Segment Duration (sec)", 10, 3600, "Seconds of video per file"),
      num("segment_max_size_mb", "Segment Max Size (MB)", 16, 65536),
      num("max_storage_gb", "Max Storage (GB)", 1, 1000000, "The M-NVR recycles the oldest footage above this"),
      bool("enable_audio", "Enable Audio"),
      bool("enable_watermark", "Enable Watermark"),
    ],
    ops: (v) => [{ label: "Recording", method: "PUT", path: "/api/settings/recording", body: v }],
  },

  hls: {
    label: "Live view (HLS)",
    help: "Segment length and window of the browser live view.",
    read: [{ label: "hls", method: "GET", path: "/api/settings/hls" }],
    fields: [
      num("hls_segment_sec", "Segment Duration (sec)", 1, 60),
      num("hls_window_size", "Window Size (segments)", 2, 100),
      bool("hls_delete_old_segments", "Delete Old Segments"),
    ],
    ops: (v) => [{ label: "Live view (HLS)", method: "PUT", path: "/api/settings/hls", body: v }],
  },

  onvif: {
    label: "ONVIF discovery",
    help: "How the M-NVR looks for cameras on its network.",
    read: [{ label: "onvif", method: "GET", path: "/api/settings/onvif" }],
    fields: [
      text("multicast_ip", "Multicast IP", 64, "Default 239.255.255.250", "^\\d{1,3}(\\.\\d{1,3}){3}$"),
      num("multicast_port", "Multicast port", 1, 65535),
      num("discovery_interval_sec", "Discovery Interval (sec)", 5, 86400),
      num("probe_timeout_ms", "Probe Timeout (ms)", 100, 60000),
      bool("enable_discovery", "Enable Discovery"),
    ],
    ops: (v) => [{ label: "ONVIF discovery", method: "PUT", path: "/api/settings/onvif", body: v }],
  },

  camera_common: {
    label: "Cameras: stream",
    help: "RTSP transport and the AI-detection master switch (the one the AI Model tab turns on), on every camera of each selected M-NVR.",
    per_camera: true,
    read: [{ label: "cameras", method: "GET", path: "/api/cameras?limit=500" }],
    fields: [
      pick("rtsp_transport", "RTSP Transport", [["tcp", "TCP"], ["udp", "UDP"], ["automatic", "Automatic"]]),
      bool("ai_detection_enabled", "AI detection", "Master switch: the AI worker only looks at cameras where this is on"),
    ],
    ops: (v, { camera_nos }) => [{ label: "Cameras (stream)", method: "PUT", path: "/api/cameras/{camera_id}", body: v, each_camera: true, ...(camera_nos ? { camera_nos } : {}) }],
  },

  camera_image: {
    label: "Cameras: image",
    help: "The Image tab of the camera controls. A camera that does not support a value reports it for that camera only.",
    per_camera: true,
    read: [],
    fields: [
      slider("brightness", "Brightness", 0, 100),
      slider("contrast", "Contrast", 0, 100),
      slider("saturation", "Saturation", 0, 100),
      slider("sharpness", "Sharpness", 0, 100),
      bool("wide_dynamic_range", "Wide Dynamic Range"),
      pick("ir_cut_filter", "IR Cut Filter", [["AUTO", "Auto"], ["ON", "On (Night mode)"], ["OFF", "Off (Day mode)"]]),
      pick("exposure_mode", "Exposure Mode", [["AUTO", "Auto"], ["MANUAL", "Manual"]]),
    ],
    ops: (v, { camera_nos }) => [{ label: "Cameras (image)", method: "PUT", path: "/api/onvif/cameras/{camera_id}/image", body: v, each_camera: true, ...(camera_nos ? { camera_nos } : {}) }],
  },

  camera_audio: {
    label: "Cameras: audio",
    help: "The Audio tab of the camera controls. Encoder values must be ones the camera supports.",
    per_camera: true,
    read: [],
    fields: [
      bool("is_enabled", "Audio enabled"),
      pick("encoding", "Encoding", [["G711", "G.711"], ["G726", "G.726"], ["AAC", "AAC"]]),
      pick("bitrate_kbps", "Bitrate (kbps)", [16, 32, 64, 96, 128].map((n) => [n, String(n)])),
      pick("sample_rate_khz", "Sample rate (kHz)", [8, 16, 32, 44.1, 48].map((n) => [n, String(n)])),
    ],
    ops: (v, { camera_nos }) => [{ label: "Cameras (audio)", method: "PUT", path: "/api/onvif/cameras/{camera_id}/audio", body: v, each_camera: true, ...(camera_nos ? { camera_nos } : {}) }],
  },
};

/** The keys of the M-NVR's system configuration page that may be pushed. per_unit = belongs to one unit only (refused for several units). */
const SYSTEM_KEYS = {
  train_number: { label: "Train number", type: "text", max: 40, hint: "Moves the unit to this train (every unit of one train has the same number)" },
  device_name: { label: "Device name", type: "text", max: 70, per_unit: true, hint: "Unique per unit - one unit at a time" },
  coach_number: { label: "Coach number", type: "text", max: 40, per_unit: true },
  installation_date: { label: "Installation date", type: "text", max: 20, per_unit: true, pattern: "^\\d{4}-\\d{2}-\\d{2}$", hint: "YYYY-MM-DD" },
  max_storage_gb: { label: "Maximum storage (GB)", type: "number", int: true, min: 1, max: 1000000 },
  enable_audio: { label: "Enable audio recording", type: "bool" },
  enable_gps: { label: "Enable GPS tracking", type: "bool" },
  enable_watermark: { label: "Enable watermark", type: "bool" },
  enable_face_detection: { label: "Enable face detection / cropping", type: "bool" },
  time_sync_method: { label: "Time synchronisation", type: "enum", options: ["PTP", "NTP", "GPS"] },
  ptp_domain: { label: "PTP domain", type: "number", int: true, min: 0, max: 127 },
  ntp_server: { label: "NTP server", type: "text", max: 120, pattern: "^[A-Za-z0-9.\\-:]+$" },
};

const ANALYTIC_NAMES = ["fall_lean", "smoke", "crowd", "rail_obstacle", "face_capture", "fake"];
const ANALYTIC_RE = /^[a-z][a-z0-9_]{1,40}$/;

// ---------------------------------------------------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------------------------------------------------
function cleanValue(f, raw, errs, ctx) {
  const where = `${ctx}${f.label}`;
  if (f.type === "bool") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === "1" || raw === 1) return true;
    if (raw === "false" || raw === "0" || raw === 0) return false;
    errs.push(`${where}: must be on or off`);
    return undefined;
  }
  if (f.type === "number") {
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (raw === "" || raw === null || !Number.isFinite(n)) { errs.push(`${where}: must be a number`); return undefined; }
    if (f.int && !Number.isInteger(n)) { errs.push(`${where}: must be a whole number`); return undefined; }
    if ((f.min != null && n < f.min) || (f.max != null && n > f.max)) { errs.push(`${where}: must be between ${f.min} and ${f.max}`); return undefined; }
    return n;
  }
  if (f.type === "enum") {
    const hit = f.options.find((o) => String(o) === String(raw));
    if (hit === undefined) { errs.push(`${where}: must be one of ${f.options.join(", ")}`); return undefined; }
    return hit;
  }
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) { errs.push(`${where}: must not be empty`); return undefined; }
  if (s.length > (f.max || 200)) { errs.push(`${where}: at most ${f.max || 200} characters`); return undefined; }
  if (f.pattern && !new RegExp(f.pattern).test(s)) { errs.push(`${where}: not a valid value`); return undefined; }
  return s;
}

function cleanFields(fields, values, errs, ctx = "") {
  const out = {};
  const known = new Map(fields.map((f) => [f.name, f]));
  for (const [k, raw] of Object.entries(values || {})) {
    const f = known.get(k);
    if (!f) { errs.push(`${ctx}unknown setting '${k}'`); continue; }
    if (raw === undefined || raw === null) continue;
    const v = cleanValue(f, raw, errs, ctx);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function cameraNos(v, errs) {
  if (v == null || v === "") return undefined;
  const list = (Array.isArray(v) ? v : String(v).split(/[\s,;]+/)).filter((x) => x !== "").map(Number);
  if (!list.length) return undefined;
  if (list.some((n) => !Number.isInteger(n) || n < 1 || n > 999) || list.length > 100) { errs.push("camera numbers: whole numbers 1..999, separated by commas"); return undefined; }
  return [...new Set(list)].sort((a, b) => a - b);
}

/**
 * sections: { health: {cpu_warn_threshold: 80, ...}, system_config: {items:[{key, value}]}, analytics: {items:[...], camera_nos}, advanced: {ops:[...]}, camera_nos? }
 * Returns { ops, summary } or throws one badRequest listing EVERY problem found. targetCount lets per-unit keys be refused for several units.
 */
function build(sections, { targetCount = 1, isSuper = false } = {}) {
  const errs = [];
  const ops = [];
  const summary = [];
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) throw badRequest("sections: nothing to change");

  for (const [key, vals] of Object.entries(sections)) {
    if (vals == null) continue;
    if (SECTIONS[key]) {
      const sec = SECTIONS[key];
      const camNos = sec.per_camera ? cameraNos(vals.camera_nos, errs) : undefined;
      const { camera_nos, ...rest } = vals;
      const body = cleanFields(sec.fields, rest, errs, `${sec.label}: `);
      if (!Object.keys(body).length) { if (!errs.length) errs.push(`${sec.label}: tick at least one setting`); continue; }
      if (sec.cross) sec.cross(body, errs);
      const made = sec.ops(body, { camera_nos: camNos });
      ops.push(...made);
      summary.push({ section: key, label: sec.label, changes: body, ...(camNos ? { camera_nos: camNos } : {}) });
    } else if (key === "system_config") {
      const items = Array.isArray(vals.items) ? vals.items : [];
      if (!items.length) { errs.push("System configuration: add at least one setting"); continue; }
      const seen = new Set();
      const changes = {};
      for (const it of items) {
        const def = it && SYSTEM_KEYS[it.key];
        if (!def) { errs.push(`System configuration: '${it && it.key}' cannot be changed from here`); continue; }
        if (seen.has(it.key)) { errs.push(`System configuration: '${it.key}' is listed twice`); continue; }
        seen.add(it.key);
        if (def.per_unit && targetCount > 1) { errs.push(`System configuration: '${def.label}' is different for every unit - change it for one M-NVR at a time`); continue; }
        const v = cleanValue({ ...def, name: it.key }, it.value, errs, "System configuration: ");
        if (v === undefined) continue;
        changes[it.key] = v;
        ops.push({ label: `System: ${def.label}`, method: "PUT", path: `/api/config/${it.key}`, body: { config_value: def.type === "bool" ? (v ? "1" : "0") : String(v) } });
      }
      if (Object.keys(changes).length) summary.push({ section: key, label: "System configuration", changes });
    } else if (key === "analytics") {
      // like the VMS "AI Model" tab: each model is switched on (Live = real alerts, Test = logged as [SHADOW] only) or off
      const items = Array.isArray(vals.items) ? vals.items : [];
      if (!items.length) { errs.push("AI models: choose at least one model"); continue; }
      const camNos = cameraNos(vals.camera_nos, errs);
      const changes = {};
      const anyOn = items.some((it) => it && ["live", "test"].includes(it.state));
      const analyticOps = [];
      for (const it of items) {
        const name = String((it && it.analytic) || "").trim();
        if (!ANALYTIC_RE.test(name)) { errs.push(`AI models: '${name}' is not a valid model name (lower-case letters, digits, _)`); continue; }
        if (!["live", "test", "off"].includes(it.state)) { errs.push(`AI model ${name}: choose Live, Test mode or Off`); continue; }
        if (changes[name]) { errs.push(`AI model ${name} is listed twice`); continue; }
        const body = it.state === "off" ? { enabled: false } : { enabled: true, params: { shadow: it.state === "test" } };
        changes[name] = it.state === "live" ? "Live" : it.state === "test" ? "Test mode" : "Off";
        analyticOps.push({ label: `AI model: ${it.label || name}`, method: "PUT", path: `/api/analytics/cameras/{camera_id}/${name}`, body, each_camera: true, ...(camNos ? { camera_nos: camNos } : {}) });
      }
      if (anyOn && !errs.length) ops.push({ label: "AI detection switch on", method: "PUT", path: "/api/cameras/{camera_id}", body: { ai_detection_enabled: true }, each_camera: true, ...(camNos ? { camera_nos: camNos } : {}) });   // the AI worker only looks at cameras whose switch is on (the VMS does the same)
      ops.push(...analyticOps);
      if (Object.keys(changes).length) summary.push({ section: key, label: "AI models (all cameras)", changes, ...(camNos ? { camera_nos: camNos } : {}) });
    } else if (key === "advanced") {
      if (!isSuper) { errs.push("Advanced operations need a super administrator"); continue; }
      const list = Array.isArray(vals.ops) ? vals.ops : [];
      if (!list.length) { errs.push("Advanced: add at least one operation"); continue; }
      list.forEach((o, i) => {
        const method = String((o && o.method) || "").toUpperCase();
        const op = { label: String((o && o.label) || `Advanced ${i + 1}`).slice(0, 80), method, path: o && o.path, ...(o && o.body !== undefined && o.body !== "" ? { body: o.body } : {}), ...(o && o.each_camera ? { each_camera: true } : {}), ...(o && o.camera_nos ? { camera_nos: cameraNos(o.camera_nos, errs) } : {}) };
        if (typeof op.body === "string") { try { op.body = JSON.parse(op.body); } catch (_) { errs.push(`Advanced ${i + 1}: body is not valid JSON`); return; } }
        const e = checkOp(op, { allowGet: false });
        if (e.length) errs.push(...e.map((x) => `Advanced ${i + 1}: ${x}`));
        else ops.push(op);
      });
      summary.push({ section: key, label: "Advanced operations", count: list.length });
    } else errs.push(`unknown section '${key}'`);
  }

  if (errs.length) throw badRequest(errs.slice(0, 12).join("; ") + (errs.length > 12 ? `; ... (${errs.length - 12} more)` : ""));
  if (!ops.length) throw badRequest("nothing to change - tick at least one setting");
  if (ops.length > MAX_OPS) throw badRequest(`too many operations (${ops.length}); at most ${MAX_OPS} in one push`);
  const bad = ops.flatMap((o) => checkOp(o));
  if (bad.length) throw badRequest(bad[0]);
  return { ops, summary };
}

/**
 * The reads that make up "the current settings of a unit". scope 'core' = what the M-NVR keeps in its database (cheap: health, recording, HLS, ONVIF,
 * system keys, the camera list and the AI models of every camera + the model list); scope 'camera' = what the cameras themselves report over ONVIF
 * (picture and audio of every camera; slower, so it is asked for only when those pages are opened).
 */
function readOps(scope = "core") {
  if (scope === "camera") {
    return [
      { label: "image", method: "GET", path: "/api/onvif/cameras/{camera_id}/image", each_camera: true, timeout_ms: 15000, pick: ["brightness", "contrast", "color_saturation", "sharpness", "ir_cut_filter", "wide_dynamic_range", "exposure_mode"] },
      { label: "audio", method: "GET", path: "/api/onvif/cameras/{camera_id}/audio", each_camera: true, timeout_ms: 15000, pick: ["encoding", "bitrate_kbps", "sample_rate_khz", "is_enabled"] },
    ];
  }
  const ops = [];
  for (const s of Object.values(SECTIONS)) ops.push(...(s.read || []));
  ops.push({ label: "config", method: "GET", path: "/api/config" });
  ops.push({ label: "models", method: "GET", path: "/api/analytics/models" });   // the AI model list of the unit (the VMS drop-down)
  ops.push({ label: "ai", method: "GET", path: "/api/analytics/cameras/{camera_id}", each_camera: true, pick: ["analytics"] });   // which model runs on which camera, Live or Test
  return ops;
}

/** What the browser needs to draw the forms (no functions). */
function catalog({ isSuper = false } = {}) {
  const sections = Object.entries(SECTIONS).map(([key, s]) => ({ key, label: s.label, help: s.help, per_camera: !!s.per_camera, fields: s.fields }));
  return {
    sections,
    system_keys: Object.entries(SYSTEM_KEYS).map(([key, d]) => ({ key, ...d })),
    analytics: { names: ANALYTIC_NAMES, states: [["live", "Live"], ["test", "Test mode"], ["off", "Off"]] },
    advanced: isSuper ? { methods: ["PUT", "POST"], path_hint: "/api/settings/health  ·  /api/cameras/{camera_id}  (tick 'each camera' to use {camera_id})" } : null,
    limits: { max_ops: MAX_OPS, max_body_bytes: MAX_BODY_BYTES },
  };
}

/** The AI models a unit reports (GET /api/analytics/models): [{name, label}] or null if the answer has none. */
function modelsOf(result) {
  const m = result && result.responses && result.responses.models;
  const list = m && Array.isArray(m.models) ? m.models : null;
  if (!list) return null;
  return list.filter((x) => x && ANALYTIC_RE.test(String(x.name))).map((x) => ({ name: String(x.name), label: String(x.label || x.name).slice(0, 60) }));
}

const distinct = (list) => { const seen = new Map(); for (const v of list) if (v !== undefined && v !== null) seen.set(JSON.stringify(v), v); return [...seen.values()]; };
const eachBodies = (r) => (r && r.__each ? Object.values(r.cameras || {}).map((c) => c.body).filter(Boolean) : null);
const aiState = (rows, name) => { const row = (rows || []).find((x) => x.analytic === name); return !row || !row.enabled ? "off" : row.params && row.params.shadow === false ? "live" : "test"; };

/**
 * One unit's read_settings answers -> what the form shows for it:
 *   settings: { section: { field: [distinct values] } }   (per-camera sections: the distinct values over its cameras)
 *   system:   { key: value }
 *   ai:       { model: [distinct states live|test|off over its cameras] }
 *   models:   [{name, label}]
 */
function normalizeRead(result) {
  const r = (result && result.responses) || {};
  const settings = {}; const out = { settings };
  for (const [key, s] of Object.entries(SECTIONS)) {
    if (s.per_camera) continue;
    const src = r[key]; if (!src) continue;
    const vals = {};
    for (const f of s.fields) if (src[f.name] !== undefined && src[f.name] !== null) vals[f.name] = [src[f.name]];
    settings[key] = vals;
  }
  const camList = Array.isArray(r.cameras) ? r.cameras : r.cameras && Array.isArray(r.cameras.cameras) ? r.cameras.cameras : null;
  if (camList) {
    settings.camera_common = {
      rtsp_transport: distinct(camList.map((c) => c.rtsp_transport || "tcp")),
      ai_detection_enabled: distinct(camList.map((c) => !!c.ai_detection_enabled)),
    };
    out.cameras = camList.map((c) => ({ camera_id: c.camera_id, name: c.camera_name }));
  }
  const img = eachBodies(r.image);
  if (img && img.length) settings.camera_image = {
    brightness: distinct(img.map((b) => b.brightness)), contrast: distinct(img.map((b) => b.contrast)), saturation: distinct(img.map((b) => b.color_saturation)), sharpness: distinct(img.map((b) => b.sharpness)),
    ir_cut_filter: distinct(img.map((b) => b.ir_cut_filter)), wide_dynamic_range: distinct(img.map((b) => (b.wide_dynamic_range === null || b.wide_dynamic_range === undefined ? undefined : !!b.wide_dynamic_range))), exposure_mode: distinct(img.map((b) => b.exposure_mode)),
  };
  const aud = eachBodies(r.audio);
  if (aud && aud.length) settings.camera_audio = { is_enabled: distinct(aud.map((b) => (b.is_enabled === null || b.is_enabled === undefined ? undefined : !!b.is_enabled))), encoding: distinct(aud.map((b) => b.encoding)), bitrate_kbps: distinct(aud.map((b) => b.bitrate_kbps)), sample_rate_khz: distinct(aud.map((b) => b.sample_rate_khz)) };
  const mdl = modelsOf(result); if (mdl) out.models = mdl;
  const ai = eachBodies(r.ai);
  if (ai && ai.length && mdl) { out.ai = {}; for (const m of mdl) out.ai[m.name] = distinct(ai.map((b) => aiState(b.analytics, m.name))); }
  if (r.config && Array.isArray(r.config.config)) {
    const items = {};
    for (const row of r.config.config) if (SYSTEM_KEYS[row.config_key]) items[row.config_key] = row.config_value;
    out.system = items;
  }
  return out;
}

/**
 * The units' normalized answers -> the current value the form shows:  one value when every selected unit (and camera) has the same, else "mixed" with the distinct values.
 *   settings: { section: { field: { value } | { mixed: [values] } } }, system: { key: ... }, ai: { model: { state } | { mixed: [states] } }, models: [{name, label, units}]
 */
function merge(list) {
  const pack = (arrays) => { const d = distinct(arrays.flat()); return d.length === 1 ? { value: d[0] } : d.length ? { mixed: d } : null; };
  const out = { settings: {}, system: {}, ai: {}, models: [] };
  const fieldsOf = (section) => new Set(list.flatMap((u) => Object.keys((u.settings && u.settings[section]) || {})));
  for (const section of new Set(list.flatMap((u) => Object.keys(u.settings || {})))) {
    out.settings[section] = {};
    for (const f of fieldsOf(section)) { const p = pack(list.map((u) => (u.settings[section] || {})[f] || [])); if (p) out.settings[section][f] = p; }
  }
  for (const k of new Set(list.flatMap((u) => Object.keys(u.system || {})))) { const p = pack(list.map((u) => (u.system && k in u.system ? [u.system[k]] : []))); if (p) out.system[k] = p; }
  const models = new Map();
  for (const u of list) for (const m of u.models || []) { const e = models.get(m.name) || { name: m.name, label: m.label, units: [] }; e.units.push(u.id); models.set(m.name, e); }
  out.models = [...models.values()].sort((a, b) => a.label.localeCompare(b.label));
  for (const m of out.models) { const p = pack(list.map((u) => (u.ai && u.ai[m.name]) || [])); if (p) out.ai[m.name] = p; }
  return out;
}

module.exports = { build, catalog, readOps, normalizeRead, merge, modelsOf, checkOp, SECTIONS, SYSTEM_KEYS, OP_PATH_RE, OP_FORBIDDEN_RE, MAX_OPS };
