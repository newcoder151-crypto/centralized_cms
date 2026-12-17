-- =====================================================================
-- CMS migration 014 - ONE unique id per physical M-NVR across all CMS. Idempotent.
--
-- Every CMS still gives a new unit an id the moment it first sees it (migration 012). When several CMS meet the same unit (same certificate
-- fingerprint) they end up with several ids for it. The CMS then settle on ONE: the id that was created FIRST wins (earliest "origin" time,
-- the id itself breaks a tie), and every other CMS adopts it. Both sides compute the same winner from the same two facts, so no CMS has to
-- be in charge. The id a CMS gave up is kept in nvr_uid_alias so a search or a bookmark with the old id still finds the unit.
--
--   nvr_unit.mnvr_uid_origin_at   when the id this unit carries was first created (by whichever CMS created it). Advertised to the other CMS.
--   nvr_uid_alias                 ids that were given up for the adopted one. Append-only.
--   the guard trigger             the id is still permanent, EXCEPT that the CMS itself may swap it for an adopted one inside a transaction
--                                 that says so (set_config('cms.adopt_mnvr_uid', 'on', true)); nobody else can change it.
-- =====================================================================

ALTER TABLE nvr_unit ADD COLUMN IF NOT EXISTS mnvr_uid_origin_at timestamptz;
UPDATE nvr_unit SET mnvr_uid_origin_at = created_at WHERE mnvr_uid_origin_at IS NULL;
ALTER TABLE nvr_unit ALTER COLUMN mnvr_uid_origin_at SET DEFAULT now();
ALTER TABLE nvr_unit ALTER COLUMN mnvr_uid_origin_at SET NOT NULL;

CREATE TABLE IF NOT EXISTS nvr_uid_alias (
    old_uid      text PRIMARY KEY,
    nvr_id       bigint NOT NULL,
    new_uid      text NOT NULL,
    changed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_nvr_uid_alias_nvr ON nvr_uid_alias (nvr_id);
DROP TRIGGER IF EXISTS nvr_uid_alias_append_only ON nvr_uid_alias;
CREATE TRIGGER nvr_uid_alias_append_only BEFORE UPDATE OR DELETE ON nvr_uid_alias FOR EACH ROW EXECUTE FUNCTION forbid_row_modification();

CREATE OR REPLACE FUNCTION cms_nvr_uid_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- the CMS gives the id; whatever a caller put there is ignored (rows that arrive by replication do not fire this trigger: they keep the id the other CMS gave)
        NEW.mnvr_uid := cms_make_mnvr_uid(NEW.id);
        NEW.mnvr_uid_origin_at := now();
    ELSIF NEW.mnvr_uid IS DISTINCT FROM OLD.mnvr_uid THEN
        IF current_setting('cms.adopt_mnvr_uid', true) = 'on' AND NEW.mnvr_uid ~ '^M-[0-9A-F]{6}-[0-9]+$' THEN
            INSERT INTO nvr_uid_alias (old_uid, nvr_id, new_uid) VALUES (OLD.mnvr_uid, OLD.id, NEW.mnvr_uid) ON CONFLICT DO NOTHING;
        ELSE
            RAISE EXCEPTION 'the M-NVR id % cannot be changed (it was given by the CMS and is permanent)', OLD.mnvr_uid USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

INSERT INTO schema_migration (version) VALUES ('014_mnvr_uid_adoption') ON CONFLICT DO NOTHING;
