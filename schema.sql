-- =====================================================================
--  VIVISKINCARE — relational schema (PostgreSQL 13+ / Supabase)
-- =====================================================================
--  Maps every object the app keeps in the JSON store / localStorage
--  mirror (products, orders, subscribers, waitlist, reviews, coupons,
--  media, campaigns, chat, projects, content, settings) to proper
--  normalised tables with foreign keys and query indexes.
--
--  THIS FILE IS POSTGRESQL. It was converted from the old MySQL 8
--  version so it runs in the Supabase SQL Editor. MySQL-only syntax
--  was removed:
--      ❌ CREATE DATABASE / USE, ENGINE=InnoDB, AUTO_INCREMENT,
--         ON DUPLICATE KEY UPDATE, JSON_OBJECT(), TINYINT, UNSIGNED,
--         LONGTEXT, inline COMMENT '...', inline KEY idx_...
--      ✅ replaced with identity columns, JSONB, BOOLEAN, now(),
--         ON CONFLICT ... DO NOTHING, jsonb_build_object(),
--         COMMENT ON COLUMN and CREATE INDEX statements.
--
--  Rerun-safe: every statement is idempotent, so running this file
--  twice is fine.
--
--  NOTE: the running website does NOT read these tables yet — it keeps
--  the whole store in one JSONB row (table viviskincare_state, created
--  automatically by app.js). These tables are the future relational
--  mirror. Currency is GHS (₵); prices are DECIMAL(10,2).
-- =====================================================================


-- ── Enum types (MySQL ENUM → PostgreSQL native enums) ────────────────
-- Each one is created inside a DO block so re-running the script never
-- fails with "type already exists".

