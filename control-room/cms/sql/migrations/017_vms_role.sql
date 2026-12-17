-- =====================================================================
-- CMS migration 017 - role vms_user (the centralized VMS dashboard)
-- Idempotent: safe to re-run. Apply as the database owner (the launchers do this on every start).
--
-- One backend now serves three dashboards, each with its own login role:
--   cms   operator, zone_admin   -> CMS console              (super_admin: all three dashboards)
--   rpf   post_user              -> RPF dashboard
--   vms   vms_user               -> centralized VMS dashboard (zone_id set = only the trains of that zone, NULL = every zone)
-- ALTER TYPE ... ADD VALUE must be committed before the new value is used, so these are separate statements (the launchers run
-- psql -f without a surrounding transaction).
-- =====================================================================

ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'vms_user';

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_user_scope;
ALTER TABLE users ADD CONSTRAINT chk_user_scope CHECK (
    (role::text = 'super_admin' AND zone_id IS NULL AND post_id IS NULL)
    OR (role::text IN ('zone_admin', 'operator') AND zone_id IS NOT NULL AND post_id IS NULL)
    OR (role::text = 'post_user' AND zone_id IS NOT NULL AND post_id IS NOT NULL)
    OR (role::text = 'vms_user' AND post_id IS NULL)
);
