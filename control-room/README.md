# Control room

One backend serves three dashboards, with one login and role-based access:

| Address | Dashboard | Roles |
|---|---|---|
| `/` | Portal (sign in once) | all |
| `/console/` | CMS | `operator`, `zone_admin`, `super_admin` |
| `/rpf/` | RPF post dashboard | `post_user` (`super_admin` opens it as a chosen post) |
| `/vms/` | Centralized VMS: train → M-NVR → cameras, search, open that M-NVR's VMS | `vms_user`, `super_admin` |

## Run (Ubuntu, PostgreSQL + PostGIS, Node 18+)

```bash
bash start.sh          # first start creates the database, applies migrations, starts everything
bash start.sh status
bash start.sh stop
bash start.sh logs
```

Open `http://<this-pc>:7080/` and sign in as `admin` (`Admin@123` after the first start; change it).

## First-time setup

1. Portal → **CMS console** → create the zone, the posts and the logins (Users):
   `operator`, `post_user`, `vms_user` (no zone = sees every train).
2. Trains connect to `CMS_PORT` exactly as before; nothing changes in `train/`.

## Settings

Everything is in `config/control-room.conf` (ports, database, `VMS_PROXY_PORTS`, `VMS_USER_READONLY`, alerts, cluster).
`RPF_PORT` is the same server on a second port; it opens the portal.

## Layout

```
start.sh  config/  cms/  rpf/  docs/  tools/
cms/backend/src/hub.js   the single entry point (CMS + RPF + VMS dashboard + portal)
cms/backend/web/         portal and VMS dashboard pages
```

`docs/` holds the API contract, alert channels, clustering and workflow notes.
