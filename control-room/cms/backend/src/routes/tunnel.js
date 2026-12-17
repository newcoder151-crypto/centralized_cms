/**
 * Unit side of the tunnel (see services/tunnel.js). Mounted at /nvr/v1/tunnel BEFORE the global JSON parser (the answers are raw bytes).
 *   GET  /wait?timeout=25&hls=8888     long-poll: the browser requests waiting for this unit (JSON list)
 *   POST /:id/response                 the answer: raw body, status in X-Tunnel-Status, headers (base64 JSON) in X-Tunnel-Headers
 *   POST /:id/error                    { error } the unit could not perform the request
 */
const express = require("express");
const { requireNvr } = require("../middleware/auth");
const tunnel = require("../services/tunnel");
const { badRequest, wrap } = require("../errors");

const router = express.Router();
router.use(requireNvr);

router.get("/wait", wrap(async (req, res) => {
  const timeout = Math.min(30, Math.max(1, Number(req.query.timeout) || 25)) * 1000;
  const meta = {};
  if (/^\d{2,5}$/.test(String(req.query.hls || ""))) meta.hls_port = Number(req.query.hls);
  if (/^[\w.\-]{1,20}$/.test(String(req.query.v || ""))) meta.bridge_remote_v = String(req.query.v);
  let abort;
  req.on("close", () => abort && abort());
  const jobs = await tunnel.wait(req.nvr.id, timeout, meta, (fn) => { abort = fn; });
  if (!res.writableEnded && !req.destroyed) res.json(jobs);
}));

router.post("/:id/response", express.raw({ type: () => true, limit: "48mb" }), wrap(async (req, res) => {
  const status = Number(req.get("x-tunnel-status"));
  if (!Number.isInteger(status) || status < 100 || status > 599) throw badRequest("X-Tunnel-Status is required");
  let headers = {};
  try { headers = JSON.parse(Buffer.from(String(req.get("x-tunnel-headers") || ""), "base64").toString("utf8") || "{}"); } catch (_) { throw badRequest("X-Tunnel-Headers is not valid"); }
  const ok = tunnel.respond(req.nvr.id, String(req.params.id), { status, headers, body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0) });
  res.json({ ok }); // ok:false = nobody waits for it any more (the operator closed the page / timed out): the unit just drops it
}));

router.post("/:id/error", express.json({ limit: "16kb" }), wrap(async (req, res) => {
  const ok = tunnel.fail(req.nvr.id, String(req.params.id), String((req.body && req.body.error) || "the M-NVR could not perform the request").slice(0, 300), Number(req.body && req.body.status) || 502);
  res.json({ ok });
}));

module.exports = router;