DO $$ BEGIN
  CREATE TYPE admin_role AS ENUM ('owner','manager','support');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE coupon_type AS ENUM ('percent','fixed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE coupon_scope AS ENUM ('all','category','product');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE order_status AS ENUM ('pending','processing','shipped','delivered','cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE payment_status AS ENUM ('unpaid','paid','refunded','failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE media_kind AS ENUM ('image','video','document');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE campaign_status AS ENUM ('draft','sending','sent','cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE chat_sender AS ENUM ('user','admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE project_status AS ENUM ('planning','in-progress','review','done');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE project_priority AS ENUM ('low','medium','high','urgent');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE loyalty_tier AS ENUM ('member','silver','gold','platinum');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;


-- ── Settings (key/value, e.g. siteName, announcement bar, currency) ────
CREATE TABLE IF NOT EXISTS settings (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  skey        VARCHAR(64)  NOT NULL,
  svalue      JSONB        NOT NULL,
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT uq_settings_skey UNIQUE (skey)
);

-- ── Admin users (backend login gate) ───────────────────────────────────
-- password_hash: use a bcrypt hash; NEVER store plaintext passwords.
CREATE TABLE IF NOT EXISTS admin_users (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          VARCHAR(120)     NOT NULL,
  email         VARCHAR(190)     NOT NULL,
  password_hash VARCHAR(255)     NOT NULL,
  role          admin_role       NOT NULL DEFAULT 'manager',
  is_active     BOOLEAN          NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ      NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  CONSTRAINT uq_admin_email UNIQUE (email)
);
COMMENT ON COLUMN admin_users.password_hash IS 'use a bcrypt hash; NEVER store plaintext passwords';

-- ── Categories ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS categories (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       VARCHAR(80)  NOT NULL,
  slug       VARCHAR(100) NOT NULL,
  sort_order SMALLINT     NOT NULL DEFAULT 0,
  CONSTRAINT uq_category_slug UNIQUE (slug)
);

-- ── Products ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS products (
  id             VARCHAR(40)   NOT NULL PRIMARY KEY,
  name           VARCHAR(200)  NOT NULL,
  slug           VARCHAR(220),
  sku            VARCHAR(80),
  category_id    BIGINT,
  description    TEXT,
  ingredients    JSONB,
  price          DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  compare_price  DECIMAL(10,2),
  cost           DECIMAL(10,2),
  stock          INTEGER       NOT NULL DEFAULT 0,
  tag            VARCHAR(60),
  badge          VARCHAR(60),
  rating         DECIMAL(2,1)  NOT NULL DEFAULT 0.0,
  review_count   INTEGER       NOT NULL DEFAULT 0,
  is_featured    BOOLEAN       NOT NULL DEFAULT FALSE,
  is_active      BOOLEAN       NOT NULL DEFAULT TRUE,
  weight_g       INTEGER,
  extra          JSONB,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT uq_product_sku UNIQUE (sku),
  CONSTRAINT fk_product_category FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_product_category ON products (category_id);
CREATE INDEX IF NOT EXISTS idx_product_active ON products (is_active);
COMMENT ON COLUMN products.id IS 'stable id, e.g. p1';
COMMENT ON COLUMN products.ingredients IS 'array of ingredient names';
COMMENT ON COLUMN products.compare_price IS 'was price for sale badge';
COMMENT ON COLUMN products.tag IS 'Best Seller / New / Popular';
COMMENT ON COLUMN products.extra IS 'bundle contents, custom fields';

-- ── Product images ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS product_images (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id   VARCHAR(40)   NOT NULL,
  url          VARCHAR(1024) NOT NULL,
  alt          VARCHAR(255),
  position     SMALLINT      NOT NULL DEFAULT 0,
  is_primary   BOOLEAN       NOT NULL DEFAULT FALSE,
  CONSTRAINT fk_pimg_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pimg_product ON product_images (product_id, position);

-- ── Coupons ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS coupons (
  id              VARCHAR(40)   NOT NULL PRIMARY KEY,
  code            VARCHAR(40)   NOT NULL,
  type            coupon_type   NOT NULL DEFAULT 'percent',
  value           DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  min_subtotal    DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  max_discount    DECIMAL(10,2),
  applies_to      coupon_scope  NOT NULL DEFAULT 'all',
  applies_to_id   BIGINT,
  usage_limit     INTEGER,
  usage_count     INTEGER       NOT NULL DEFAULT 0,
  valid_from      DATE,
  valid_until     DATE,
  is_active       BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT uq_coupon_code UNIQUE (code)
);
COMMENT ON COLUMN coupons.id IS 'stable coupon id';
COMMENT ON COLUMN coupons.applies_to_id IS 'category or product id when scoped';
COMMENT ON COLUMN coupons.usage_limit IS 'NULL = unlimited';

-- ── Customers (derived from order delivery details) ────────────────────
CREATE TABLE IF NOT EXISTS customers (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email          VARCHAR(190)  NOT NULL,
  name           VARCHAR(160),
  phone          VARCHAR(40),
  address        JSONB,
  total_spend    DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  order_count    INTEGER       NOT NULL DEFAULT 0,
  last_order_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT uq_customer_email UNIQUE (email)
);
CREATE INDEX IF NOT EXISTS idx_customer_last_order ON customers (last_order_at);
COMMENT ON COLUMN customers.address IS 'last used delivery address';

-- ── Orders ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS orders (
  id                VARCHAR(40)    NOT NULL PRIMARY KEY,
  customer_id       BIGINT,
  tracking_number   VARCHAR(40)    NOT NULL,
  status            order_status   NOT NULL DEFAULT 'pending',
  payment_status    payment_status NOT NULL DEFAULT 'unpaid',
  payment_channel   VARCHAR(40),
  payment_reference VARCHAR(120),
  subtotal          DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  shipping          DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  discount          DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  total             DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  currency          CHAR(3)        NOT NULL DEFAULT 'GHS',
  coupon_id         VARCHAR(40),
  points_used       INTEGER,
  delivery          JSONB          NOT NULL,
  payment           JSONB,
  customer_note     TEXT,
  created_at        TIMESTAMPTZ    NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ    NOT NULL DEFAULT now(),
  CONSTRAINT uq_order_tracking UNIQUE (tracking_number),
  CONSTRAINT fk_order_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
  CONSTRAINT fk_order_coupon   FOREIGN KEY (coupon_id)   REFERENCES coupons (id)    ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_order_customer ON orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_order_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_order_created ON orders (created_at);
COMMENT ON COLUMN orders.id IS 'e.g. ORD-000001';
COMMENT ON COLUMN orders.tracking_number IS 'e.g. VIVI-XXXX-XXXX';
COMMENT ON COLUMN orders.payment_channel IS 'card / mobile_money / bank';
COMMENT ON COLUMN orders.delivery IS 'name/email/phone/address from checkout';
COMMENT ON COLUMN orders.payment IS 'paystack verification payload';

-- ── Order line items (normalised) ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS order_items (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    VARCHAR(40)    NOT NULL,
  product_id  VARCHAR(40),
  name        VARCHAR(200)   NOT NULL,
  price       DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  qty         INTEGER        NOT NULL DEFAULT 1,
  line_total  DECIMAL(10,2)  NOT NULL DEFAULT 0.00,
  options     JSONB,
  CONSTRAINT fk_oi_order   FOREIGN KEY (order_id)   REFERENCES orders (id)  ON DELETE CASCADE,
  CONSTRAINT fk_oi_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_oi_order ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_oi_product ON order_items (product_id);
COMMENT ON COLUMN order_items.name IS 'product name snapshot at purchase time';
COMMENT ON COLUMN order_items.options IS 'size/variant choices';

-- ── Subscribers ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscribers (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       VARCHAR(190) NOT NULL,
  source      VARCHAR(60),
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  joined_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT uq_subscriber_email UNIQUE (email)
);
COMMENT ON COLUMN subscribers.source IS 'footer / popup / checkout';

-- ── Back-in-stock waitlist ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notify_requests (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id   VARCHAR(40)  NOT NULL,
  email        VARCHAR(190) NOT NULL,
  notified     BOOLEAN      NOT NULL DEFAULT FALSE,
  requested_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  notified_at  TIMESTAMPTZ,
  CONSTRAINT uq_notify UNIQUE (product_id, email),
  CONSTRAINT fk_notify_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);

-- ── Product reviews ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reviews (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id   VARCHAR(40) NOT NULL,
  customer_id  BIGINT,
  name         VARCHAR(160),
  rating       SMALLINT    NOT NULL DEFAULT 5 CHECK (rating BETWEEN 1 AND 5),
  title        VARCHAR(200),
  text         TEXT        NOT NULL,
  approved     BOOLEAN     NOT NULL DEFAULT FALSE,
  verified     BOOLEAN     NOT NULL DEFAULT FALSE,
  helpful      INTEGER     NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_review_product  FOREIGN KEY (product_id)  REFERENCES products (id)  ON DELETE CASCADE,
  CONSTRAINT fk_review_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_review_product ON reviews (product_id, approved);
CREATE INDEX IF NOT EXISTS idx_review_customer ON reviews (customer_id);
COMMENT ON COLUMN reviews.name IS 'display name';
COMMENT ON COLUMN reviews.approved IS 'admin moderation flag';
COMMENT ON COLUMN reviews.verified IS 'email confirmed / bought';

-- ── Content pages (about/FAQ/privacy…) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS content_pages (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug             VARCHAR(120)  NOT NULL,
  title            VARCHAR(200),
  body             TEXT,
  meta_title       VARCHAR(200),
  meta_description VARCHAR(300),
  is_published     BOOLEAN       NOT NULL DEFAULT TRUE,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT uq_content_slug UNIQUE (slug)
);

-- ── Media library (uploads) ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS media (
  id          VARCHAR(40)   NOT NULL PRIMARY KEY,
  filename    VARCHAR(255)  NOT NULL,
  url         VARCHAR(1024) NOT NULL,
  kind        media_kind    NOT NULL DEFAULT 'image',
  mime        VARCHAR(100),
  size_bytes  BIGINT,
  width       SMALLINT,
  height      SMALLINT,
  alt         VARCHAR(255),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
COMMENT ON COLUMN media.id IS 'stable media id';

-- ── Email campaigns ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS campaigns (
  id          VARCHAR(40)     NOT NULL PRIMARY KEY,
  name        VARCHAR(200)    NOT NULL,
  subject     VARCHAR(200)    NOT NULL,
  body        TEXT            NOT NULL,
  status      campaign_status NOT NULL DEFAULT 'draft',
  audience    VARCHAR(60),
  recipients  JSONB,
  sent_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ     NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_campaign_status ON campaigns (status);
COMMENT ON COLUMN campaigns.id IS 'stable campaign id';
COMMENT ON COLUMN campaigns.audience IS 'all / subscribers / segment name';
COMMENT ON COLUMN campaigns.recipients IS 'email list snapshot when sent';

-- ── Customer-support chat ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chat_conversations (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_email  VARCHAR(190) NOT NULL,
  customer_name   VARCHAR(160),
  last_message_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_convo ON chat_conversations (customer_email);
CREATE INDEX IF NOT EXISTS idx_chat_convo_last ON chat_conversations (last_message_at);

CREATE TABLE IF NOT EXISTS chat_messages (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id  BIGINT       NOT NULL,
  sender           chat_sender  NOT NULL DEFAULT 'user',
  text             TEXT         NOT NULL,
  read_by_admin    BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT fk_chat_msg_convo FOREIGN KEY (conversation_id) REFERENCES chat_conversations (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chat_msg_convo ON chat_messages (conversation_id, id);

-- ── Projects (project manager) ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS projects (
  id          VARCHAR(40)       NOT NULL PRIMARY KEY,
  title       VARCHAR(200)      NOT NULL,
  description TEXT,
  status      project_status    NOT NULL DEFAULT 'planning',
  priority    project_priority  NOT NULL DEFAULT 'medium',
  owner       VARCHAR(120),
  deadline    DATE,
  created_at  TIMESTAMPTZ       NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ       NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_status ON projects (status);
CREATE INDEX IF NOT EXISTS idx_project_deadline ON projects (deadline);
COMMENT ON COLUMN projects.id IS 'e.g. PRJ-XXXXX';

CREATE TABLE IF NOT EXISTS project_tasks (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  VARCHAR(40)  NOT NULL,
  text        VARCHAR(500) NOT NULL,
  is_done     BOOLEAN      NOT NULL DEFAULT FALSE,
  position    SMALLINT     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT fk_ptask_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ptask_project ON project_tasks (project_id, position);

-- ── Loyalty (points + referrals) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS loyalty_members (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id    BIGINT       NOT NULL,
  points         INTEGER      NOT NULL DEFAULT 0,
  tier           loyalty_tier NOT NULL DEFAULT 'member',
  referral_code  VARCHAR(40)  NOT NULL,
  referred_by    VARCHAR(40),
  joined_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT uq_loyalty_customer UNIQUE (customer_id),
  CONSTRAINT uq_loyalty_referral UNIQUE (referral_code),
  CONSTRAINT fk_loyalty_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS loyalty_transactions (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  member_id      BIGINT       NOT NULL,
  points_change  INTEGER      NOT NULL,
  reason         VARCHAR(120) NOT NULL,
  reference      VARCHAR(120),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT fk_loyalty_tx_member FOREIGN KEY (member_id) REFERENCES loyalty_members (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_loyalty_tx_member ON loyalty_transactions (member_id, id);
COMMENT ON COLUMN loyalty_transactions.points_change IS 'negative = spend';
COMMENT ON COLUMN loyalty_transactions.reason IS 'order / referral / redemption';
COMMENT ON COLUMN loyalty_transactions.reference IS 'order id etc.';

-- ── Abandoned carts ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS abandoned_carts (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         VARCHAR(190) NOT NULL,
  name          VARCHAR(160),
  items         JSONB        NOT NULL,
  total         DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  dismissed     BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_abandoned_email ON abandoned_carts (email, dismissed);
CREATE INDEX IF NOT EXISTS idx_abandoned_created ON abandoned_carts (created_at);
COMMENT ON COLUMN abandoned_carts.items IS 'cart snapshot';


-- ── Auto-update "updated_at" on row change (was ON UPDATE CURRENT_TIMESTAMP) ──
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_settings_updated_at ON settings;
CREATE TRIGGER trg_settings_updated_at
  BEFORE UPDATE ON settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_products_updated_at ON products;
CREATE TRIGGER trg_products_updated_at
  BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_orders_updated_at ON orders;
CREATE TRIGGER trg_orders_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_content_pages_updated_at ON content_pages;
CREATE TRIGGER trg_content_pages_updated_at
  BEFORE UPDATE ON content_pages
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_projects_updated_at ON projects;
CREATE TRIGGER trg_projects_updated_at
  BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_abandoned_carts_updated_at ON abandoned_carts;
CREATE TRIGGER trg_abandoned_carts_updated_at
  BEFORE UPDATE ON abandoned_carts
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


-- =====================================================================
--  SEED DATA (production-ready safe, non-destructive)
-- =====================================================================
-- MySQL's "ON DUPLICATE KEY UPDATE" only set a column to its own value
-- (a no-op), so the PostgreSQL equivalent here is DO NOTHING.

INSERT INTO settings (skey, svalue) VALUES
  ('general',   jsonb_build_object('siteName','VIVISKINCARE','slogan','Pure Ingredients. Real Results.','email','jenocks100@gmail.com')),
  ('currency',  jsonb_build_object('code','GHS','symbol','₵')),
  ('paystack',  jsonb_build_object('configured',false))
ON CONFLICT (skey) DO NOTHING;

-- Admin login mirror: admin@viviskincare.com / admin123 (bcrypt hash below
-- is a placeholder — replace with a real bcrypt hash before going live).
INSERT INTO admin_users (name, email, password_hash, role) VALUES
  ('Store Owner', 'admin@viviskincare.com', '<replace-with-bcrypt-hash-of-admin123>', 'owner')
ON CONFLICT (email) DO NOTHING;

INSERT INTO categories (name, slug, sort_order) VALUES
  ('Cleansers',   'cleansers',   1),
  ('Serums',      'serums',      2),
  ('Moisturizers','moisturizers',3),
  ('Masks',       'masks',       4),
  ('Face Oils',   'face-oils',   5),
  ('Sets',        'sets',        6)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO products (id, name, sku, category_id, description, price, stock, tag, is_active)
SELECT 'p1','Gentle Renewal Cleanser','VIVI-CLN-001', c.id,
       'A pH-balanced gel cleanser with chamomile and green tea.', 34.00, 150, 'Best Seller', TRUE
FROM categories c WHERE c.slug = 'cleansers'
ON CONFLICT DO NOTHING;


-- =====================================================================
--  VERIFY (run these after the script above succeeds)
-- =====================================================================

-- 0) Every table this schema creates should be listed here:
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'settings','admin_users','categories','products','product_images',
    'coupons','customers','orders','order_items','subscribers',
    'notify_requests','reviews','content_pages','media','campaigns',
    'chat_conversations','chat_messages','projects','project_tasks',
    'loyalty_members','loyalty_transactions','abandoned_carts')
ORDER BY table_name;

-- 1) Seed data landed:
SELECT 'categories' AS thing, count(*) FROM categories
UNION ALL SELECT 'settings', count(*) FROM settings
UNION ALL SELECT 'admin_users', count(*) FROM admin_users
UNION ALL SELECT 'products', count(*) FROM products;
