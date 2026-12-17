-- =====================================================================
-- CMS migration 013 - video evidence protection (against deletion and tampering). Idempotent.
--
-- 1  evidence_flag can never be DELETEd, and what makes it evidence cannot be rewritten: the recording, who flagged it and when, the justification,
--    the marked section, the seal. A retention can only get LONGER (never shorter, never "for life" -> timed); a released flag stays released;
--    a recorded checksum changes only together with a new "saved at" time (a re-save, which is logged).
-- 2  evidence_custody: the chain of custody. Append-only AND hash-chained: every entry carries the hash of the one before it, computed
--    by the database itself. Changing, removing or inserting an entry afterwards breaks every later hash - cms_custody_verify() finds the break.
-- 3  audit_log becomes append-only for real (it was only a comment before), TRUNCATE is refused on all evidence tables.
-- 4  evidence_flag.seal: a keyed signature (HMAC, key outside the database) over the facts that make a flag evidence. Someone who edits
--    the file AND the recorded checksum in the database still cannot forge it.
-- 5  integrity columns: what the last integrity audit found for the CMS copies and for the post's copy.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 2  chain of custody
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS evidence_custody (
    id          bigserial PRIMARY KEY,
    seq         bigint NOT NULL UNIQUE,             -- position in the chain, given by the trigger under a lock
    at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    flag_id     bigint,
    footage_id  bigint,
    action      text NOT NULL,
    side        text NOT NULL CHECK (side IN ('cms', 'rpf', 'system')),
    actor_id    bigint,
    actor_name  text,
    detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
    prev_hash   text NOT NULL,
    entry_hash  text NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_custody_flag ON evidence_custody (flag_id, seq);
CREATE INDEX IF NOT EXISTS idx_evidence_custody_footage ON evidence_custody (footage_id, seq);

CREATE OR REPLACE FUNCTION cms_custody_hash(r evidence_custody) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT encode(sha256(convert_to(concat_ws('|', r.seq,
        to_char(r.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
        COALESCE(r.flag_id::text, ''), COALESCE(r.footage_id::text, ''), r.action, r.side,
        COALESCE(r.actor_id::text, ''), COALESCE(r.actor_name, ''), r.detail::text, r.prev_hash), 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION cms_custody_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last_seq bigint; last_hash text;
BEGIN
    PERFORM pg_advisory_xact_lock(727001);          -- one writer at a time, so the chain has no forks
    SELECT seq, entry_hash INTO last_seq, last_hash FROM evidence_custody ORDER BY seq DESC LIMIT 1;
    NEW.seq := COALESCE(last_seq, 0) + 1;
    NEW.prev_hash := COALESCE(last_hash, repeat('0', 64));
    NEW.at := clock_timestamp();
    NEW.entry_hash := cms_custody_hash(NEW);
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_custody_chain ON evidence_custody;
CREATE TRIGGER trg_custody_chain BEFORE INSERT ON evidence_custody FOR EACH ROW EXECUTE FUNCTION cms_custody_chain();

-- the whole chain re-computed: ok, how many entries, the first broken position (NULL when intact) and the head
CREATE OR REPLACE FUNCTION cms_custody_verify() RETURNS TABLE (ok boolean, entries bigint, broken_seq bigint, head_seq bigint, head_hash text)
LANGUAGE sql STABLE AS $$
    WITH c AS (
        SELECT e.*, cms_custody_hash(e) AS recomputed,
               lag(e.entry_hash) OVER (ORDER BY e.seq) AS before_hash, lag(e.seq) OVER (ORDER BY e.seq) AS before_seq
          FROM evidence_custody e),
    bad AS (
        SELECT min(seq) AS s FROM c
         WHERE recomputed <> entry_hash
            OR prev_hash <> COALESCE(before_hash, repeat('0', 64))
            OR seq <> COALESCE(before_seq, 0) + 1)
    SELECT (SELECT s FROM bad) IS NULL, (SELECT count(*) FROM c), (SELECT s FROM bad),
           (SELECT max(seq) FROM c), (SELECT entry_hash FROM c ORDER BY seq DESC LIMIT 1)
$$;

-- ---------------------------------------------------------------------
-- 3  append-only for real: no UPDATE, no DELETE, no TRUNCATE
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cms_forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'TRUNCATE of % is not allowed: evidence and its history are protected', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS custody_append_only ON evidence_custody;
CREATE TRIGGER custody_append_only BEFORE UPDATE OR DELETE ON evidence_custody FOR EACH ROW EXECUTE FUNCTION forbid_row_modification();
DROP TRIGGER IF EXISTS audit_append_only ON audit_log;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_row_modification();

DROP TRIGGER IF EXISTS custody_no_truncate ON evidence_custody;
CREATE TRIGGER custody_no_truncate BEFORE TRUNCATE ON evidence_custody FOR EACH STATEMENT EXECUTE FUNCTION cms_forbid_truncate();
DROP TRIGGER IF EXISTS audit_no_truncate ON audit_log;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION cms_forbid_truncate();
DROP TRIGGER IF EXISTS footage_no_truncate ON delivered_footage;
CREATE TRIGGER footage_no_truncate BEFORE TRUNCATE ON delivered_footage FOR EACH STATEMENT EXECUTE FUNCTION cms_forbid_truncate();
DROP TRIGGER IF EXISTS flag_no_truncate ON evidence_flag;
CREATE TRIGGER flag_no_truncate BEFORE TRUNCATE ON evidence_flag FOR EACH STATEMENT EXECUTE FUNCTION cms_forbid_truncate();

-- ---------------------------------------------------------------------
-- 4 + 5  seal and integrity columns
-- ---------------------------------------------------------------------
ALTER TABLE evidence_flag
    ADD COLUMN IF NOT EXISTS seal                        text,
    ADD COLUMN IF NOT EXISTS sealed_at                   timestamptz,
    ADD COLUMN IF NOT EXISTS integrity_status            text NOT NULL DEFAULT 'unchecked',   -- the CMS copies (delivered file + archive)
    ADD COLUMN IF NOT EXISTS integrity_checked_at        timestamptz,
    ADD COLUMN IF NOT EXISTS integrity_detail            text,
    ADD COLUMN IF NOT EXISTS local_integrity_status      text NOT NULL DEFAULT 'unchecked',   -- the post's own copy
    ADD COLUMN IF NOT EXISTS local_integrity_checked_at  timestamptz,
    ADD COLUMN IF NOT EXISTS local_integrity_detail      text;

ALTER TABLE evidence_flag DROP CONSTRAINT IF EXISTS chk_flag_integrity;
ALTER TABLE evidence_flag ADD CONSTRAINT chk_flag_integrity
    CHECK (integrity_status IN ('unchecked', 'ok', 'repaired', 'tampered', 'missing', 'seal_broken')
       AND local_integrity_status IN ('unchecked', 'ok', 'repaired', 'tampered', 'missing', 'seal_broken'));
CREATE INDEX IF NOT EXISTS idx_evidence_flag_integrity ON evidence_flag (integrity_checked_at NULLS FIRST) WHERE status = 'active';

-- ---------------------------------------------------------------------
-- 1  the guard on evidence_flag
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cms_evidence_flag_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'evidence flag #% cannot be deleted: evidence is protected (a flag can be released, but it and its history stay)', OLD.id USING ERRCODE = '23514';
    END IF;
    IF NEW.id <> OLD.id OR NEW.footage_id <> OLD.footage_id OR NEW.flagged_by <> OLD.flagged_by OR NEW.flagged_at <> OLD.flagged_at
       OR NEW.retain_from <> OLD.retain_from OR NEW.justification <> OLD.justification OR NEW.copy_kind IS DISTINCT FROM OLD.copy_kind
       OR NEW.section_start_s IS DISTINCT FROM OLD.section_start_s OR NEW.section_end_s IS DISTINCT FROM OLD.section_end_s
       OR NEW.section_from IS DISTINCT FROM OLD.section_from OR NEW.section_to IS DISTINCT FROM OLD.section_to THEN
        RAISE EXCEPTION 'evidence flag #%: the recording, who flagged it, when, why and the marked section cannot be changed', OLD.id USING ERRCODE = '23514';
    END IF;
    IF OLD.seal IS NOT NULL AND NEW.seal IS DISTINCT FROM OLD.seal THEN
        RAISE EXCEPTION 'evidence flag #%: the seal cannot be changed', OLD.id USING ERRCODE = '23514';
    END IF;
    IF OLD.retention = 'permanent' AND NEW.retention <> 'permanent' THEN
        RAISE EXCEPTION 'evidence flag #%: a recording kept for life cannot be given an end date', OLD.id USING ERRCODE = '23514';
    END IF;
    IF OLD.retention = 'timed' AND NEW.retention = 'timed' AND NEW.retain_to < OLD.retain_to THEN
        RAISE EXCEPTION 'evidence flag #%: a retention can only be made longer, never shorter', OLD.id USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'released' AND NEW.status <> 'released' THEN
        RAISE EXCEPTION 'evidence flag #% was released and cannot be re-opened (flag the recording again)', OLD.id USING ERRCODE = '23514';
    END IF;
    -- a recorded checksum is a fact: it changes only when the copy is saved again (a new saved-at time, which is logged)
    IF OLD.archive_sha256 IS NOT NULL AND NEW.archive_sha256 IS DISTINCT FROM OLD.archive_sha256
       AND NEW.archived_at IS NOT DISTINCT FROM OLD.archived_at THEN
        RAISE EXCEPTION 'evidence flag #%: the recorded checksum of the CMS copy cannot be changed', OLD.id USING ERRCODE = '23514';
    END IF;
    IF OLD.local_sha256 IS NOT NULL AND NEW.local_sha256 IS DISTINCT FROM OLD.local_sha256
       AND NEW.local_saved_at IS NOT DISTINCT FROM OLD.local_saved_at THEN
        RAISE EXCEPTION 'evidence flag #%: the recorded checksum of the post copy cannot be changed', OLD.id USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_evidence_flag_guard ON evidence_flag;
CREATE TRIGGER trg_evidence_flag_guard BEFORE UPDATE OR DELETE ON evidence_flag FOR EACH ROW EXECUTE FUNCTION cms_evidence_flag_guard();

-- The RPF server's least-privilege role (if it exists) may add to the chain and write the post-side seal / integrity columns.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rpf_app') THEN
        GRANT SELECT, INSERT ON evidence_custody TO rpf_app;
        GRANT USAGE ON SEQUENCE evidence_custody_id_seq TO rpf_app;
        GRANT UPDATE (seal, sealed_at, local_integrity_status, local_integrity_checked_at, local_integrity_detail) ON evidence_flag TO rpf_app;
    END IF;
END $$;

INSERT INTO schema_migration (version) VALUES ('013_evidence_protection') ON CONFLICT DO NOTHING;
