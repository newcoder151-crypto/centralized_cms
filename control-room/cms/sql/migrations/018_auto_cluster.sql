-- =====================================================================
-- CMS migration 018 - the CMS cluster builds and maintains itself (any number of CMS). Idempotent.
--
--   1. cms_shared_tables()   the identity / directory of a CMS are LOCAL. (They were wrongly part of the shared set: every CMS would have
--                            overwritten the identity of the others.) Everything else is shared, including tables added later.
--   2. cms_cluster_config.state   'joining' while a new CMS copies the cluster's data (it takes no work and no writes until it is 'ready').
--   3. cms_directory.cluster      what a CMS says about its cluster membership in its hello (used to decide who founds / who joins).
--   4. footage_replica       which CMS holds a COPY of which recording (N+1 for video: the recording survives the loss of its recorder).
--   5. cms_apply_once()      a row that arrives by replication and already exists is skipped, not an error. Needed while a CMS joins
--                            (a change can reach it twice: inside the initial copy and through its own stream). Fires ONLY for replicated rows.
--   6. M-NVR id              the CMS that first enrols a unit gives it its id, ONCE. A CMS that is told the id (cms.preassigned_mnvr_uid)
--                            uses it instead of making a second one. Rows that arrive by replication always keep the id they came with.
-- =====================================================================

-- 2, 3 -----------------------------------------------------------------
ALTER TABLE cms_cluster_config ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'ready';
ALTER TABLE cms_cluster_config DROP CONSTRAINT IF EXISTS chk_cms_cluster_state;
ALTER TABLE cms_cluster_config ADD CONSTRAINT chk_cms_cluster_state CHECK (state IN ('ready', 'joining'));
ALTER TABLE cms_directory ADD COLUMN IF NOT EXISTS cluster jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 4 --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS footage_replica (
    footage_id  bigint  NOT NULL,
    node_no     integer NOT NULL,
    sha256      text    NOT NULL,
    size_bytes  bigint,
    copied_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (footage_id, node_no)
);
CREATE INDEX IF NOT EXISTS idx_footage_replica_node ON footage_replica (node_no);

-- 1 --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cms_shared_tables() RETURNS SETOF text LANGUAGE sql STABLE AS $$
    SELECT format('public.%I', c.relname)
      FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND c.relname NOT IN ('schema_migration', 'job_status', 'spatial_ref_sys',
                             'cms_cluster_config', 'cms_peer_status', 'cluster_event',
                             'cms_identity', 'cms_directory')
       AND c.relname NOT LIKE 'cms\_join\_%'
     ORDER BY c.relname;
$$;

-- 5 --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cms_apply_once() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cond text; hit boolean; i integer;
BEGIN
    -- TG_ARGV = the primary key columns of the table
    cond := '';
    FOR i IN 0 .. TG_NARGS - 1 LOOP
        cond := cond || CASE WHEN i > 0 THEN ' AND ' ELSE '' END || format('t.%I IS NOT DISTINCT FROM ($1).%I', TG_ARGV[i], TG_ARGV[i]);
    END LOOP;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s t WHERE %s)', TG_RELID::regclass, cond) INTO hit USING NEW;
    IF hit THEN RETURN NULL; END IF;     -- already there: skip this copy of the row
    RETURN NEW;
END $$;

/** Install the "skip a row that is already there" trigger on every shared table that has a primary key. Fires for replicated rows only. */
CREATE OR REPLACE FUNCTION cms_install_idempotent_apply() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE r record; k integer := 0; cols text;
BEGIN
    FOR r IN SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
              WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
                AND ('public.' || quote_ident(c.relname)) IN (SELECT cms_shared_tables())
    LOOP
        SELECT string_agg(quote_literal(a.attname), ', ' ORDER BY k2.ord) INTO cols
          FROM pg_index i JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k2(attnum, ord) ON true
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k2.attnum
         WHERE i.indrelid = r.oid AND i.indisprimary;
        IF cols IS NULL THEN CONTINUE; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.oid AND t.tgname = 'trg_cms_apply_once') THEN
            EXECUTE format('CREATE TRIGGER trg_cms_apply_once BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION cms_apply_once(%s)', r.relname, cols);
        END IF;
        EXECUTE format('ALTER TABLE public.%I ENABLE REPLICA TRIGGER trg_cms_apply_once', r.relname);
        k := k + 1;
    END LOOP;
    RETURN k;
