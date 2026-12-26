#!/usr/bin/env bash
# =============================================================================
# CONTROL-ROOM PC:   CMS + RPF  (with their PostgreSQL database and the footage folder)
#
#   bash start.sh                  start CMS + RPF (first run also sets up the database)
#   bash start.sh stop | restart | status | logs [cms|rpf]
#   bash start.sh allow-train      asks which train PC / network may connect to this PC's database (or:  allow-train <ip|network/bits>)
#   bash start.sh choose-ip        choose which of this PC's addresses the train uses to reach it (asked on first start)
#   bash start.sh check-peers      which CMS of config/cms-peers.conf are connected, and why not
#   bash start.sh trains           which trains have connected and when they last reported
#   bash start.sh reset-passwords  set every CMS + RPF account to Admin@123
#   bash start.sh diagnose-footage | check-footage
#   bash start.sh --demo-data      (with start) also load demo zones/posts/logins into a fresh CMS
#
# The train (M-NVR + bridge) runs on ANOTHER PC: see ../train/start.sh. The bridge talks to this PC exactly as before:
#   HTTP        http://<this-pc>:<CMS_PORT>/nvr/v1    heartbeat, GPS, alerts, footage upload   (CMS)
#   PostgreSQL  <this-pc>:<DB_PORT>              its one-time self-registration rows      (database "cms")
# Needs: Linux with Node 18+, PostgreSQL 15+ with PostGIS, ffmpeg, psql, curl (installed for you if sudo allows).
# OFFLINE: with the offline/ folder next to this script (see README-OFFLINE.md) nothing is downloaded: Node.js + npm and the npm packages
#          are bundled, and the Ubuntu packages are installed from offline/apt-repo on the first start.
# =============================================================================
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RPFD="$ROOT/rpf"; CMSD="$ROOT/cms"
LOGS="$ROOT/logs"; mkdir -p "$LOGS"
say(){ printf '\033[32m==>\033[0m %s\n' "$*"; }; warn(){ printf '\033[33mwarn:\033[0m %s\n' "$*" >&2; }; die(){ printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
envget(){ [[ -f "$1" ]] && grep -E "^$2=" "$1" | tail -n1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'; }
wait_url(){ for _ in $(seq 1 "${3:-90}"); do curl -fs -m 2 -o /dev/null "$1" && return 0; sleep 1; done; return 1; }

# ---- settings: hosts, ports, database names live in config/control-room.conf (nothing is hard-coded in this script) -----------
CFG="${IPVSS_CONFIG:-$ROOT/config/control-room.conf}"
[[ -r "$CFG" ]] || die "config file not found: $CFG   (it holds this PC's ports and hosts; restore it from the project, or point IPVSS_CONFIG at yours)"
cfg(){ grep -E "^$1=" "$CFG" | tail -n1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'; }
cfg_need(){ local v="${!1:-}"; [[ -n "$v" ]] || v="$(cfg "$1")"; [[ -n "$v" ]] || die "$1 is not set in $CFG"; printf '%s' "$v"; }
CFG_LOOPBACK_HOST="$(cfg_need LOOPBACK_HOST)"; CFG_DB_HOST="$(cfg_need DB_HOST)"; CFG_DB_PORT="$(cfg_need DB_PORT)"
CFG_DB_NAME="$(cfg_need DB_NAME)"; CFG_DB_USER="$(cfg_need DB_USER)"; CFG_DB_ADMIN_USER="$(cfg_need DB_ADMIN_USER)"
CFG_CMS_PORT="$(cfg_need CMS_PORT)"; CFG_RPF_PORT="$(cfg_need RPF_PORT)"; CFG_LOCAL_HOSTS="$(cfg_need LOCAL_HOST_NAMES)"
# several CMS finding each other (config/control-room.conf; an environment variable of the same name wins for this run). Exported: CMS + RPF read them.
export_cluster_conf() {
  local k v
  for k in CMS_DISCOVERY CMS_DISCOVERY_SCAN CMS_DISCOVERY_PORT CMS_CLUSTER_KEY CMS_DISCOVERY_BROADCAST CMS_SEED_URLS CMS_NODE_NAME CMS_NODE_LOCATION CMS_CLUSTER CMS_FOOTAGE_COPIES CMS_PEER_NETWORKS CMS_PG_PEER_CAPACITY CMS_PG_MAX_SLOT_WAL_MB CMS_CLUSTER_START_DELAY_S CMS_MIRROR_PER_TICK CMS_REPL_USER EVIDENCE_COPY EVIDENCE_LOCK_FILES EVIDENCE_IMMUTABLE EVIDENCE_AUDIT_MINUTES EVIDENCE_AUDIT_BUDGET_MB EVIDENCE_TRASH_DAYS; do
    v="${!k:-}"; [[ -n "$v" ]] || v="$(cfg "$k")"
    export "$k=$v"
  done
  CFG_DISCOVERY_PORT="$CMS_DISCOVERY_PORT"
}
export_cluster_conf
# config/cms-peers.conf -> CMS_PEERS (URLs for the backend) and PEER_HOSTS (to open the database and firewall for exactly these PCs)
PEERS_FILE="$ROOT/config/cms-peers.conf"
load_peers() {
  local line host port ip urls=()
  PEER_HOSTS=()
  [[ -f "$PEERS_FILE" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"; line="${line//[$' \t\r']/}"; line="${line#*://}"; line="${line%%/*}"
    [[ -n "$line" ]] || continue
    host="${line%%:*}"; port="$CFG_CMS_PORT"; [[ "$line" == *:* ]] && port="${line##*:}"
    ip="$(getent ahostsv4 "$host" 2>/dev/null | awk 'NR==1{print $1}')"; ip="${ip:-$host}"
    urls+=("http://$ip:$port"); PEER_HOSTS+=("$ip")
  done < "$PEERS_FILE"
  CMS_PEERS="$(IFS=,; echo "${urls[*]}")"; export CMS_PEERS
}
load_peers
CFG_PREFERRED_PREFIX="${PREFERRED_NETWORK_PREFIX:-$(cfg PREFERRED_NETWORK_PREFIX)}"; CFG_SKIP_PREFIXES="${SKIP_NETWORK_PREFIXES:-$(cfg SKIP_NETWORK_PREFIXES)}"

# ---- offline bundle (config/control-room.conf: OFFLINE_*): Node.js + npm, npm packages and the Ubuntu .deb files travel with this folder ----
CFG_OFFLINE_NAME="${OFFLINE_DIR:-$(cfg OFFLINE_DIR)}"; OFFLINE_PATH="$ROOT/${CFG_OFFLINE_NAME:-offline}"
CFG_OFFLINE_NODE="${OFFLINE_USE_BUNDLED_NODE:-$(cfg OFFLINE_USE_BUNDLED_NODE)}"; CFG_OFFLINE_NODE="${CFG_OFFLINE_NODE:-auto}"
CFG_OFFLINE_PKGS="${OFFLINE_INSTALL_PACKAGES:-$(cfg OFFLINE_INSTALL_PACKAGES)}"; CFG_OFFLINE_PKGS="${CFG_OFFLINE_PKGS:-auto}"
# Node.js + npm from the bundle go first on PATH (also for every process start.sh launches), so this PC needs no Node installed.
use_bundled_node() {
  local nb="$OFFLINE_PATH/runtime/node/bin"
  [[ "$CFG_OFFLINE_NODE" == "no" ]] && return 0
  [[ -x "$nb/node" ]] || return 0
  case ":$PATH:" in *":$nb:"*) ;; *) export PATH="$nb:$PATH";; esac
}
use_bundled_node
offline_bundle_present() { [[ "$CFG_OFFLINE_PKGS" != "no" && -f "$OFFLINE_PATH/install-offline.sh" && -s "$OFFLINE_PATH/apt-repo/Packages.gz" ]]; }
pg_server_ok() { compgen -G "/usr/lib/postgresql/*/bin/postgres" >/dev/null; }
postgis_ok()   { compgen -G "/usr/share/postgresql/*/extension/postgis.control" >/dev/null; }
# install the system packages from OFFLINE_DIR/apt-repo (no internet). Needs root: uses sudo (may ask for your password here).
offline_install() {
  offline_bundle_present || return 1
  say "installing system packages from the offline bundle (no internet needed)"
  if [[ $EUID -eq 0 ]]; then bash "$OFFLINE_PATH/install-offline.sh"; else command -v sudo >/dev/null || { warn "sudo not found - run as root:  bash $OFFLINE_PATH/install-offline.sh"; return 1; }; sudo bash "$OFFLINE_PATH/install-offline.sh"; fi
  local rc=$?; hash -r; return $rc
}


# ---- this PC's address, as shown in the messages and shown in the messages ------------------------------------------------
# Order: --ip <address> (saved in data/host-ip) or HOST_IP; else an address starting with PREFERRED_NETWORK_PREFIX (config/control-room.conf); else any address not starting with SKIP_NETWORK_PREFIXES /
# docker / loopback; else the first one. (A PC with several network cards no longer prints the wrong one.)
# The saved address (data/host-ip) belongs to the PC that saved it. When this project folder was COPIED to another PC the file comes along,
# and that PC would announce the first PC's address as its own: so it counts only on the PC that wrote it, or when the address is really one of this PC's.
pc_id() { cat /etc/machine-id 2>/dev/null || hostname; }
save_ip() { echo "$1" > "$ROOT/data/host-ip"; pc_id > "$ROOT/data/host-ip.pc"; }
saved_ip_ok() {
  local f="$ROOT/data/host-ip" ip; [[ -s "$f" ]] || return 1
  [[ -s "$f.pc" && "$(cat "$f.pc")" == "$(pc_id)" ]] && return 0
  for ip in $(hostname -I 2>/dev/null); do [[ "$ip" == "$(head -n1 "$f")" ]] && { pc_id > "$f.pc"; return 0; }; done
  return 1
}
my_ip() {
  local f="$ROOT/data/host-ip" ip ips p skip; ips="$(hostname -I 2>/dev/null)"
  [[ -n "${HOST_IP:-}" ]] && { echo "$HOST_IP"; return; }
  saved_ip_ok && { head -n1 "$f"; return; }
  if [[ -n "$CFG_PREFERRED_PREFIX" ]]; then for ip in $ips; do [[ "$ip" == "$CFG_PREFERRED_PREFIX"* ]] && { echo "$ip"; return; }; done; fi
  for ip in $ips; do
    [[ "$ip" == *:* || "$ip" != *.*.*.* ]] && continue
    skip=0; for p in $CFG_SKIP_PREFIXES; do [[ "$ip" == "$p"* ]] && skip=1; done
    [[ $skip -eq 0 ]] && { echo "$ip"; return; }
  done
  echo "${ips%% *}"
}

# interactive: choose which of this PC's addresses the other PC should use to reach it (kept in data/host-ip)
pick_ip() {
  local f="$ROOT/data/host-ip" list=() ip n choice def
  for ip in $(hostname -I 2>/dev/null); do [[ "$ip" == *.*.*.* && "$ip" != 127.* && "$ip" != 169.254.* ]] && list+=("$ip"); done
  [[ ${#list[@]} -gt 0 ]] || { warn "no network address found on this PC"; return 0; }
  def="$(my_ip)"
  echo "  This PC's network addresses:"
  n=0; for ip in "${list[@]}"; do n=$((n+1)); echo "    $n) $ip$([[ "$ip" == "$def" ]] && echo '    <- current')"; done
  echo "    t) type another address"
  read -r -p "  Which address should the other PC use to reach this one? [Enter = $def] " choice
  case "$choice" in "") ip="$def";; t|T) read -r -p "  address: " ip;; *[!0-9]*) ip="$choice";; *) ip="${list[$((choice-1))]:-$def}";; esac
  [[ -n "$ip" ]] && { save_ip "$ip"; say "using $ip   (change any time:  bash start.sh choose-ip)"; }
  return 0
}

# ---- every CMS + RPF account -> Admin@123 -------------------------------------------------------------------------------------
DEFAULT_PW="Admin@123"
# The "accounts were reset once" marker belongs to THIS database, not to the folder: a folder copied to another PC brings the marker along, and the
# new PC's own (new) database would never get its accounts reset - Admin@123 would not work there.
db_psql() {   # run SQL in this CMS database as its own role
  local u n pw; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  PGPASSWORD="$pw" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -tAc "$1" 2>/dev/null | head -n1
}
cms_uid_raw() { db_psql "select cms_uid from cms_identity"; }
mark_passwords_reset() { mkdir -p "$ROOT/data"; cms_uid_raw > "$ROOT/data/.passwords-reset"; }
passwords_reset_done() {
  local f="$ROOT/data/.passwords-reset" uid mark; [[ -f "$f" ]] || return 1
  uid="$(cms_uid_raw)"; mark="$(head -n1 "$f" 2>/dev/null)"
  [[ -n "$uid" && "$mark" == "$uid" ]] && return 0
  # a marker from an older version is empty: it counts only if this database has really been used (somebody signed in / changed a password)
  [[ -z "$mark" && "$(db_psql "select count(*) from audit_log where action in ('auth.login','auth.password.changed')")" =~ ^[1-9] ]] && return 0
  return 1
}
do_reset_passwords() {
  local ok=1 force="${1:-}"
  # a CMS that has joined a cluster has the cluster's accounts: they are never reset AUTOMATICALLY from here (it would reset them on every CMS).
  # "bash start.sh reset-passwords" is a deliberate request: it is done, and it applies to every CMS of the cluster (the accounts are shared).
  if [[ "$(cluster_member)" == "1" ]]; then
    if [[ -z "$force" ]]; then mark_passwords_reset; say "this CMS is part of a CMS cluster: the accounts come from the cluster (not reset)"; return 0; fi
    warn "this CMS is part of a CMS cluster: the accounts are shared, so every CMS of the cluster gets the new passwords"
  fi
  say "setting every CMS + RPF account to $DEFAULT_PW"
  # CMS + RPF share one users table
  ( cd "$RPFD" && node -e "
      const bcrypt = require('bcryptjs'); const { pool } = require('./src/db');
      (async () => { const h = await bcrypt.hash(process.argv[1], 10);
        const r = await pool.query(\"UPDATE users SET password_hash = \$1 WHERE username <> 'system'\", [h]);
        let n = r.rowCount;
        if (!n) { await pool.query(\"INSERT INTO users (username, password_hash, role) VALUES ('admin', \$1, 'super_admin')\", [h]); n = 1; console.log('  there was no account at all: created the account  admin'); }
        console.log('  CMS + RPF accounts updated: ' + n); await pool.end(); })().catch((e) => { console.error('  CMS/RPF: ' + e.message); process.exit(1); })" "$DEFAULT_PW" ) || ok=0
  if [[ $ok == 1 ]]; then mark_passwords_reset; say "done - every login starts as $DEFAULT_PW and MUST be changed at the first sign-in (portal: the address without /console/ or /rpf/)"; else warn "some accounts could not be updated - run again once the apps are up:  bash start.sh reset-passwords"; fi
  return 0
}

# ---- system tools -------------------------------------------------------------------------------------------------------
SUDO=""; [[ $EUID -ne 0 ]] && command -v sudo >/dev/null && sudo -n true 2>/dev/null && SUDO="sudo"
ensure_system() {
  local missing=() c want_pg=0
  for c in node npm psql curl ffmpeg python3; do command -v "$c" >/dev/null || missing+=("$c"); done
  # with the offline bundle the PostgreSQL SERVER and PostGIS are installed too (not only the psql client)
  if offline_bundle_present && { ! pg_server_ok || ! postgis_ok; }; then want_pg=1; fi
  [[ ${#missing[@]} -eq 0 && $want_pg -eq 0 ]] && return 0
  local pk=(); for c in "${missing[@]}"; do case "$c" in node|npm) pk+=(nodejs npm);; psql) pk+=(postgresql-client);; python3) pk+=(python3 python3-pip python3-venv);; *) pk+=("$c");; esac; done
  if offline_bundle_present; then
    offline_install || warn "the offline installation did not finish - see the messages above"
  elif command -v apt-get >/dev/null && { [[ $EUID -eq 0 ]] || [[ -n "$SUDO" ]]; }; then
    say "installing missing tools: ${missing[*]}"; $SUDO apt-get update -qq >/dev/null 2>&1; $SUDO apt-get install -y -qq "${pk[@]}" >/dev/null 2>&1 || true
  fi
  missing=(); for c in node npm psql curl ffmpeg python3; do command -v "$c" >/dev/null || missing+=("$c"); done
  for c in "${missing[@]}"; do
    if offline_bundle_present; then die "$c is not installed. Run:  sudo bash $OFFLINE_PATH/install-offline.sh   (then run start.sh again)"
    else die "$c is not installed. Run:  sudo apt install -y ${pk[*]}   (then run start.sh again)"; fi
  done
}
ensure_postgres() {
  if command -v pg_isready >/dev/null && pg_isready -q -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" 2>/dev/null; then return 0; fi
  say "starting PostgreSQL"
  { $SUDO systemctl start postgresql || $SUDO service postgresql start; } >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5 6 7 8; do pg_isready -q -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" 2>/dev/null && return 0; sleep 1; done
  warn "PostgreSQL is not answering on $CFG_DB_HOST:$CFG_DB_PORT - install/start it ($(offline_bundle_present && echo "sudo bash $OFFLINE_PATH/install-offline.sh" || echo "sudo apt install postgresql postgis")) and run start.sh again"
}

# ---- npm packages: install whatever is missing (the individual launchers only install when node_modules is absent) -------
ensure_npm() {
  local d="$1"; [[ -f "$d/package.json" ]] || return 0
  if [[ ! -d "$d/node_modules" ]] || ! (cd "$d" && npm ls --depth=0 >/dev/null 2>&1); then
    local na=(--no-audit --no-fund --silent)
    [[ -d "$OFFLINE_PATH/npm-cache" ]] && na+=(--offline --cache "$OFFLINE_PATH/npm-cache")     # offline bundle: packages come from its cache
    say "installing packages: ${d#$ROOT/}"
    (cd "$d" && npm install "${na[@]}") >> "$LOGS/npm-install.log" 2>&1 || { tail -n 15 "$LOGS/npm-install.log" >&2; die "npm install failed in ${d#$ROOT/}"; }
  fi
}


# ---- e-mail + SMS settings (config/notify.conf): read into the environment of CMS. Only the known prefixes are taken, a value already set in
#      the environment wins (e.g.  SMTP_PASSWORD=... bash start.sh), and the file is never executed.
load_notify_conf() {
  local f="$ROOT/config/notify.conf" line k v
  [[ -r "$f" ]] || return 0
  chmod 600 "$f" 2>/dev/null || true       # it holds passwords and API keys
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*([A-Z][A-Z0-9_]*)=(.*)$ ]] || continue
    k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
    case "$k" in EMAIL_*|SMTP_*|SMS_*|FAST2SMS_*|TWILIO_*|NOTIFY_*) ;; *) continue;; esac
    v="${v%$'\r'}"; v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    if [[ "$v" == \"*\" || "$v" == \'*\' ]]; then v="${v:1:${#v}-2}"; fi
    [[ -z "${!k+x}" ]] && export "$k=$v"
  done < "$f"
  [[ -z "${NOTIFY_PRESETS_FILE:-}" && -r "$ROOT/config/notify-presets.json" ]] && export NOTIFY_PRESETS_FILE="$ROOT/config/notify-presets.json"   # provider presets of the console page
  if [[ -z "${NOTIFY_RPF_URL:-}" ]]; then local ip; ip="$(my_ip)"; [[ -n "$ip" ]] && export NOTIFY_RPF_URL="http://$ip:$CFG_RPF_PORT"; fi
  return 0
}

# ---- files left over from older versions of CMS / RPF (they would confuse or break the current ones) ---------------------------
remove_obsolete() {
  local f
  for f in rpf/src/services/security.js rpf/src/routes/admin.js rpf/data/security.json \
           cms/backend/src/services/recovery.js \
           rpf/src/services/emails.js rpf/src/services/mailer.js rpf/src/services/resetTokens.js \
           cms/backend/src/services/emails.js cms/backend/src/services/mailer.js cms/backend/src/services/resetTokens.js \
           rpf/test/helpers/smtp-sink.js mail.env mail.env.example data/emails.json; do
    [[ -e "$ROOT/$f" ]] && rm -f "$ROOT/$f" && say "removed old file $f"
  done
  return 0
}


# ---- database passwords: CMS role = "cms" / password "cms" (kept in the .env files for good), no manual .env editing ---------
CMS_DB_PW="${CMS_DB_PASSWORD:-cms}"
setkv(){ local f="$1" k="$2" v="$3"; [[ -f "$f" ]] || return 0; if grep -qE "^$k=" "$f"; then sed -i "s|^$k=.*|$k=$v|" "$f"; else printf '\n%s=%s\n' "$k" "$v" >> "$f"; fi; }
# run one SQL statement as the PostgreSQL superuser. Runs in the foreground, so sudo can ask for your password here.
pg_su(){
  local sql="$1" sp su
  if [[ $EUID -eq 0 ]]; then ( cd /tmp && runuser -u postgres -- psql -qtAc "$sql" ) 2>/dev/null && return 0
  elif command -v sudo >/dev/null; then ( cd /tmp && sudo -u postgres psql -qtAc "$sql" ) 2>/dev/null && return 0; fi
  sp="$(envget "$RPFD/.env" PG_SUPERUSER_PASSWORD)"; su="$(envget "$RPFD/.env" PG_SUPERUSER)"
  [[ -n "$sp" ]] && PGPASSWORD="$sp" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "${su:-$CFG_DB_ADMIN_USER}" -d postgres -qtAc "$sql" 2>/dev/null
}
fix_cms_role(){   # make .env and the PostgreSQL role agree on the password "cms"
  local u; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-cms}"
  local f; for f in "$RPFD/.env" "$CMSD/backend/.env" "$ROOT/.env"; do setkv "$f" DB_PASSWORD "$CMS_DB_PW"; done
  if [[ "$(pg_su "SELECT 1 FROM pg_roles WHERE rolname='$u'")" == "1" ]]; then
    pg_su "ALTER ROLE $u WITH LOGIN PASSWORD '$CMS_DB_PW'" >/dev/null && say "database role '$u' now uses the password from .env" \
      || warn "could not change the password of role '$u' (no sudo / postgres access) - run: sudo -u postgres psql -c \"ALTER ROLE $u PASSWORD '$CMS_DB_PW'\""
  fi
}
ensure_cms_db_password(){
  local u; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-cms}"
  local f; for f in "$RPFD/.env" "$CMSD/backend/.env" "$ROOT/.env"; do setkv "$f" DB_PASSWORD "$CMS_DB_PW"; done
  PGPASSWORD="$CMS_DB_PW" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d postgres -tAc 'select 1' >/dev/null 2>&1 && return 0
  fix_cms_role
}

# ---- ONE footage folder for CMS + RPF (this is what "footage file is not reachable from the RPF server" was about) ---------
# CMS writes delivered footage into its MEDIA_ROOT and RPF reads it from its own: if the two (or two start-ups) differ, the
# database says "delivered" while the file is somewhere else. Both are pinned to one absolute folder here, on every start,
# and anything already in the old per-app folders is copied over (nothing is overwritten or deleted).
MEDIA_DIR="${IPVSS_MEDIA_DIR:-$ROOT/media}"
setup_media() {
  mkdir -p "$MEDIA_DIR" || die "cannot create the footage folder $MEDIA_DIR"
  local old f
  for old in "$RPFD/media" "$CMSD/media" "$CMSD/backend/media"; do
    [[ -d "$old" && "$(cd "$old" && pwd)" != "$MEDIA_DIR" ]] && cp -an "$old"/. "$MEDIA_DIR"/ 2>/dev/null
  done
  for f in "$RPFD/.env" "$CMSD/backend/.env" "$ROOT/.env"; do setkv "$f" MEDIA_ROOT "$MEDIA_DIR"; done
  export MEDIA_ROOT="$MEDIA_DIR"      # an exported value wins over .env for every process started below, also on a first run
  fix_media_permissions
}

unwritable_in() { find "$1" \( -type d ! -writable -o -type f \( -name '*.part' -o -name '*.mp4' -o -name '*.json' \) ! -writable \) -print -quit 2>/dev/null; }
fix_dir_permissions() {   # $1 = folder, $2 = what it holds (for the messages)
  local dir="$1" what="$2" bad me; me="$(id -un)"; [[ -d "$dir" ]] || return 0
  bad="$(unwritable_in "$dir")"; [[ -z "$bad" ]] && return 0
  warn "the $what folder has items '$me' cannot write to (for example ${bad#$dir/}) - made by another user or an earlier sudo run; repairing"
  chmod -R u+rwX "$dir" 2>/dev/null; bad="$(unwritable_in "$dir")"
  if [[ -n "$bad" ]]; then
    if [[ $EUID -ne 0 ]] && command -v sudo >/dev/null; then sudo chown -R "$(id -u):$(id -g)" "$dir" && sudo chmod -R u+rwX "$dir"; fi
    bad="$(unwritable_in "$dir")"
  fi
  if [[ -z "$bad" ]]; then say "$what folder permissions repaired ($dir)"; else
    warn "still not writable: ${bad#$dir/} - $what will fail. Run once:  sudo chown -R $me $dir"; fi
}
# The CMS must be able to create files in every footage folder, and the RPF in its local-evidence folder. Folders made by an earlier run with sudo /
# another user, or copied in from an old install, are readable but not writable: train uploads / "keep a local copy" then fail with EACCES.
fix_media_permissions() {
  fix_dir_permissions "$MEDIA_DIR" "footage (train uploads)"
  local le="${LOCAL_EVIDENCE_DIR:-$ROOT/rpf/local-evidence}"; [[ "$le" = /* ]] || le="$ROOT/rpf/$le"
  fix_dir_permissions "$le" "local evidence (RPF copies kept at the post)"
}

# Old copies of CMS / RPF / bridge / M-NVR API left running from ANOTHER folder (an earlier install) keep their own footage
# folder and their own background workers on the same database: they deliver a request and store the file in THEIR folder, so
# the new copy finds a "delivered" record without a file. They are stopped here (their footage is copied over first).
retire_foreign_services() {
  local pid cwd media
  for pid in $(pgrep -f "node src/(server|index)\.js" 2>/dev/null); do
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)"; [[ -n "$cwd" ]] || continue
    case "$cwd" in "$ROOT"/*) continue;; esac
    case "$cwd" in */cms/backend|*/rpf|*/RPF_CMS/CMS/backend|*/RPF_CMS/rpf) ;; *) continue;; esac
    media="$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^MEDIA_ROOT=//p' | head -n1)"
    case "$cwd" in */cms/backend) media="${media:-$cwd/../../media}";; */rpf) media="${media:-$cwd/media}";; esac
    if [[ -n "$media" && -d "$media" && "$(cd "$media" && pwd)" != "$MEDIA_DIR" ]]; then
      warn "an old copy is running from $cwd (pid $pid) - copying its footage into $MEDIA_DIR and stopping it"
      cp -a "$media"/. "$MEDIA_DIR"/ 2>/dev/null
    else
      warn "an old copy is running from $cwd (pid $pid) - stopping it"
    fi
    kill "$pid" 2>/dev/null; sleep 0.5; kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
  done
  return 0
}
# after start-up: does the CMS that is really running store footage where RPF and this script expect it?
verify_media() {
  local cms rpf
  cms="$(curl -fs -m 3 "http://$CFG_LOOPBACK_HOST:$CMS_PORT/health" 2>/dev/null | sed -n 's/.*"media_root":"\([^"]*\)".*/\1/p')"
  rpf="$(curl -fs -m 3 "http://$CFG_LOOPBACK_HOST:$CFG_RPF_PORT/health" 2>/dev/null | sed -n 's/.*"media_root":"\([^"]*\)".*/\1/p')"
  [[ -n "$cms" && "$cms" == "$MEDIA_DIR" && "$rpf" == "$MEDIA_DIR" ]] && { say "footage folder OK: CMS and RPF both use $MEDIA_DIR"; return 0; }
  warn "footage folders differ - CMS: ${cms:-?}   RPF: ${rpf:-?}   expected: $MEDIA_DIR   (RPF follows the CMS automatically; details: bash start.sh diagnose-footage)"
}

# bash start.sh check-footage : every delivered file the database knows must be in the footage folder. A missing one is
# searched for in the project, /storage and your home folder (older folders, other start-ups) and copied into place.
do_check_footage() {
  local quiet="${1:-}" u p n bad=0 fixed=0 total=0 id path hit
  u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-cms}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-cms}"; p="$(envget "$RPFD/.env" DB_PASSWORD)"; p="${p:-$CMS_DB_PW}"
  [[ -z "$quiet" ]] && say "footage folder: $MEDIA_DIR"
  while IFS='|' read -r id path; do
    [[ -z "$id" || -z "$path" ]] && continue; total=$((total+1))
    [[ -f "$MEDIA_DIR/$path" ]] && continue
    hit="$(find "$ROOT" /storage "$HOME" -xdev -maxdepth 12 \( -name node_modules -o -name .git -o -name .venv -o -name .cache \) -prune -o -type f -path "*/$path" -not -path "$MEDIA_DIR/*" -print 2>/dev/null | head -n1)"
    if [[ -n "$hit" ]] && mkdir -p "$(dirname "$MEDIA_DIR/$path")" && cp "$hit" "$MEDIA_DIR/$path"; then fixed=$((fixed+1)); echo "  recovered #$id  $path   (found in $hit)"
    else bad=$((bad+1)); [[ -z "$quiet" ]] && echo "  missing:  #$id  $path"; fi
  done < <(PGPASSWORD="$p" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -tA -F'|' -c "SELECT id, storage_path FROM delivered_footage ORDER BY id" 2>/dev/null)
  [[ -n "$quiet" && $bad -eq 0 && $fixed -eq 0 ]] && return 0
  [[ -n "$quiet" ]] && { echo "  footage check: $fixed file(s) recovered, $bad delivered file(s) not on this machine (list them: bash start.sh check-footage)"; return 0; }
  echo "  $total delivered file(s) in the database: $fixed recovered, $bad still missing."
  [[ $bad -gt 0 ]] && echo "  A still-missing file was never stored on this machine - run:  bash start.sh diagnose-footage   and send me the output."
  return 0
}
# bash start.sh diagnose-footage : shows where footage is written/looked up and what the upload chain logged
do_diagnose_footage() {
  local pid cwd f
  say "footage folder (shared by CMS + RPF): $MEDIA_DIR"
  for f in "$RPFD/.env" "$CMSD/backend/.env"; do echo "  ${f#$ROOT/}: MEDIA_ROOT=$(envget "$f" MEDIA_ROOT)"; done
  for pid in $(pgrep -f "node src/server.js" 2>/dev/null); do
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)"
    echo "  running ${cwd#$ROOT/} (pid $pid): MEDIA_ROOT=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^MEDIA_ROOT=//p')"
  done
  local cp; cp="$CFG_CMS_PORT"
  for f in "$cp" "$CFG_RPF_PORT"; do [[ -n "$f" ]] && echo "  /health on :$f -> $(curl -fs -m 3 "http://$CFG_LOOPBACK_HOST:$f/health" 2>/dev/null | cut -c1-300)"; done
  echo "  files in the footage folder:"; find "$MEDIA_DIR" -type f 2>/dev/null | head -n 20 | sed 's/^/    /'
  echo "  any req-*.mp4 elsewhere:"; find "$ROOT" /storage -xdev -maxdepth 8 \( -name node_modules -o -name .git \) -prune -o -type f -name 'req-*.mp4' -print 2>/dev/null | head -n 10 | sed 's/^/    /'
  local u p n; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-cms}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-cms}"; p="$(envget "$RPFD/.env" DB_PASSWORD)"; p="${p:-$CMS_DB_PW}"
  echo "  latest delivered_footage rows:"; PGPASSWORD="$p" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -x -c "SELECT * FROM delivered_footage ORDER BY id DESC LIMIT 2" 2>&1 | head -n 40 | sed 's/^/    /'
  echo "  log lines about uploads / footage / media (last 25):"
  grep -hiE "upload|footage|media|req-[0-9]+|stitch|no such file" "$LOGS"/*.log "$RPFD"/logs/*.log "$CMSD"/logs/*.log "$CMSD"/backend/logs/*.log 2>/dev/null | tail -n 25 | cut -c1-220 | sed 's/^/    /'
  return 0
}

# ---- trains are allowed IN by themselves ------------------------------------------------------------------------------------------
# The bridge of every train PC writes its registration rows (nvr_unit, camera) straight into the CMS database and sends footage/alerts over
# HTTP to the CMS port. On start this script therefore opens, for the train network(s), exactly: the CMS database (pg_hba.conf, only the CMS role
# and database; PostgreSQL listens on the network) and - when ufw is active - the database port and the CMS port. Nothing to run by hand.
#   ALLOW_TRAIN_NETWORKS in config/control-room.conf:   auto = the network of THIS PC's address (found here, from its own IP)
#                                                         10.1.2.0/24 10.1.3.0/24 = exactly these networks      none = open nothing
#   MANAGE_FIREWALL: auto = add ufw rules when ufw is active, yes/no = always/never
# "bash start.sh allow-train [<ip|network/bits>]" stays for adding one more PC or network by hand.
own_network() { # the network (address/bits) of this PC's chosen address
  local mine own=""; mine="$(my_ip)"
  own="$(ip -o -4 addr show 2>/dev/null | awk '{print $4}' | grep "^$mine/" | head -n1)"
  if [[ -n "$own" ]] && command -v python3 >/dev/null; then own="$(python3 -c 'import ipaddress,sys;print(ipaddress.ip_interface(sys.argv[1]).network)' "$own" 2>/dev/null)"; else own=""; fi
  [[ -n "$own" ]] || { [[ "$mine" == *.*.*.* ]] && own="${mine%.*}.0/24"; }
  echo "$own"
}

# The other CMS PCs are often in a neighbouring network (another /24 behind the same router): "auto" therefore opens the database and firewall for
# the wider block around each of this PC's networks, CMS_PEER_PREFIX bits (control-room.conf; 24 = only this PC's own networks).
widen() {
  local bits="${CMS_PEER_PREFIX:-$(cfg CMS_PEER_PREFIX)}"
  python3 -c 'import ipaddress,sys
b=int(sys.argv[1])
out=set()
for n in sys.argv[2:]:
    n=ipaddress.ip_network(n,strict=False)
    out.add(str(n.supernet(new_prefix=b) if n.prefixlen>b else n))
print(" ".join(sorted(out)))' "${bits:-16}" "$@"
}

# every LAN this PC is in (not loopback / docker / virtual bridges): the other CMS may be on any of them, not only on the chosen address's network
lan_networks() {
  local nets
  nets="$(ip -o -4 addr show scope global 2>/dev/null | awk '$2 !~ /^(docker|br-|veth|virbr|lxc|lxd|cni|tun|tap)/ {print $4}' \
    | python3 -c 'import ipaddress,sys;print(" ".join(sorted({str(ipaddress.ip_interface(l.strip()).network) for l in sys.stdin if l.strip()})))' 2>/dev/null)"
  [[ -n "$nets" ]] && echo "$nets" || own_network
}

# allow_network <ip|address/bits> - idempotent; says nothing when everything is already in place
allow_network() {
  local ip="$1"
  [[ "$ip" =~ ^[0-9a-fA-F:.]+(/[0-9]+)?$ ]] || die "not an address or network: $ip   (usage: bash start.sh allow-train [<ip> | <network/bits>])"
  [[ "$ip" == */* ]] || { [[ "$ip" == *:* ]] && ip="$ip/128" || ip="$ip/32"; }
  local u n; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"
  local PS=""; [[ $EUID -ne 0 ]] && PS="sudo"     # (may ask for your password here, in the foreground)
  local hba la; hba="$(pg_su "SHOW hba_file")"; la="$(pg_su "SHOW listen_addresses")"
  [[ -n "$hba" ]] || die "cannot reach PostgreSQL as its superuser (run with sudo access). Manual steps: README.md, 'Database access for the train'"
  local line="host    $n    $u    $ip    md5"       # md5 = scram-sha-256 or md5, whichever the role's password is stored as
  local changed=0 restart=0
  # 1. pg_hba.conf: one line per allowed network
  if ! $PS grep -qE "^host[[:space:]]+$n[[:space:]]+$u[[:space:]]+${ip//\//\\/}[[:space:]]" "$hba" 2>/dev/null; then
    printf '\n# IPVSS train bridge (added by start.sh)\n%s\n' "$line" | $PS tee -a "$hba" >/dev/null || die "cannot write $hba - add this line yourself:  $line"
    say "trains allowed: $ip  (added to $hba)"; changed=1
  fi
  # 2. listen on the network (needs one PostgreSQL restart, only done when really needed)
  if [[ -z "$la" ]] || { for h in $CFG_LOCAL_HOSTS; do [[ "$la" == "$h" ]] && la=""; done; [[ -z "$la" ]]; }; then
    pg_su "ALTER SYSTEM SET listen_addresses = '*'" >/dev/null || die "cannot set listen_addresses - set  listen_addresses = '*'  in postgresql.conf and restart PostgreSQL"
    restart=1
  fi
  if [[ $restart == 1 ]]; then
    say "PostgreSQL restarts once to listen on the network (CMS/RPF reconnect by themselves; if not:  bash start.sh restart)"
    { $PS systemctl restart postgresql || $PS service postgresql restart; } >/dev/null 2>&1 || warn "could not restart PostgreSQL - restart it yourself"
    for _ in 1 2 3 4 5 6 7 8 9 10; do pg_isready -q -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" 2>/dev/null && break; sleep 1; done
  elif [[ $changed == 1 ]]; then
    pg_su "SELECT pg_reload_conf()" >/dev/null && say "PostgreSQL reloaded"
  fi
  # 3. the firewall (ufw), when there is one in use
  local fw="${MANAGE_FIREWALL:-$(cfg MANAGE_FIREWALL)}"; fw="${fw:-auto}"; local src="$ip"
  if [[ "$fw" != "no" ]] && command -v ufw >/dev/null 2>&1 && { [[ "$fw" == "yes" ]] || $PS ufw status 2>/dev/null | grep -q "^Status: active"; }; then
    local p; for p in "$CFG_DB_PORT" "$CFG_CMS_PORT"; do $PS ufw allow from "$src" to any port "$p" proto tcp >/dev/null 2>&1 || warn "could not add the ufw rule for $src port $p"; done
    [[ -n "${CFG_DISCOVERY_PORT:-}" ]] && $PS ufw allow from "$src" to any port "$CFG_DISCOVERY_PORT" proto udp >/dev/null 2>&1 || true   # other CMS announcing themselves
  elif [[ "$fw" != "no" ]]; then
    :   # no ufw in use: nothing to open here (another firewall, if any, must allow $CFG_DB_PORT and $CFG_CMS_PORT from the train network)
  fi
  return 0
}

