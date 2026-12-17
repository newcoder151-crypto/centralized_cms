-- =====================================================================
-- 016  Video integrity: the M-NVR's signed recording seals travel with the footage
--
-- Every recorded segment is sealed on the M-NVR (SHA-256 of the file, Ed25519 signature, chained to the camera's previous seal;
-- see RECORDING_INTEGRITY.md on the train side). The bridge now sends that seal with each segment; the CMS verifies it and keeps it.
-- The CMS console and the RPF dashboard show these seal hashes (the video integrity hashes) instead of checksums computed here.
--
--   video_segment.seal            the seal exactly as the M-NVR signed it (payload, signature, key id, public key) + what the CMS found
--   video_segment.seal_status     NULL = not sealed | verified | key_changed | file_mismatch | invalid | chain_broken
--   video_segment.seal_chain      linked | unchecked | broken   (link to the neighbouring seals of the same camera)
--   video_segment.seal_checked_at when the CMS last verified it
--   delivered_footage.segment_ids the segments a delivered recording was built from (NULL on older rows: found from the time window)
--   footage_segments(id)          the segments behind one delivered recording
--
-- No new table. delivered_footage stays insert-only (only a column is added). Idempotent.
-- =====================================================================
ALTER TABLE video_segment    ADD COLUMN IF NOT EXISTS seal            jsonb;
ALTER TABLE video_segment    ADD COLUMN IF NOT EXISTS seal_status     text;
ALTER TABLE video_segment    ADD COLUMN IF NOT EXISTS seal_chain      text;
ALTER TABLE video_segment    ADD COLUMN IF NOT EXISTS seal_checked_at timestamptz;
ALTER TABLE delivered_footage ADD COLUMN IF NOT EXISTS segment_ids   bigint[];
CREATE INDEX IF NOT EXISTS idx_video_segment_seal_hash ON video_segment ((seal->>'sha256')) WHERE seal IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_video_segment_seal_pos  ON video_segment (nvr_id, ((seal->>'mnvr_camera_id')::int), ((seal->>'seq')::bigint)) WHERE seal IS NOT NULL;

CREATE OR REPLACE FUNCTION footage_segments(p_footage bigint) RETURNS TABLE (segment_id bigint)
LANGUAGE sql STABLE AS $$
  SELECT s.id
    FROM delivered_footage f
    JOIN video_segment s
      ON (f.segment_ids IS NOT NULL AND s.id = ANY (f.segment_ids))
      OR (f.segment_ids IS NULL AND s.camera_id = f.camera_id AND s.upload_status = 'complete'
          AND s.start_time < f.end_time AND s.end_time > f.start_time)
   WHERE f.id = p_footage
   ORDER BY s.start_time
$$;

-- RPF reads (never writes) the seals through its own least-privilege role, if that role exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rpf_app') THEN
    EXECUTE 'GRANT SELECT ON video_segment TO rpf_app';
  END IF;
END $$;

INSERT INTO schema_migration (version) VALUES ('016_video_integrity') ON CONFLICT DO NOTHING;
