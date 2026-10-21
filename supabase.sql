-- ════════════════════════════════════════════════════════════════
-- VIVISKINCARE × Supabase — run THIS file in the Supabase SQL editor
-- (PostgreSQL). It creates the one table the running site uses
-- (viviskincare_state). Optional extras:
--   • supabase-admin-pin.sql → admin PIN store (run before set-admin-pin.js)
--   • schema.sql             → full relational mirror (PostgreSQL, NOT used
--                              at runtime yet — safe to skip)
-- ════════════════════════════════════════════════════════════════

-- 1) App state table (the Express backend stores the whole store here).
--    Also auto-created by app.js on first boot, so this is optional.
CREATE TABLE IF NOT EXISTS public.viviskincare_state (
  id         SMALLINT PRIMARY KEY,
  db         JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2) Optional checks — run AFTER the site has saved data at least once.
SELECT
  (SELECT count(*) FROM jsonb_array_elements(s.db->'products'))    AS products,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'orders'))      AS orders,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'subscribers')) AS subscribers
FROM public.viviskincare_state s
WHERE s.id = 1;