# on every start: allow the configured train networks (default: this PC's own network)
auto_allow_trains() {
  local want="${ALLOW_TRAIN_NETWORKS:-$(cfg ALLOW_TRAIN_NETWORKS)}"; want="${want:-auto}"
  [[ "$want" == "none" ]] && { say "no train network is opened automatically (ALLOW_TRAIN_NETWORKS=none in $CFG)"; return 0; }
  local nets="$want" net
  if [[ "$want" == "auto" ]]; then
    nets="$(own_network)"
    [[ -n "$nets" ]] || { warn "could not work out this PC's network - trains are not opened automatically; set ALLOW_TRAIN_NETWORKS in $CFG (or run: bash start.sh allow-train <network/bits>)"; return 0; }
  fi
  for net in $nets; do ( allow_network "$net" ) || warn "could not open $net for trains"; done
  TRAIN_NETS="$nets"
}

# manual: one more PC or network
do_allow_train() {
  local ip="${1:-}"
  if [[ -z "$ip" || "$ip" == "lan" || "$ip" == "all" ]]; then
    local own; own="$(own_network)"
    if [[ -t 0 ]]; then
      echo "  Which PC(s) may connect as a train?"
      echo "    1) one train PC          (you type its IP address)"
      [[ -n "$own" ]] && echo "    2) the whole network      $own    (this PC's own network)"
      echo "    3) another network       (you type it as address/bits)"
      local c; read -r -p "  choose [1-3]: " c
      case "$c" in
        1) read -r -p "  train PC's IP address: " ip;;
        2) ip="$own";;
        3) read -r -p "  network (address/bits): " ip;;
        *) die "nothing chosen";;
      esac
    else
      ip="$own"; [[ -n "$ip" ]] || die "give the train PC's IP (or a network) explicitly:  bash start.sh allow-train <ip|network/bits>"
    fi
  fi
  allow_network "$ip"
  echo "  allowed: $ip"
  echo "  then on the train PC:   bash start.sh --cms $(my_ip)"
}

