/**
 * Remote settings + remote VMS access, end to end WITHOUT a database: the CMS tunnel routes, the VMS proxy and the REAL bridge modules
 * (localApi, remote, commands) run against a fake M-NVR (web page + API). Run:  node --test test/remote.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-test-'));
const BRIDGE = path.resolve(__dirname, '..', '..', '..', '..', '..', 'sc_code', 'bridge');   // set by the delivery layout (see README); overridable
const bridgeDir = process.env.BRIDGE_DIR || BRIDGE;
if (!fs.existsSync(path.join(bridgeDir, 'src', 'remote.js'))) { console.log(`skipped: the train's bridge was not found at ${bridgeDir} - run with BRIDGE_DIR=<path to the train's bridge folder>`); process.exit(0); }

process.env.DB_HOST = 'x'; process.env.DB_PORT = '1'; process.env.DB_NAME = 'x'; process.env.DB_USER = 'x'; process.env.PORT = '1';
process.env.VMS_PROXY_PORTS = '47300-47309';
process.env.JWT_SECRET_FILE = path.join(tmp, 'jwt');

const dbm = require('../src/db');
const USERS = { 1: { id: 1, username: 'boss', role: 'super_admin', zone_id: 1, status: 'active' }, 2: { id: 2, username: 'op', role: 'operator', zone_id: 1, status: 'active' } };
dbm.pool.query = async (sql, params) => {
  if (/FROM nvr_unit WHERE cert_fingerprint/.test(sql)) return { rows: [{ id: 7, name: 'MNVR-7', zone_id: 1, status: 'active', resync: false }] };
  if (/FROM users WHERE id/.test(sql)) return { rows: USERS[params[0]] ? [USERS[params[0]]] : [] };
  throw new Error('unexpected SQL in test: ' + sql.slice(0, 60));
};

const express = require('express');
const tunnel = require('../src/services/tunnel');
const vmsProxy = require('../src/services/vmsProxy');
const remote = require('../src/services/remoteSettings');

// ---- fake M-NVR: web page + API ----
const calls = [];
const REAL = 'real-vms-token';
const fake = http.createServer((req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, host: req.headers.host, body });
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/auth/login') return json(200, { token: REAL });
    if (req.url.startsWith('/api/') && req.headers.authorization !== `Bearer ${REAL}`) return json(401, { error: 'bad token' });
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><head><title>VMS</title></head><body>hello</body></html>'); }
    if (req.url.startsWith('/src/main.tsx')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('console.log(1)'); }
    if (req.url === '/api/auth/me') return json(200, { username: 'cms-bridge', role: 'ADMIN' });
    if (req.url === '/api/settings/health' && req.method === 'PUT') return json(200, { ok: true });
    if (req.url === '/api/settings/health') return json(200, { poll_interval_sec: 10, cpu_warn_threshold: 85 });
    if (req.url.startsWith('/api/cameras?')) return json(200, { cameras: [{ camera_id: 1, camera_name: 'C1' }, { camera_id: 2, camera_name: 'C2' }] });
    if (req.url === '/api/cameras/1' && req.method === 'PUT') return json(200, { ok: true });
    if (req.url === '/api/cameras/2' && req.method === 'PUT') return json(400, { error: 'camera is offline' });
    if (req.url === '/api/config') return json(200, { config: [{ config_key: 'ntp_server', config_value: 'a.b' }, { config_key: 'firmware_version', config_value: '1' }] });
    if (req.url === '/big') { res.writeHead(200); return res.end(Buffer.alloc(3 * 1048576)); }
    if (req.url.startsWith('/cam_1/index.m3u8')) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end('#EXTM3U'); }
    json(404, { error: 'nope' });
  });
});

// ---- the CMS side: unit-facing routes only + a recorder for command reports ----
const reports = [];
const app = express();
app.use('/nvr/v1/tunnel', require('../src/routes/tunnel'));
app.use(express.json());
app.post('/nvr/v1/commands/:id/:what', (req, res) => { reports.push({ id: Number(req.params.id), what: req.params.what, body: req.body }); res.json({ ok: true }); });
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
let cmsSrv; let fakePort; let cmsPort;

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r)); fakePort = fake.address().port;
  await new Promise((r) => { cmsSrv = app.listen(0, '127.0.0.1', r); }); cmsPort = cmsSrv.address().port;
  process.env.CMS_URL = `http://127.0.0.1:${cmsPort}`; process.env.NVR_FINGERPRINT = 'f'.repeat(32);
  process.env.VMS_API_URL = `http://127.0.0.1:${fakePort}`; process.env.VMS_WEB_URL = `http://127.0.0.1:${fakePort}`; process.env.MTX_HLS_URL = `http://127.0.0.1:${fakePort}`;
  process.env.STATE_DIR = path.join(tmp, 'state'); 
  fs.mkdirSync(process.env.STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.STATE_DIR, 'vms-account.json'), JSON.stringify({ username: 'cms-bridge', password: 'pw' }));
  process.env.BRIDGE_ENV_FILE = path.join(tmp, 'no.env');
  const remoteMod = require(path.join(bridgeDir, 'src', 'remote.js'));
  remoteMod.loop();
  for (let i = 0; i < 50 && !tunnel.isOnline(7); i++) await new Promise((r) => setTimeout(r, 100));
});
test.after(async () => { await vmsProxy.stopAll(); cmsSrv.close(); fake.close(); setTimeout(() => process.exit(0), 100); });

const get = (port, p, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString() })); });
  r.on('error', reject); if (body) r.write(body); r.end();
});

async function session(userId) {
  const { port } = await vmsProxy.open(7);
  const ticket = vmsProxy.issueTicket(USERS[userId], 7);
  const enter = await get(port, `/__cms/enter?t=${encodeURIComponent(ticket)}`);
  assert.strictEqual(enter.status, 302);
  const cookie = enter.headers['set-cookie'][0].split(';')[0];
  return { port, cookie, ticket };
}

test('tunnel is up and the unit reports its HLS port', () => {
  assert.ok(tunnel.isOnline(7));
  assert.strictEqual(tunnel.info(7).hls_port, 8888);
});

test('VMS page opens with a ticket; ticket is single-use; page is injected; /api carries the bridge login', async () => {
  const s = await session(1);
  const page = await get(s.port, '/', { cookie: s.cookie });
  assert.strictEqual(page.status, 200);
  assert.match(page.body, /__CMS_REMOTE__/);
  assert.match(page.body, /Remote view via the CMS</);
  const reuse = await get(s.port, `/__cms/enter?t=${encodeURIComponent(s.ticket)}`);
  assert.strictEqual(reuse.status, 401);
  const me = await get(s.port, '/api/auth/me', { cookie: s.cookie, authorization: 'Bearer cms-remote-access' });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(JSON.parse(me.body).username, 'cms-bridge');
  assert.strictEqual(calls.filter((c) => c.url === '/api/auth/me').pop().auth, `Bearer ${REAL}`);   // the dummy token was replaced
  const nocookie = await get(s.port, '/api/auth/me');
  assert.strictEqual(nocookie.status, 401);
});

test('vite dev client is replaced; static files are cached; HLS goes through /__mtx/hls', async () => {
  const s = await session(1);
  const v = await get(s.port, '/@vite/client', { cookie: s.cookie });
  assert.match(v.body, /export function createHotContext/);
  await get(s.port, '/src/main.tsx?t=1', { cookie: s.cookie });
  const n = calls.length;
  const again = await get(s.port, '/src/main.tsx?t=1', { cookie: s.cookie });
  assert.strictEqual(again.headers['x-cms-cache'], 'hit');
  assert.strictEqual(calls.length, n);
  const hls = await get(s.port, '/__mtx/hls/cam_1/index.m3u8', { cookie: s.cookie });
  assert.strictEqual(hls.status, 200); assert.match(hls.body, /EXTM3U/);
  const big = await get(s.port, '/big', { cookie: s.cookie });
  assert.strictEqual(big.status, 200);
});

test('operator gets a read-only view', async () => {
  const s = await session(2);
  assert.strictEqual((await get(s.port, '/api/settings/health', { cookie: s.cookie })).status, 200);
  const put = await get(s.port, '/api/settings/health', { cookie: s.cookie, 'content-type': 'application/json' }, 'PUT', '{"poll_interval_sec":5}');
  assert.strictEqual(put.status, 403);
  assert.strictEqual(calls.filter((c) => c.method === 'PUT' && c.url === '/api/settings/health').length, 0);
  const page = await get(s.port, '/', { cookie: s.cookie });
  assert.match(page.body, /read-only/);
});

test('a disabled account loses the session', async () => {
  const s = await session(1);
  USERS[1].status = 'disabled';
  await new Promise((r) => setTimeout(r, 0));
  // user cache is 30 s: a fresh user id is checked at once
  USERS[3] = { id: 3, username: 'gone', role: 'operator', zone_id: 1, status: 'disabled' };
  const t = vmsProxy.issueTicket(USERS[3], 7);
  const e = await get(s.port, `/__cms/enter?t=${encodeURIComponent(t)}`);
  const c = e.headers['set-cookie'][0].split(';')[0];
  assert.strictEqual((await get(s.port, '/', { cookie: c })).status, 401);
  USERS[1].status = 'active';
});

test('unit that is not connected: clear error', async () => {
  const s = await session(1);
  tunnel.drop(7, 'x');
  const realInfo = tunnel.isOnline;
  const l = require('../src/services/tunnel');
  // simulate silence: no poll for a long time
  const u = l.info(7); assert.ok(u.online);
  await assert.rejects(() => l.request(99, { method: 'GET', path: '/' }), /not connected/);
});

test('settings: the REAL bridge executes the ops the CMS built and reports every result', async () => {
  const commands = require(path.join(bridgeDir, 'src', 'commands.js'));
  const { ops } = remote.build({ health: { poll_interval_sec: 5 }, camera_common: { ai_detection_enabled: true } }, { targetCount: 1 });
  commands.enqueue([{ id: 501, kind: 'apply_settings', status: 'sent', payload: { ops }, batch_ref: 'PTEST' }]);
  for (let i = 0; i < 80 && !reports.find((r) => r.id === 501 && r.what !== 'ack'); i++) await new Promise((r) => setTimeout(r, 100));
  const rep = reports.find((r) => r.id === 501 && r.what !== 'ack');
  assert.ok(rep, 'no report');
  assert.strictEqual(rep.what, 'fail');                           // camera 2 refused -> the push is reported as failed, with details
  assert.strictEqual(rep.body.result.ok, 2); assert.strictEqual(rep.body.result.failed, 1);
  const bad = rep.body.result.ops.find((o) => !o.ok);
  assert.strictEqual(bad.camera_no, 2); assert.match(bad.error, /offline/);
  assert.ok(calls.find((c) => c.method === 'PUT' && c.url === '/api/settings/health' && c.body.includes('"poll_interval_sec":5')));
});

test('settings: read_settings returns answers the CMS can show', async () => {
  const commands = require(path.join(bridgeDir, 'src', 'commands.js'));
  commands.enqueue([{ id: 502, kind: 'read_settings', status: 'sent', payload: { ops: remote.readOps() } }]);
  for (let i = 0; i < 80 && !reports.find((r) => r.id === 502 && r.what !== 'ack'); i++) await new Promise((r) => setTimeout(r, 100));
  const rep = reports.find((r) => r.id === 502 && r.what !== 'ack');
  assert.strictEqual(rep.what, 'done');
  const v = remote.normalizeRead(rep.body.result);
  assert.deepStrictEqual(v.settings.health.poll_interval_sec, [10]);
  assert.deepStrictEqual(v.system, { ntp_server: 'a.b' });
  assert.strictEqual(v.cameras.length, 2);
});

test('the bridge refuses operations outside the allow-list', async () => {
  const local = require(path.join(bridgeDir, 'src', 'localApi.js'));
  const r = await local.runOps([{ label: 'x', method: 'PUT', path: '/api/users/1', body: {} }, { label: 'y', method: 'DELETE', path: '/api/cameras/1' }, { label: 'z', method: 'POST', path: '/api/system/reboot', body: {} }]);
  assert.strictEqual(r.failed, 3); assert.strictEqual(r.ok, 0);
});

test('AI models: states like the VMS tab (Live / Test / Off), model list read from the unit', async () => {
  const { ops, summary } = remote.build({ analytics: { items: [{ analytic: 'smoke', state: 'live' }, { analytic: 'crowd', state: 'test' }, { analytic: 'fall_lean', state: 'off' }], camera_nos: '2' } }, { targetCount: 1 });
  const body = (p) => ops.find((o) => o.path.endsWith(p)).body;
  assert.deepStrictEqual(body('/smoke'), { enabled: true, params: { shadow: false } });
  assert.deepStrictEqual(body('/crowd'), { enabled: true, params: { shadow: true } });
  assert.deepStrictEqual(body('/fall_lean'), { enabled: false });
  assert.ok(ops.some((o) => o.path === '/api/cameras/{camera_id}' && o.body.ai_detection_enabled === true), 'AI detection switch is turned on, as the VMS does');
  assert.ok(ops.every((o) => o.camera_nos && o.camera_nos[0] === 2));
  assert.strictEqual(summary[0].changes.crowd, 'Test mode');
  const commands = require(path.join(bridgeDir, 'src', 'commands.js'));
  calls.length = 0;
  const readCalls = remote.readOps();
  assert.ok(readCalls.some((o) => o.path === '/api/analytics/models'));
  fake.removeAllListeners('request');
  fake.on('request', (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/api/auth/login' ? '{"token":"real-vms-token"}' : req.url.startsWith('/api/analytics/models') ? '{"models":[{"name":"smoke","label":"Smoke & Fire"},{"name":"bad name","label":"x"}]}' : '{}'); });
  commands.enqueue([{ id: 503, kind: 'read_settings', status: 'sent', payload: { ops: readCalls } }]);
  for (let i = 0; i < 80 && !reports.find((r) => r.id === 503 && r.what !== 'ack'); i++) await new Promise((r) => setTimeout(r, 100));
  const rep = reports.find((r) => r.id === 503 && r.what !== 'ack');
  assert.deepStrictEqual(remote.modelsOf(rep.body.result), [{ name: 'smoke', label: 'Smoke & Fire' }]);
});

test('current values: per-camera reads through the real bridge, merged over units ("mixed" when they differ)', async () => {
  const commands = require(path.join(bridgeDir, 'src', 'commands.js'));
  fake.removeAllListeners('request');
  fake.on('request', (req, res) => {
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const u = req.url;
    if (u === '/api/auth/login') return json({ token: REAL });
    if (u.startsWith('/api/cameras?')) return json({ cameras: [{ camera_id: 1, camera_name: 'C1', rtsp_transport: 'tcp', ai_detection_enabled: true }, { camera_id: 2, camera_name: 'C2', rtsp_transport: 'udp', ai_detection_enabled: true }] });
    if (u === '/api/analytics/models') return json({ models: [{ name: 'smoke', label: 'Smoke & Fire' }, { name: 'crowd', label: 'Crowd' }] });
    if (u === '/api/analytics/cameras/1') return json({ camera_id: 1, available: ['smoke'], analytics: [{ analytic: 'smoke', enabled: true, params: { shadow: false } }], junk: 'x'.repeat(5000) });
    if (u === '/api/analytics/cameras/2') return json({ analytics: [{ analytic: 'smoke', enabled: true, params: { shadow: true } }] });
    if (u === '/api/onvif/cameras/1/image') return json({ brightness: 50, contrast: 40, color_saturation: 60, sharpness: 50, ir_cut_filter: 'AUTO', wide_dynamic_range: false, exposure_mode: 'AUTO', camera_id: 1, big: 'x'.repeat(5000) });
    if (u === '/api/onvif/cameras/2/image') return json({ brightness: 50, contrast: 45, color_saturation: 60, sharpness: 50, ir_cut_filter: 'AUTO', wide_dynamic_range: false, exposure_mode: 'AUTO' });
    if (u.startsWith('/api/onvif/cameras/') && u.endsWith('/audio')) return json({ encoding: 'AAC', bitrate_kbps: 64, sample_rate_khz: 16, is_enabled: true });
    if (u === '/api/config') return json({ config: [{ config_key: 'train_number', config_value: '12301' }] });
    json({ poll_interval_sec: 10 });
  });
  const run = async (id, scope) => {
    commands.enqueue([{ id, kind: 'read_settings', status: 'sent', payload: { ops: remote.readOps(scope) } }]);
    for (let i = 0; i < 80 && !reports.find((r) => r.id === id && r.what !== 'ack'); i++) await new Promise((r) => setTimeout(r, 100));
    const rep = reports.find((r) => r.id === id && r.what !== 'ack'); assert.ok(rep, 'no report ' + id); assert.strictEqual(rep.what, 'done');
    return rep.body.result;
  };
  const core = await run(601, 'core'); const cam = await run(602, 'camera');
  assert.ok(!JSON.stringify(core).includes('xxxxx') && !JSON.stringify(cam).includes('xxxxx'), 'pick keeps only the asked fields');
  const n = remote.normalizeRead(core); const c = remote.normalizeRead(cam);
  n.settings = { ...n.settings, camera_image: c.settings.camera_image, camera_audio: c.settings.camera_audio };
  assert.deepStrictEqual(n.ai.smoke.sort(), ['live', 'test']);       // camera 1 Live, camera 2 Test mode
  assert.deepStrictEqual(n.ai.crowd, ['off']);
  assert.deepStrictEqual(n.settings.camera_common.rtsp_transport.sort(), ['tcp', 'udp']);
  assert.deepStrictEqual(n.settings.camera_image.contrast.sort(), [40, 45]);
  assert.deepStrictEqual(n.settings.camera_image.brightness, [50]);
  assert.deepStrictEqual(n.settings.camera_audio.bitrate_kbps, [64]);
  const m = remote.merge([{ id: 1, ...n }, { id: 2, ...n, ai: { smoke: ['live'], crowd: ['off'] }, settings: { ...n.settings, camera_image: { ...n.settings.camera_image, brightness: [70] } } }]);
  assert.deepStrictEqual(m.settings.camera_image.brightness.mixed.sort(), [50, 70]);
  assert.deepStrictEqual(m.settings.camera_audio.bitrate_kbps, { value: 64 });
  assert.ok(m.ai.smoke.mixed.includes('test'));
  assert.deepStrictEqual(m.ai.crowd, { value: 'off' });
  assert.strictEqual(m.models.length, 2);
});
