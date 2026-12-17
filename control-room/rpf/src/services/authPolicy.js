/**
 * Shared security helpers (OWASP ASVS V2 authentication, V3 session, V11 business logic / rate limits).
 * The same password and token rules as the CMS part (cms/backend/src/services/authPolicy.js).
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

module.exports = { isDefaultPassword, passwordProblem, DEFAULT_PASSWORDS, pwTag, tagMatches, JWT_VERIFY };
