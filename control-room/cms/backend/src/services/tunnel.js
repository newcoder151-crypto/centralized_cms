/**
 * Tunnel to a train's M-NVR (its VMS), opened BY the train.
 *
 * A train sits behind 5G / NAT: the CMS cannot connect to it, but the unit's bridge can always connect to the CMS. So the bridge keeps a
 * long-poll open (GET /nvr/v1/tunnel/wait); when an operator opens the VMS of that unit, the CMS parks each browser request here as a "job",
 * the bridge takes it, performs it against the M-NVR on its own PC and posts the answer back (POST /nvr/v1/tunnel/:id/response).
 * Pure HTTP, no extra port and no extra software on the train. State is in memory: a unit is connected to ONE CMS at a time (its home node).
 */
const crypto = require("crypto");

const UNIT_ALIVE_MS = 45000;        // the bridge polls every <= 30 s: no poll for this long = not connected
const JOB_TIMEOUT_MS = 90000;       // a request that the train does not answer in this time fails with 504
const MAX_QUEUE = 400;              // per unit

const units = new Map();            // nvrId -> { jobs: [], waiters: Set<(jobs)=>void>, lastPoll, info }
const pending = new Map();          // job id -> { nvrId, resolve, reject, timer, startedAt }

function unit(nvrId) {
  const k = Number(nvrId);
  if (!units.has(k)) units.set(k, { jobs: [], waiters: new Set(), lastPoll: 0, info: {} });
  return units.get(k);
}

class TunnelError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const isOnline = (nvrId) => { const u = units.get(Number(nvrId)); return !!u && Date.now() - u.lastPoll < UNIT_ALIVE_MS; };
const info = (nvrId) => { const u = units.get(Number(nvrId)); return u ? { ...u.info, last_poll: u.lastPoll ? new Date(u.lastPoll).toISOString() : null, online: isOnline(nvrId) } : { online: false }; };
const queued = (nvrId) => { const u = units.get(Number(nvrId)); return u ? u.jobs.length : 0; };

/** Operator side: send one HTTP request to the unit's VMS and wait for the answer. Resolves { status, headers, body: Buffer }. */
function request(nvrId, { method, path, headers, body }, { timeoutMs = JOB_TIMEOUT_MS } = {}) {
  const u = unit(nvrId);
  if (!isOnline(nvrId)) return Promise.reject(new TunnelError("this M-NVR is not connected to the CMS right now (the train has no coverage, or its bridge is stopped or too old for remote access)", 503));
  if (u.jobs.length >= MAX_QUEUE) return Promise.reject(new TunnelError("too many requests waiting for this M-NVR", 429));
  const id = `${Number(nvrId)}-${crypto.randomBytes(8).toString("hex")}`;
  const job = { id, method, path, headers: headers || {}, body_b64: body && body.length ? Buffer.from(body).toString("base64") : undefined };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      const i = u.jobs.indexOf(job); if (i >= 0) u.jobs.splice(i, 1);
      reject(new TunnelError("the M-NVR did not answer in time (slow 5G link?)", 504));
    }, timeoutMs);
    pending.set(id, { nvrId: Number(nvrId), resolve, reject, timer, startedAt: Date.now() });
    u.jobs.push(job);
    // wake one waiting long-poll
    const w = u.waiters.values().next().value;
    if (w) { u.waiters.delete(w); w(u.jobs.splice(0, 32)); }
  });
}

/** Unit side: the long-poll. Resolves with the jobs waiting (at once if any), or [] after timeoutMs. onClose(fn) registers an abort hook. */
function wait(nvrId, timeoutMs, meta, onClose) {
  const u = unit(nvrId);
  u.lastPoll = Date.now();
  if (meta && typeof meta === "object") u.info = { ...u.info, ...meta };
  if (u.jobs.length) return Promise.resolve(u.jobs.splice(0, 32));
  return new Promise((resolve) => {
    let done = false;
    const finish = (jobs) => { if (done) return; done = true; clearTimeout(timer); u.waiters.delete(finish); u.lastPoll = Date.now(); resolve(jobs || []); };
    const timer = setTimeout(() => finish([]), timeoutMs);
    u.waiters.add(finish);
    onClose && onClose(() => { if (done) return; done = true; clearTimeout(timer); u.waiters.delete(finish); resolve([]); });
  });
}

/** Unit side: the answer to one job. false = unknown / not this unit's / already answered. */
function respond(nvrId, jobId, { status, headers, body }) {
  const p = pending.get(jobId);
  if (!p || p.nvrId !== Number(nvrId)) return false;
  clearTimeout(p.timer); pending.delete(jobId);
  p.resolve({ status, headers: headers || {}, body: body || Buffer.alloc(0), ms: Date.now() - p.startedAt });
  return true;
}
function fail(nvrId, jobId, message, status = 502) {
  const p = pending.get(jobId);
  if (!p || p.nvrId !== Number(nvrId)) return false;
  clearTimeout(p.timer); pending.delete(jobId);
  p.reject(new TunnelError(message || "the M-NVR could not perform the request", status));
  return true;
}

/** Fail everything waiting for a unit (e.g. when it is removed). */
function drop(nvrId, message) {
  const u = units.get(Number(nvrId)); if (!u) return;
  u.jobs.length = 0;
  for (const [id, p] of [...pending]) if (p.nvrId === Number(nvrId)) fail(nvrId, id, message || "connection closed", 503);
}

module.exports = { request, wait, respond, fail, drop, isOnline, info, queued, TunnelError, UNIT_ALIVE_MS };
