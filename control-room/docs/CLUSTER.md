# CMS cluster - any number of CMS that share everything (N+1 and more)

Run `bash start.sh` on one more PC. That is the whole procedure.

* The first CMS founds the cluster (it keeps its data and ids). Every later CMS **joins by itself**: it gets its node number, copies the whole
  database (trains, M-NVRs, alerts, incidents, requests, evidence, users, settings), is linked with **every** other CMS in both directions and
  only then takes requests. While it copies (minutes), M-NVRs and consoles get HTTP 503 and retry. Joins happen one at a time.
* **No limit** on the number of CMS in the code or in the screens. Every CMS keeps one link to every other CMS, so the practical limit is the room
  PostgreSQL was given: `CMS_PG_PEER_CAPACITY` (default 256 other CMS, `config/control-room.conf`; start.sh sizes the replication slots/workers from it).
* **One id per M-NVR.** The CMS that first meets a unit (its certificate) gives it its id (`M-<CMS code>-<number>`). Every other CMS receives the
  unit with that id; before a CMS would make one it asks the others, and a unit the cluster already knows is never given a second id.
* **Video N+1.** `CMS_FOOTAGE_COPIES` (default 2) copies of every recording are kept on different CMS (a number, or `all`). The console plays a
  recording from the CMS that received it, else from a CMS that holds a copy. Evidence is copied to every CMS.
* **Trains.** Every answer of a CMS lists the running CMS; an M-NVR whose CMS stops continues with another one by itself
  (`CMS_FALLBACK_URLS` in train.conf can add addresses by hand).

## What start.sh does for you
`CMS_CLUSTER=on` (default): sets `wal_level=logical` and room for replication in PostgreSQL (one restart the first time), creates the read-only
account `cms_repl` (its password is derived from `CMS_CLUSTER_KEY`), lets `CMS_PEER_NETWORKS` (default: this PC's network) read the database, opens the
firewall (ufw). **`CMS_CLUSTER_KEY` must be the same on every CMS and must be changed from the example value**: it signs the requests between
the CMS and protects the data sharing.

## Already started apart?
* Two CMS that each founded their own cluster while they could not see each other are joined automatically, as long as one of them holds no
  M-NVRs / alerts / incidents / footage. Its posts and accounts are added to the other one.
* A CMS that holds records of its own joins by itself too: they are added to the shared data (a copy is also saved in `cms/data/`). It keeps its id and database.
* PC clocks do not need to agree for the CMS to find each other. Keep them roughly right anyway: event times and "last seen" use them.

## Rules
* A new CMS must start with an **empty** database. Its set-up data (zones, posts, users) is replaced by the cluster's. A CMS that already holds data
  (M-NVRs, alerts, ...) is **not** merged into a running cluster; the Cluster tab says so. If none is in a cluster yet, the one with data founds it.
* All CMS must run the same version.
* Two networks that never see each other found two clusters; they cannot be merged later (the Cluster tab warns).
* A CMS that is off for long makes the others keep its changes (disk). Set `CMS_PG_MAX_SLOT_WAL_MB`, or remove a CMS that is gone for good on the Cluster tab.
* If PostgreSQL is not on the CMS PC, prepare it yourself: `wal_level=logical`, enough `max_replication_slots`, `max_wal_senders`, `max_logical_replication_workers`.
* Each CMS keeps its own console sessions (log in again on another CMS). Writes to the same record on two CMS at the same instant: last one wins.

Status: Cluster tab, or `node scripts/cluster.js status`.
