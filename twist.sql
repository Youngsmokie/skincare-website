-- ════════════════════════════════════════════════════════════════
--  VIVISKINCARE - Supabase (PostgreSQL) setup
--  File: twist.sql
--
--  Run this whole file in: Supabase dashboard > SQL Editor > New query
--  Then click Run. Safe to run more than once (everything is IF NOT EXISTS).
--
--  IMPORTANT: This is for Supabase (PostgreSQL). schema.sql is also
--  PostgreSQL but it is the optional full relational mirror — you do
--  not need it; this file (or supabase.sql, which is equivalent) is
--  all the running site uses.
--
--  Why only one table? The Express backend (app.js) saves the whole
--  store - products, orders, subscribers, reviews, content, projects -
--  as ONE JSON document in a single row. That is all the app reads or
--  writes, so one table is everything the site needs.
-- ════════════════════════════════════════════════════════════════

-- ────────────────────────────────────────────────────────────────
-- 1) REQUIRED - the app state table (the only table the code uses)
--    Also created automatically by app.js on first boot, so this is
--    optional - but running it here does no harm.
-- ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.viviskincare_state (
  id         SMALLINT PRIMARY KEY,
  db         JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ────────────────────────────────────────────────────────────────
-- 2) CHECK - how much data has synced (run after the site has
--    been opened and used at least once)
-- ────────────────────────────────────────────────────────────────
SELECT
  s.updated_at,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'products'))      AS products,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'orders'))        AS orders,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'subscribers'))   AS subscribers,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'reviews'))       AS reviews,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'coupons'))       AS coupons,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'notifyRequests')) AS waitlist,
  (SELECT count(*) FROM jsonb_array_elements(s.db->'projects'))      AS projects
FROM public.viviskincare_state s
WHERE s.id = 1;

-- ────────────────────────────────────────────────────────────────
-- 3) CHECK - product list (name, price, stock)
-- ────────────────────────────────────────────────────────────────
SELECT
  p->>'id'      AS id,
  p->>'name'    AS name,
  (p->>'price')::numeric AS price,
  (p->>'stock')::int     AS stock,
  p->>'tag'     AS tag
FROM public.viviskincare_state s,
     jsonb_array_elements(s.db->'products') p
WHERE s.id = 1
ORDER BY p->>'name';

-- ────────────────────────────────────────────────────────────────
-- 4) CHECK - most recent orders
-- ────────────────────────────────────────────────────────────────
SELECT
  o->>'id'             AS order_id,
  o->>'trackingNumber' AS tracking,
  (o->>'total')::numeric AS total,
  o->>'paymentStatus'  AS payment,
  o->>'status'         AS status,
  o->>'date'           AS placed_at
FROM public.viviskincare_state s,
     jsonb_array_elements(s.db->'orders') o
WHERE s.id = 1
ORDER BY o->>'date' DESC
LIMIT 10;

-- ────────────────────────────────────────────────────────────────
-- 5) CHECK - subscriber emails
-- ────────────────────────────────────────────────────────────────
SELECT sub->>'email' AS email, sub->>'joined' AS joined
FROM public.viviskincare_state s,
     jsonb_array_elements(s.db->'subscribers') sub
WHERE s.id = 1
ORDER BY sub->>'joined' DESC;

-- ────────────────────────────────────────────────────────────────
-- 6) OPTIONAL reset - wipes the store so the next browser to open
--    the site re-seeds it. Uncomment only if you mean it.
-- ────────────────────────────────────────────────────────────────
-- DELETE FROM public.viviskincare_state WHERE id = 1;
