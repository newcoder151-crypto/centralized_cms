# Security notes (OWASP Top 10 / ASVS)

| OWASP | What the control room does |
|---|---|
| A01 Broken access control | Role checks on every request (`super_admin`, `zone_admin`, `operator`, `post_user`, `vms_user`); zone / post scoping in every query; each dashboard has its own token and refuses the others'. |
| A02 Cryptographic failures | bcrypt (cost 12) for passwords; HS256-only signed tokens with the secret kept in `.env`; HSTS is sent when served over HTTPS; secure cookie flag on the VMS proxy session over HTTPS. |
| A03 Injection | Every SQL statement is parameterised; search text is escaped; the browser pages build the DOM with text nodes (no `innerHTML` from data). |
| A04 Insecure design | Default passwords (`Admin@123`) open nothing but "set a new password"; the console and RPF logins refuse them. |
| A05 Misconfiguration | CORS is same-origin only (`CORS_ORIGINS` for exceptions); CSP with `object-src 'none'`, `frame-ancestors 'none'`; `nosniff`, `no-referrer`, `Permissions-Policy`, COOP/CORP; no stack traces or database messages in responses. |
| A06 Vulnerable components | `npm audit` reports 0 vulnerabilities (CMS and RPF). Re-run `npm audit` before each release. |
| A07 Authentication failures | Password policy (10+ characters, upper, lower, digit, special, not the username, not common); lock-out after 10 failures per address+user and 20 sign-ins per minute per address; changing a password ends all its sessions. Sign-ins have no automatic timeout (operational requirement of the control-room screens): they end only at sign-out, a password change or when the account is disabled; `SESSION_LIMIT_HOURS` can set a limit. |
| A08 Integrity failures | Token algorithm is pinned; evidence files carry checksums and a custody chain (existing). |
| A09 Logging | Sign-ins (successful, failed, default-password), password changes, dashboard opens and VMS opens are written to the audit trail. |
| A10 SSRF | The server never fetches a URL given by a user; the VMS proxy only talks to the tunnel of the chosen M-NVR. |

## Deploy for audit

* **HTTPS**: put the control room behind a TLS reverse proxy (nginx / HAProxy) that forwards `X-Forwarded-Proto`; the server trusts a proxy on the same machine. Do not expose the plain ports 7080 / 7090 / 7200-7299 outside the control-room network.
* **M-NVR trust**: units identify themselves by certificate fingerprint. Terminate mutual TLS at the gateway and forward `X-Client-Cert-Fingerprint`; do not let the train network reach the CMS port directly without it.
* **Database**: keep PostgreSQL on localhost or a private network; use the `rpf_app` least-privilege role (`RPF_LEAST_PRIVILEGE=1`).
* Change `Admin@123` at the first sign-in, keep `.env` readable only by the service user, back up `data/` and the database.

## Known limits (not solved by code alone)

* Sessions never time out by default (`SESSION_LIMIT_HOURS=0`, `VMS_PROXY_IDLE_MIN=0`), which is weaker than ASVS V3.3; set a number of hours to enable expiry. Session tokens live in browser storage (protected by CSP, not by `HttpOnly` cookies).
* The CMS console's CSP still allows inline styles (`style-src 'unsafe-inline'`).
* STQC certification also needs the lab's own testing (VAPT), documentation, and the deployment checks above; this file is the developer's evidence, not the certificate.
