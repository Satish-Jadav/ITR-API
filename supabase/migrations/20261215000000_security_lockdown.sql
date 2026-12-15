-- ============================================================================
-- Security lockdown (VAPT findings, 2026-12-15)
--
-- 1. Supabase exposes every table in the public schema through its Data API
--    (PostgREST) to the `anon` and `authenticated` roles, and the anon key ships
--    in clients. 21 tables had no row level security, so anyone holding the
--    anon key could read or change users, refresh-token hashes, PAN-level
--    income snapshots, CA share links and audit logs.
--    The API server talks to Postgres directly as the table owner, which
--    bypasses RLS, so turning RLS on with no policy blocks the Data API roles
--    and leaves the server working.
--
-- 2. The two storage policies "Deny public access to ..." were permissive
--    policies. Postgres ORs permissive policies together, so each one granted
--    anon full access to the other bucket: anon could list, download, replace
--    and delete vault backups and CA dossiers. Private buckets need no anon
--    policy at all; the server uses the service role.
-- ============================================================================

DO $$
DECLARE
    t record;
BEGIN
    FOR t IN
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    END LOOP;
END $$;

-- Belt and braces: the Data API roles get no table rights in public at all.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon';
        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated';
        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated';
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass('storage.objects') IS NOT NULL THEN
        EXECUTE 'DROP POLICY IF EXISTS "Deny public access to ztvault-backups" ON storage.objects';
        EXECUTE 'DROP POLICY IF EXISTS "Deny public access to ca-dossiers" ON storage.objects';
    END IF;
END $$;
