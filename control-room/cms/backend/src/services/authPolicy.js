/**
 * Shared security helpers (OWASP ASVS V2 authentication, V3 session, V11 business logic / rate limits).
 * rpf/src/services/authPolicy.js carries the same password and token rules for the RPF part.
 */
const crypto = require("crypto");

// ---- passwords ------------------------------------------------------------------------------------------------------------
// Accounts created by the launcher start with one of these; they must be replaced at the first sign-in (see routes/hub.js).
const DEFAULT_PASSWORDS = ["Admin@123", "cms-demo-123"];
const COMMON = ["password", "passw0rd", "qwerty", "letmein", "welcome", "admin", "changeme", "iloveyou", "123456", "12345678"];

const isDefaultPassword = (pw) => DEFAULT_PASSWORDS.includes(String(pw));

/** Returns a message when the password is not acceptable, else null. */
function passwordProblem(pw, username = "") {
  if (typeof pw !== "string") return "the password is required";
  if (pw.length < 10) return "the password must be at least 10 characters";
  if (pw.length > 128) return "the password must be at most 128 characters";
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/[0-9]/.test(pw) || !/[^A-Za-z0-9]/.test(pw))
    return "the password needs an upper-case letter, a lower-case letter, a digit and a special character";
  const low = pw.toLowerCase();
  const u = String(username || "").toLowerCase();
  if (u.length >= 3 && low.includes(u)) return "the password must not contain the username";
  if (isDefaultPassword(pw) || COMMON.some((c) => low.includes(c))) return "that password is too common - choose another";
  if (/(.)\1{3,}/.test(pw)) return "the password must not repeat one character four or more times";
  return null;
}

// ---- tokens ---------------------------------------------------------------------------------------------------------------
/** A short tag of the password hash, carried in every session token: changing or resetting a password ends all its sessions. */
const pwTag = (hash) => crypto.createHash("sha256").update(String(hash || "")).digest("hex").slice(0, 16);
const tagMatches = (payload, hash) => {
  const a = Buffer.from(String(payload.ph || "")), b = Buffer.from(pwTag(hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const JWT_VERIFY = { algorithms: ["HS256"] };   // never accept "none" or another algorithm

// ---- rate limiting --------------------------------------------------------------------------------------------------------
/** Fixed-window limiter per client address. Answers 429 with Retry-After. */
function rateLimit({ windowMs = 60000, max = 60, name = "requests" } = {}) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now(), key = req.ip || "?";
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; hits.set(key, h); }
    if (++h.n > max) {
      res.set("Retry-After", String(Math.ceil((h.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: `too many ${name}, slow down and try again shortly` });
    }
    next();
  };
}

// ---- response headers -----------------------------------------------------------------------------------------------------
function securityHeaders(req, res, next) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Permitted-Cross-Domain-Policies": "none",
  });
  if (req.secure) res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");   // behind an HTTPS reverse proxy
  next();
}

module.exports = { isDefaultPassword, passwordProblem, DEFAULT_PASSWORDS, pwTag, tagMatches, JWT_VERIFY, rateLimit, securityHeaders };
