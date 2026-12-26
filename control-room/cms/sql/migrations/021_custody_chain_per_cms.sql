-- CMS migration 021 - the chain of custody when several CMS share their data. Idempotent.
-- Each CMS keeps its OWN hash chain in its own number range (like the record ids: node N uses N*1000000000 + 1, +2, ...; node 1 starts at 1).
-- Before this, every CMS numbered its entries 1, 2, 3 ... and the first two equal numbers stopped the sharing for good.
CREATE OR REPLACE FUNCTION cms_custody_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last_seq bigint; last_hash text; node bigint; lo bigint; hi bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(727001);          -- one writer at a time, so a chain has no forks
    node := COALESCE((SELECT node_no FROM cms_cluster_config LIMIT 1), 1);
    lo := CASE WHEN node = 1 THEN 0 ELSE node * 1000000000 END;
    hi := (node + 1) * 1000000000;
    SELECT seq, entry_hash INTO last_seq, last_hash FROM evidence_custody WHERE seq > lo AND seq < hi ORDER BY seq DESC LIMIT 1;
    NEW.seq := COALESCE(last_seq, lo) + 1;
    NEW.prev_hash := COALESCE(last_hash, repeat('0', 64));
    NEW.at := clock_timestamp();
    NEW.entry_hash := cms_custody_hash(NEW);
    RETURN NEW;
END $$;

-- every chain is checked by itself
CREATE OR REPLACE FUNCTION cms_custody_verify() RETURNS TABLE (ok boolean, entries bigint, broken_seq bigint, head_seq bigint, head_hash text)
LANGUAGE sql STABLE AS $$
    WITH c AS (
        SELECT e.*, cms_custody_hash(e) AS recomputed,
               lag(e.entry_hash) OVER w AS before_hash, lag(e.seq) OVER w AS before_seq
          FROM evidence_custody e
        WINDOW w AS (PARTITION BY e.seq / 1000000000 ORDER BY e.seq)),
    bad AS (
        SELECT min(seq) AS s FROM c
         WHERE recomputed <> entry_hash
            OR prev_hash <> COALESCE(before_hash, repeat('0', 64))
            OR seq <> COALESCE(before_seq, (seq / 1000000000) * 1000000000) + 1)
    SELECT (SELECT s FROM bad) IS NULL, (SELECT count(*) FROM c), (SELECT s FROM bad),
           (SELECT max(seq) FROM c), (SELECT entry_hash FROM c ORDER BY seq DESC LIMIT 1)
$$;
