-- CMS migration 019 - a CMS that joins AGAIN (same id, same node number or a new one) must not fail on, or reuse, record numbers. Idempotent.
-- Each node numbers its records inside its own range. The counter continues after the highest number already used in that range; the upper half
-- of a range is kept for records renumbered while two separately grown databases are merged.
CREATE OR REPLACE FUNCTION cms_assign_id_space(n integer) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE r record; k integer := 0; used bigint;
        lo bigint := CASE WHEN n = 1 THEN 1 ELSE n::bigint * 1000000000 END;
        hi bigint := (n::bigint + 1) * 1000000000 - 1;
        own_hi bigint := CASE WHEN n = 1 THEN 999999999 ELSE n::bigint * 1000000000 + 499999999 END;
BEGIN
    FOR r IN
        SELECT format('%I.%I', ns.nspname, s.relname) AS seq, format('%I.%I', ns.nspname, t.relname) AS tbl, a.attname AS col
          FROM pg_class s JOIN pg_namespace ns ON ns.oid = s.relnamespace
          JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
          JOIN pg_class t ON t.oid = d.refobjid
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
         WHERE s.relkind = 'S' AND ns.nspname = 'public' AND t.relname <> 'cluster_event'
    LOOP
        EXECUTE format('SELECT max(%I) FROM %s WHERE %I BETWEEN $1 AND $2', r.col, r.tbl, r.col) INTO used USING lo, own_hi;
        EXECUTE format('ALTER SEQUENCE %s MINVALUE %s MAXVALUE %s START WITH %s RESTART WITH %s', r.seq, lo, hi, lo, COALESCE(used + 1, lo));
        k := k + 1;
    END LOOP;
    RETURN k;
END $$;