# trains that have registered at this CMS, and when each last reported (empty = no train has connected yet)
do_trains() {
  local pw; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  PGPASSWORD="$pw" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$(envget "$RPFD/.env" DB_USER || echo "$CFG_DB_USER")" -d "$(envget "$RPFD/.env" DB_NAME || echo "$CFG_DB_NAME")" -c \
    "select id, name, status, last_seen, now()-last_seen as ago from nvr_unit order by id" 2>&1 | head -n 20
}

mkdir -p "$ROOT/data"
_args=(); while [[ $# -gt 0 ]]; do if [[ "$1" == "--ip" ]]; then shift; [[ -n "${1:-}" ]] && save_ip "$1"; else _args+=("$1"); fi; shift; done
set -- ${_args[@]+"${_args[@]}"}

CMD="start"; DEMO=0; ARG=""
for a in "$@"; do case "$a" in start|stop|status|logs|restart|reset-passwords|check-footage|diagnose-footage|allow-train|trains|choose-ip|check-peers|recover-posts|resync) CMD="$a";; --demo-data) DEMO=1;; *) ARG="$a";; esac; done

do_stop() {
  say "stopping CMS + RPF"; (cd "$RPFD" && bash scripts/start.sh stop >/dev/null 2>&1) || true
  stop_leftover
}
# A CMS that survived the stop (started with sudo, or from another copy of this folder) would keep running the OLD program behind the new web page.
stop_leftover() {
  local port="$CFG_CMS_PORT" PS="" pid i
  busy() { (exec 3<>"/dev/tcp/$CFG_LOOPBACK_HOST/$port") 2>/dev/null; }
  busy || return 0
  [[ $EUID -ne 0 ]] && PS="sudo"
  for i in TERM KILL; do
    for pid in $($PS ss -ltnpH "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do
      tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'src/hub.js' || continue
      warn "an earlier CMS is still running (pid $pid) - stopping it"; $PS kill "-$i" "$pid" 2>/dev/null || true
    done
    sleep 3; busy || return 0
  done
  die "port $port is still in use, so the new CMS cannot start. See which program it is:  sudo ss -ltnp 'sport = :$port'  - stop it, then start again"
}

cms_uid_line() {
  local u p n pw; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  PGPASSWORD="$pw" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -tAc "select cms_uid || '  (' || coalesce(name,'') || ')' from cms_identity" 2>/dev/null | head -n1
}


# ---- CMS cluster: everything PostgreSQL needs so that CMS share their data by themselves (services/autopilot.js does the rest) ----------
cluster_on() { local v="${CMS_CLUSTER:-on}"; v="${v,,}"; [[ "$v" != "off" && "$v" != "no" && "$v" != "0" && "$v" != "false" ]]; }
cluster_local_db() { local h; for h in $CFG_LOCAL_HOSTS $(hostname -I 2>/dev/null) "$(hostname)"; do [[ "$CFG_DB_HOST" == "$h" ]] && return 0; done; return 1; }
# Every CMS has its OWN database on its OWN PC (they share data by replicating, not by sharing one database). A DB_HOST that is another PC - typically
# a config/control-room.conf copied from the first PC - would run the first PC's CMS a second time here: same id, same data, shown as ONE CMS.
# So with CMS_CLUSTER on, a database that is not on this PC is replaced by this PC's own (CMS_OWN_DATABASE=no in the conf keeps a remote database).
own_database_guard() {
  cluster_on || return 0
  [[ "${CMS_OWN_DATABASE:-$(cfg CMS_OWN_DATABASE)}" == "no" ]] && return 0
  cluster_local_db && return 0
  warn "DB_HOST=$CFG_DB_HOST is not this PC. Every CMS needs its own database: using this PC's own ($CFG_LOOPBACK_HOST). (Set CMS_OWN_DATABASE=no in $CFG to use a database on another PC.)"
  CFG_DB_HOST="$CFG_LOOPBACK_HOST"; export DB_HOST="$CFG_LOOPBACK_HOST"
}
cluster_member() {   # prints 1 when this database is part of a cluster
  local u n pw; u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  [[ -n "$pw" ]] || { echo 0; return; }
  [[ "$(PGPASSWORD="$pw" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -tAc "select count(*) from cms_cluster_config" 2>/dev/null | head -n1)" =~ ^[1-9] ]] && echo 1 || echo 0
}
pg_su_db() {   # pg_su in a given database
  local db="$1" sql="$2" sp su
  if [[ $EUID -eq 0 ]]; then ( cd /tmp && runuser -u postgres -- psql -d "$db" -qtAc "$sql" ) 2>/dev/null && return 0
  elif command -v sudo >/dev/null; then ( cd /tmp && sudo -u postgres psql -d "$db" -qtAc "$sql" ) 2>/dev/null && return 0; fi
  sp="$(envget "$RPFD/.env" PG_SUPERUSER_PASSWORD)"; su="$(envget "$RPFD/.env" PG_SUPERUSER)"
  [[ -n "$sp" ]] && PGPASSWORD="$sp" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "${su:-$CFG_DB_ADMIN_USER}" -d "$db" -qtAc "$sql" 2>/dev/null
}
# 1. server settings (need ONE restart of PostgreSQL, only when something has to change). Room for CMS_PG_PEER_CAPACITY other CMS (default 256).
cluster_pg_settings() {
  cluster_on || return 0
  cluster_local_db || { say "the database is not on this PC: PostgreSQL must be prepared for the CMS cluster on its own PC (wal_level=logical, replication slots)"; return 0; }
  local cap="${CMS_PG_PEER_CAPACITY:-256}"; [[ "$cap" =~ ^[0-9]+$ ]] || cap=256
  local want=("wal_level=logical" "max_replication_slots=$((cap*2+8))" "max_wal_senders=$((cap*2+8))" "max_logical_replication_workers=$((cap*2+8))" "max_worker_processes=$((cap*2+32))")
  local wal="${CMS_PG_MAX_SLOT_WAL_MB:-}"; [[ "$wal" =~ ^[0-9]+$ ]] && want+=("max_slot_wal_keep_size=${wal}MB")
  local kv k v cur sql="" restart=0 la; la="$(pg_su "SHOW listen_addresses")"
  for kv in "${want[@]}"; do
    k="${kv%%=*}"; v="${kv#*=}"; cur="$(pg_su "SHOW $k")"
    [[ -n "$cur" ]] || { warn "cannot read PostgreSQL settings as its superuser - the CMS cluster needs: ${want[*]}"; return 0; }
    if [[ "${cur,,}" != "${v,,}" ]]; then
      if [[ "$k" == "max_slot_wal_keep_size" ]]; then pg_su "ALTER SYSTEM SET $k = '$v'" >/dev/null; pg_su "SELECT pg_reload_conf()" >/dev/null; continue; fi
      # never lower a setting somebody raised
      if [[ "$v" =~ ^[0-9]+$ && "$cur" =~ ^[0-9]+$ && "$cur" -gt "$v" ]]; then continue; fi
      pg_su "ALTER SYSTEM SET $k = '$v'" >/dev/null || { warn "cannot set $k"; return 0; }; restart=1
    fi
  done
  case "$la" in "*"|"0.0.0.0") ;; *) pg_su "ALTER SYSTEM SET listen_addresses = '*'" >/dev/null && restart=1;; esac
  if [[ $restart == 1 ]]; then
    local PS=""; [[ $EUID -ne 0 ]] && PS="sudo"
    say "PostgreSQL restarts once to be ready for the CMS cluster (wal_level=logical, room for $cap other CMS)"
    { $PS systemctl restart postgresql || $PS service postgresql restart; } >/dev/null 2>&1 || warn "could not restart PostgreSQL - restart it yourself"
    for _ in $(seq 1 30); do pg_isready -q -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" 2>/dev/null && break; sleep 1; done
  fi
}
# 2. the read-only replication account, the right to subscribe, and the network (after the database and its tables exist)
cluster_pg_roles() {
  cluster_on || return 0
  local key="${CMS_CLUSTER_KEY:-}" ru="${CMS_REPL_USER:-cms_repl}" u n pw
  [[ -n "$key" ]] || { warn "CMS_CLUSTER_KEY is empty in $CFG - CMS cannot share data without it"; return 0; }
  [[ "$key" == "ipvss-change-this-cluster-key" ]] && warn "CMS_CLUSTER_KEY in $CFG is still the example value. It now also protects the data sharing between the CMS: CHANGE it (the same on every CMS)."
  cluster_local_db || return 0
  u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"
  pw="$(printf 'ipvss-repl|%s' "$key" | sha256sum | cut -c1-32)"
  [[ "$ru" =~ ^[a-z_][a-z0-9_]*$ ]] || { warn "CMS_REPL_USER is not a valid role name"; return 0; }
  pg_su "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$ru') THEN CREATE ROLE $ru LOGIN REPLICATION PASSWORD '$pw'; END IF; END \$\$" >/dev/null
  pg_su "ALTER ROLE $ru LOGIN REPLICATION PASSWORD '$pw'" >/dev/null || { warn "cannot create the replication account $ru - the CMS cluster stays off"; return 0; }
  pg_su "GRANT pg_create_subscription TO \"$u\"" >/dev/null || warn "cannot grant pg_create_subscription to $u (PostgreSQL 16 or newer is needed for the CMS cluster)"
  pg_su_db "$n" "GRANT SELECT ON ALL TABLES IN SCHEMA public TO $ru; ALTER DEFAULT PRIVILEGES FOR ROLE \"$u\" IN SCHEMA public GRANT SELECT ON TABLES TO $ru" >/dev/null
  # the network the other CMS PCs are in
  local want="${CMS_PEER_NETWORKS:-auto}" nets net
  local peer
  for peer in ${PEER_HOSTS[@]+"${PEER_HOSTS[@]}"}; do
    [[ " $(hostname -I 2>/dev/null) " == *" $peer "* ]] || ( allow_peer_network "$peer" "$ru" "$n" ) || warn "could not open $peer for data sharing"
  done
  [[ "$want" == "none" ]] && return 0
  nets="$want"; if [[ "$want" == "auto" ]]; then nets="$(widen $(lan_networks))"; [[ -n "$nets" ]] || { warn "could not work out this PC's network: set CMS_PEER_NETWORKS in $CFG"; return 0; }; fi
  for net in $nets; do ( allow_peer_network "$net" "$ru" "$n" ) || warn "could not open $net for the other CMS"; done
}
allow_peer_network() {
  local net="$1" ru="$2" n="$3" PS=""; [[ $EUID -ne 0 ]] && PS="sudo"
  [[ "$net" =~ ^[0-9a-fA-F:.]+(/[0-9]+)?$ ]] || { warn "not a network: $net"; return 1; }
  [[ "$net" == */* ]] || { [[ "$net" == *:* ]] && net="$net/128" || net="$net/32"; }
  local hba; hba="$(pg_su "SHOW hba_file")"; [[ -n "$hba" ]] || return 1
  # The FIRST matching line of pg_hba.conf wins: ours must come before every other rule. An earlier, more open rule would let the other CMS in
  # without a password, and PostgreSQL then refuses the data link ("password is required").
  local rule="host    $n    $ru    $net    scram-sha-256"
  if ! $PS awk -v d="$n" -v u="$ru" -v a="$net" '/^[[:space:]]*(#|$)/{next} $3!=u{exit} $2==d && $4==a && $5=="scram-sha-256"{f=1} END{exit !f}' "$hba" 2>/dev/null; then
    $PS sed -i "1i $rule" "$hba" || return 1
    pg_su "SELECT pg_reload_conf()" >/dev/null; say "CMS cluster: $net may read this database for data sharing (account $ru)"
  fi
  local fw="${MANAGE_FIREWALL:-$(cfg MANAGE_FIREWALL)}"; fw="${fw:-auto}"
  if [[ "$fw" != "no" ]] && command -v ufw >/dev/null 2>&1 && { [[ "$fw" == "yes" ]] || $PS ufw status 2>/dev/null | grep -q "^Status: active"; }; then
    local p; for p in "$CFG_DB_PORT" "$CFG_CMS_PORT"; do $PS ufw allow from "$net" to any port "$p" proto tcp >/dev/null 2>&1 || true; done
    [[ -n "${CFG_DISCOVERY_PORT:-}" ]] && $PS ufw allow from "$net" to any port "$CFG_DISCOVERY_PORT" proto udp >/dev/null 2>&1 || true
  fi
  return 0
}

# bash start.sh resync : for a standby whose database will not take the main CMS's data. It is backed up, rebuilt from scratch with this version's
# tables, and filled again from the main CMS (first line of config/cms-peers.conf). The CMS keeps its identity, posts and accounts.
do_resync() {
  own_database_guard
  cluster_on || die "CMS_CLUSTER is off in $CFG"
  cluster_local_db || die "the database is not on this PC"
  local u n pw main rp ts dump ident s
  main="${PEER_HOSTS[0]:-}"
  [[ -n "$main" ]] || die "put the address of the MAIN CMS on the first line of config/cms-peers.conf"
  [[ " $(hostname -I 2>/dev/null) " == *" $main "* ]] && die "this PC is the main CMS (first line of cms-peers.conf). Run resync on the OTHER PC"
  u="$(envget "$RPFD/.env" DB_USER)"; u="${u:-$CFG_DB_USER}"; n="$(envget "$RPFD/.env" DB_NAME)"; n="${n:-$CFG_DB_NAME}"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  rp="$(printf 'ipvss-repl|%s' "$CMS_CLUSTER_KEY" | sha256sum | cut -c1-32)"
  PGPASSWORD="$rp" psql -h "$main" -p "$CFG_DB_PORT" -U "${CMS_REPL_USER:-cms_repl}" -d "$n" -tAc 'SELECT 1' >/dev/null \
    || die "cannot read the database of the main CMS $main - is it running, with the same CMS_CLUSTER_KEY? Nothing changed"
  do_stop
  ensure_postgres
  ts="$(date +%Y%m%d-%H%M%S)"; mkdir -p "$ROOT/data"; dump="$ROOT/data/backup-before-resync-$ts.dump"; ident="$ROOT/data/identity-$ts.sql"
  PGPASSWORD="$pw" pg_dump -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -Fc -f "$dump" "$n" || die "the backup failed - nothing changed"
  PGPASSWORD="$pw" pg_dump -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" --data-only -t cms_identity -f "$ident" "$n" || die "could not save this CMS's identity - nothing changed"
  chmod 600 "$dump" "$ident"; say "backup written: $dump"
  ( cd "$CMSD/backend" && DB_HOST="$CFG_DB_HOST" DB_PORT="$CFG_DB_PORT" DB_NAME="$n" DB_USER="$u" DB_PASSWORD="$pw" \
      node -e "require('./src/services/autopilot').saveSetup().then(()=>require('./src/db').pool.end()).catch((e)=>{console.error(e.message);process.exit(1)})" ) || die "could not save the posts and accounts - nothing changed"
  for s in $(pg_su_db "$n" "SELECT subname FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())"); do
    pg_su_db "$n" "DROP SUBSCRIPTION $s" >/dev/null 2>&1 && continue
    pg_su_db "$n" "ALTER SUBSCRIPTION $s DISABLE" >/dev/null; pg_su_db "$n" "ALTER SUBSCRIPTION $s SET (slot_name = NONE)" >/dev/null; pg_su_db "$n" "DROP SUBSCRIPTION $s" >/dev/null
  done
  pg_su "ALTER DATABASE \"$n\" ALLOW_CONNECTIONS false" >/dev/null
  pg_su "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$n' AND pid <> pg_backend_pid()" >/dev/null
  sleep 2
  pg_su "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = '$n' AND NOT active" >/dev/null
  pg_su "DROP DATABASE \"$n\" WITH (FORCE)" >/dev/null || { pg_su "ALTER DATABASE \"$n\" ALLOW_CONNECTIONS true" >/dev/null; die "could not remove the old database (backup: $dump)"; }
  # the check value of the custody chain kept outside the database belongs to the old database
  find "$ROOT" -type f -path '*/.evidence/custody-anchor.log' -exec mv {} {}."$ts".old \; 2>/dev/null || true
  say "building a clean database"
  ( export CMS_CLUSTER=off CMS_DISCOVERY=off; do_start >/dev/null ) || die "the clean database could not be built - backup: $dump ; see: bash start.sh logs"
  do_stop
  PGPASSWORD="$pw" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$u" -d "$n" -q -v ON_ERROR_STOP=1 -c 'DELETE FROM cms_identity' -f "$ident" >/dev/null || die "could not restore this CMS's identity from $ident"
  say "starting - it now copies everything from $main"
  do_start >/dev/null || die "the CMS did not start - see: bash start.sh logs"
  ( cd "$CMSD/backend" && MAIN_HOST="$main" DB_HOST="$CFG_DB_HOST" DB_PORT="$CFG_DB_PORT" DB_NAME="$n" DB_USER="$u" DB_PASSWORD="$pw" node scripts/verify_sync.js )
}

# bash start.sh recover-posts [name] : find RPF posts in the safety copies of earlier joins and put them back
do_recover_posts() {
  local u n pw
  u="$(envget "$RPFD/.env" DB_USER)"; n="$(envget "$RPFD/.env" DB_NAME)"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  ( cd "$CMSD/backend" && ROOT_DIR="$ROOT" POST_NAME="$1" DB_HOST="$CFG_DB_HOST" DB_PORT="$CFG_DB_PORT" DB_NAME="${n:-$CFG_DB_NAME}" DB_USER="${u:-$CFG_DB_USER}" DB_PASSWORD="$pw" node scripts/recover_posts.js )
}

# bash start.sh check-peers : which listed CMS are connected, and what to do for those that are not
do_check_peers() {
  local u n pw
  u="$(envget "$RPFD/.env" DB_USER)"; n="$(envget "$RPFD/.env" DB_NAME)"; pw="$(envget "$RPFD/.env" DB_PASSWORD)"
  ( cd "$CMSD/backend" && DB_HOST="$CFG_DB_HOST" DB_PORT="$CFG_DB_PORT" DB_NAME="${n:-$CFG_DB_NAME}" DB_USER="${u:-$CFG_DB_USER}" DB_PASSWORD="$pw" node scripts/check_peers.js )
}

do_start() {
  own_database_guard
  [[ -t 0 ]] && ! saved_ip_ok && pick_ip   # first start: you choose this PC's address
  ensure_system
  ensure_postgres
  cluster_pg_settings
  remove_obsolete
  for d in "$RPFD" "$CMSD/backend"; do ensure_npm "$d"; done


  load_notify_conf
  # 1. control room: database, CMS, RPF
  # a CMS left running from an earlier start may use a different footage folder than RPF: always start both fresh,
  # so they share one MEDIA_ROOT (rpf/media)
  (cd "$RPFD" && bash scripts/start.sh stop) >/dev/null 2>&1 || true
  ensure_cms_db_password
  setup_media
  retire_foreign_services
  [[ -z "${CMS_PUBLIC_URL:-}" ]] && { local _ip; _ip="$(my_ip)"; [[ -n "$_ip" ]] && export CMS_PUBLIC_URL="http://$_ip:$CFG_CMS_PORT"; }   # how the other CMS reach this one
  say "starting CMS + RPF (database, schema, migrations on first run)"
  if ! (cd "$RPFD" && bash scripts/start.sh start) > "$LOGS/cms-rpf-start.log" 2>&1; then
    if grep -q "rejects the DB_PASSWORD" "$LOGS/cms-rpf-start.log"; then   # (.env was created after the check above)
      fix_cms_role
      (cd "$RPFD" && bash scripts/start.sh start) > "$LOGS/cms-rpf-start.log" 2>&1 || { tail -n 20 "$LOGS/cms-rpf-start.log" >&2; die "CMS/RPF did not start"; }
    else
      tail -n 20 "$LOGS/cms-rpf-start.log" >&2; die "CMS/RPF did not start"
    fi
  fi
  CMS_PORT="$CFG_CMS_PORT"
  wait_url "http://$CFG_LOOPBACK_HOST:$CMS_PORT/health" 60 || die "CMS does not answer on :$CMS_PORT (see logs/cms-rpf-start.log)"
  cluster_pg_roles
  verify_media
  do_check_footage quiet     # footage that sits in an older folder is moved into the shared one
  if [[ $DEMO == 1 ]]; then
    say "loading demo zones, posts and logins"
    local P; P="$(envget "$RPFD/.env" DB_PASSWORD)"
    PGPASSWORD="$P" psql -h "$CFG_DB_HOST" -p "$CFG_DB_PORT" -U "$(envget "$RPFD/.env" DB_USER || echo "$CFG_DB_USER")" -d "$(envget "$RPFD/.env" DB_NAME || echo "$CFG_DB_NAME")" -q -f "$CMSD/sql/fixtures.sql" >/dev/null 2>&1 || warn "fixtures not applied (already loaded?)"
    (cd "$RPFD" && set -a && . ./.env && set +a && node scripts/seed_demo.js >/dev/null 2>&1) || true
  fi


  passwords_reset_done || do_reset_passwords   # once: every CMS / RPF account -> Admin@123
  TRAIN_NETS=""; auto_allow_trains

  local me; me="$(my_ip)"; me="${me:-<this-pc-ip>}"
  cat <<MSG

  CMS + RPF + VMS dashboards are running (ONE backend, one login table).
    Portal  http://$me:$CMS_PORT/                 sign in once; you see the dashboards your role may open   (first sign-in: admin / Admin@123 - you are asked to set a new password)
    CMS     http://$me:$CMS_PORT/console/         operator, zone_admin, super_admin
    RPF     http://$me:$CMS_PORT/rpf/             post_user (a super admin opens it as a chosen post)
    VMS     http://$me:$CMS_PORT/vms/             vms_user, super_admin   (the old RPF address :$CFG_RPF_PORT shows the portal too)
  Other CMS on this network find this one and SHARE their data with it by themselves (Cluster tab): run  bash start.sh  on another PC, nothing else. Unique id of this CMS: $(cms_uid_line)  -  address ${CMS_PUBLIC_URL:-?}, its own database on $CFG_DB_HOST
  Footage folder (CMS + RPF share it): $MEDIA_DIR
  Trains allowed to connect: ${TRAIN_NETS:-none}   (ALLOW_TRAIN_NETWORKS in $CFG; one more PC: bash start.sh allow-train <ip>)
  On each train PC:              bash start.sh --cms $me
  Stop: bash start.sh stop      Logs: bash start.sh logs
MSG
  [[ $DEMO == 0 ]] && echo "  First time: sign in to the portal as the administrator (admin), open the CMS console and create the zone, the posts and the logins (Users: operator, post_user, vms_user) - or run: bash start.sh --demo-data"
  if (( ${#PEER_HOSTS[@]} )) && cluster_on; then
    say "CMS listed in config/cms-peers.conf:"; do_check_peers || true
  fi
  return 0
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0   # (sourced by a test: define the functions only)
case "$CMD" in
  start) do_start ;;
  stop) do_stop ;;
  restart) do_stop; do_start ;;
  status) (cd "$RPFD" && bash scripts/start.sh status) 2>&1 | tail -n 8 ;;
  reset-passwords) do_reset_passwords force ;;
  check-footage) do_check_footage ;;
  diagnose-footage) do_diagnose_footage ;;
  allow-train) do_allow_train "$ARG" ;;
  trains) do_trains ;;
  choose-ip) pick_ip ;;
  check-peers) own_database_guard; do_check_peers ;;
  resync) do_resync ;;
  recover-posts) own_database_guard; do_recover_posts "$ARG" ;;
  logs) (cd "$RPFD" && bash scripts/start.sh logs "${ARG:-all}") ;;
esac