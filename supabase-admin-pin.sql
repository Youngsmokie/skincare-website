-- ══════════════════════════════════════════════════════════════════════
-- SUPABASE SQL — COPY THIS INTO SQL EDITOR
-- VIVISKINCARE admin PIN store (single admin, scrypt hash only)
--
-- Safe to re-run: creates the table only if it is missing, never drops or
-- overwrites other tables or their data. No row is inserted here — the PIN
-- hash is written later by `node set-admin-pin.js` (never by hand).
--
-- How to run:
--   Supabase Dashboard → SQL Editor → New Query → paste → Run
-- ══════════════════════════════════════════════════════════════════════

BEGIN;

CREATE TABLE IF NOT EXISTS public.admin_auth (
  id         smallint PRIMARY KEY CHECK (id = 1),
  pin_hash   text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

COMMENT ON TABLE public.admin_auth IS
  'Single admin login record: scrypt-hashed 6-digit PIN. Written only by the VIVISKINCARE server (app.js / set-admin-pin.js).';

-- ── Row Level Security ────────────────────────────────────────────────
-- RLS enabled with ZERO policies for anon/authenticated means public
-- clients are denied SELECT, INSERT, UPDATE and DELETE. We also revoke
-- Supabase's default grants explicitly (defence in depth).
-- (service_role bypasses RLS in Supabase; the app itself connects as
--  postgres — the table owner — which also bypasses RLS, so only the
--  server ever reads the hash.)
ALTER TABLE public.admin_auth ENABLE ROW LEVEL SECURITY;

-- Drop any policies on THIS table only, so re-running is idempotent.
-- Nothing outside public.admin_auth is touched.
DO $$
DECLARE pol text;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'admin_auth'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.admin_auth', pol);
  END LOOP;
END $$;

REVOKE ALL ON public.admin_auth FROM PUBLIC;
REVOKE ALL ON public.admin_auth FROM anon;
REVOKE ALL ON public.admin_auth FROM authenticated;

COMMIT;

-- Deliberately NO CREATE POLICY statements follow: with RLS enabled and no
-- policies, anon/authenticated cannot read or modify the admin record.
-- Do not add a permissive policy for this table — it is not needed.

-- ── Optional verification query (run afterwards if you like) ─────────
-- SELECT id, left(pin_hash, 24) AS hash_prefix, updated_at FROM public.admin_auth;
-- Returns 0 rows until you run:  node set-admin-pin.js
