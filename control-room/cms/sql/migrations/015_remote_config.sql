-- =====================================================================
-- 015  Remote configuration of M-NVR units from the CMS
--
--   * nvr_command gets two new kinds:
--       apply_settings  CMS -> unit: a list of settings changes (payload.ops) the unit's bridge applies to its own VMS
--       read_settings   CMS -> unit: a list of reads (payload.ops); the answer is stored in nvr_command.result
--   * nvr_command.payload   the operations of the command (jsonb)
--   * nvr_command.batch_ref one "push" (one operator action) = one batch_ref shared by the commands of all selected units
--   * nvr_command.note      the operator's reason / description of the push
--
-- No new table: a push is simply the group of nvr_command rows that share a batch_ref (history, status per unit and the
-- result of every operation are all in those rows). Idempotent.
-- =====================================================================

ALTER TABLE nvr_command ADD COLUMN IF NOT EXISTS payload   jsonb;
ALTER TABLE nvr_command ADD COLUMN IF NOT EXISTS batch_ref text;
ALTER TABLE nvr_command ADD COLUMN IF NOT EXISTS note      text;
CREATE INDEX IF NOT EXISTS idx_nvr_command_batch ON nvr_command (batch_ref) WHERE batch_ref IS NOT NULL;

-- the CHECK on kind was created inline (its name is generated): drop whatever CHECK mentions 'upload_now', then add the wider one
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'nvr_command'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%upload_now%'
  LOOP
    EXECUTE format('ALTER TABLE nvr_command DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'nvr_command'::regclass AND conname = 'nvr_command_kind_ck') THEN
    ALTER TABLE nvr_command ADD CONSTRAINT nvr_command_kind_ck
      CHECK (kind IN ('upload_now','sync_clock','ping','apply_settings','read_settings'));
  END IF;
END $$;

INSERT INTO schema_migration (version) VALUES ('015_remote_config') ON CONFLICT DO NOTHING;
