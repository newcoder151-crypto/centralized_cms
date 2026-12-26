-- CMS migration 020 - a CMS that holds footage / evidence flags of its own can join too. Idempotent.
-- A JOINING CMS clears its shared tables to copy the group's data, then puts its own records back (and writes a file copy first). The protected
-- tables may only be emptied then, and only when the kept-aside copy of that table exists (or the table is empty). Anything else is refused.
CREATE OR REPLACE FUNCTION cms_forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE has_rows boolean;
BEGIN
    IF current_setting('cms.allow_truncate', true) = 'on' AND EXISTS (SELECT 1 FROM cms_cluster_config WHERE state = 'joining') THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO has_rows;
        IF NOT has_rows OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'cms\_join\_bak\_%'
                                      AND obj_description(c.oid, 'pg_class') = 'public.' || TG_TABLE_NAME) THEN
            RETURN NULL;
        END IF;
    END IF;
    RAISE EXCEPTION 'TRUNCATE of % is not allowed: evidence and its history are protected', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;