END $$;

-- 6 --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cms_nvr_uid_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE pre text := current_setting('cms.preassigned_mnvr_uid', true); pre_at text := current_setting('cms.preassigned_mnvr_origin', true);
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- The id is given ONCE, by the CMS that first meets the unit. If the cluster already knows the unit's id (another CMS told us),
        -- that id is used - a second one is never made. Otherwise this CMS makes it. (Rows arriving by replication do not fire this trigger.)
        IF pre IS NOT NULL AND pre ~ '^M-[0-9A-F]{6}-[0-9]+$' AND NOT EXISTS (SELECT 1 FROM nvr_unit WHERE mnvr_uid = pre) THEN
            NEW.mnvr_uid := pre;
            NEW.mnvr_uid_origin_at := COALESCE(NULLIF(pre_at, '')::timestamptz, now());
        ELSE
            NEW.mnvr_uid := cms_make_mnvr_uid(NEW.id);
            NEW.mnvr_uid_origin_at := now();
        END IF;
    ELSIF NEW.mnvr_uid IS DISTINCT FROM OLD.mnvr_uid THEN
        IF current_setting('cms.adopt_mnvr_uid', true) = 'on' AND NEW.mnvr_uid ~ '^M-[0-9A-F]{6}-[0-9]+$' THEN
            INSERT INTO nvr_uid_alias (old_uid, nvr_id, new_uid) VALUES (OLD.mnvr_uid, OLD.id, NEW.mnvr_uid) ON CONFLICT DO NOTHING;
        ELSE
            RAISE EXCEPTION 'the M-NVR id % cannot be changed (it was given by the CMS and is permanent)', OLD.mnvr_uid USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

-- 7 --------------------------------------------------------------------
-- Evidence tables cannot be truncated - except by a CMS that is JOINING a cluster (state 'joining' = it holds no evidence and no recordings of its own:
-- it is replaced by the cluster's data). Anything else is refused as before.
CREATE OR REPLACE FUNCTION cms_forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('cms.allow_truncate', true) = 'on'
       AND EXISTS (SELECT 1 FROM cms_cluster_config WHERE state = 'joining')
       AND NOT EXISTS (SELECT 1 FROM evidence_flag) AND NOT EXISTS (SELECT 1 FROM delivered_footage) THEN
        RETURN NULL;
    END IF;
    RAISE EXCEPTION 'TRUNCATE of % is not allowed: evidence and its history are protected', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

-- 9 --------------------------------------------------------------------
-- lpad() CUTS a number longer than its width: every record number from a CMS other than the first (2000000000 ...) became "2000" and collided.
CREATE OR REPLACE FUNCTION cms_make_mnvr_uid(p_id bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT 'M-' || substr(cms_uid, 5) || '-' || CASE WHEN p_id < 10000 THEN lpad(p_id::text, 4, '0') ELSE p_id::text END FROM cms_identity WHERE id = 1
$$;

-- 8 --------------------------------------------------------------------
-- A TRUNCATE never travels to the other CMS (a CMS that is set up again or re-joins must not empty the others).
CREATE OR REPLACE FUNCTION cms_refresh_publication() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE list text; n integer;
BEGIN
    SELECT string_agg(t, ', '), count(*) INTO list, n FROM cms_shared_tables() t;
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'cms_pub') THEN
        EXECUTE 'ALTER PUBLICATION cms_pub SET TABLE ' || list;
        EXECUTE 'ALTER PUBLICATION cms_pub SET (publish = ''insert, update, delete'')';
    ELSE
        EXECUTE 'CREATE PUBLICATION cms_pub FOR TABLE ' || list || ' WITH (publish = ''insert, update, delete'', publish_via_partition_root = true)';
    END IF;
    RETURN n;
END $$;

INSERT INTO schema_migration (version) VALUES ('018_auto_cluster') ON CONFLICT DO NOTHING;
