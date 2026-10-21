/**
 * VIVISKINCARE — one-time Supabase seed / push utility
 *
 * Force-uploads the current local store (data/db.json) into the
 * viviskincare_state row in Supabase Postgres. Use this to push all
 * offline/humanized data up once Supabase is reachable again, without
 * waiting for the app's boot-time "newer wins" merge.
 *
 * Usage:
 *   npm run seed:supabase
 *
 * Config comes from the same places as the app: supabase-config.json
 * (db block) or a DATABASE_URL environment variable.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const SITE_DIR = __dirname;
const DB_FILE = path.join(SITE_DIR, 'data', 'db.json');
const CONFIG_FILE = path.join(SITE_DIR, 'supabase-config.json');

function loadConfig() {
  const base = { db: null };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (parsed.db && parsed.db.host) base.db = parsed.db;
    }
  } catch (e) {
    console.error('Could not read supabase-config.json:', e.message);
  }
  if (process.env.DATABASE_URL) {
    try {
      const u = new URL(process.env.DATABASE_URL);
      base.db = {
        host: u.hostname,
        port: u.port ? Number(u.port) : 5432,
        database: (u.pathname || '/postgres').replace(/^\//, ''),
        user: decodeURIComponent(u.username || 'postgres'),
        password: decodeURIComponent(u.password || ''),
        ssl: true
      };
    } catch (e) {
      console.error('Could not parse DATABASE_URL:', e.message);
    }
  }
  return base;
}

function isPlaceholderSecret(v) {
  const s = String(v == null ? '' : v).trim();
  return !s || /^\[.*\]$/.test(s) || /^your[-_ ].*/i.test(s);
}

(async () => {
  const cfg = loadConfig().db;
  if (!cfg || !cfg.host || !cfg.user || isPlaceholderSecret(cfg.password)) {
    console.error('No usable Supabase db config found. Put the real database password in supabase-config.json (db.password) —'
      + ' the [YOUR_PASSWORD] placeholder is not a credential — or set DATABASE_URL.');
    process.exit(1);
  }
  if (!fs.existsSync(DB_FILE)) {
    console.error('No data/db.json found to push. Run the server once so it creates one.');
    process.exit(1);
  }

  let store;
  try {
    store = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error('data/db.json is not valid JSON:', e.message);
    process.exit(1);
  }

  const client = new Client({
    host: cfg.host,
    port: Number(cfg.port) || 5432,
    database: cfg.database || 'postgres',
    user: cfg.user,
    password: cfg.password,
    ssl: cfg.ssl === false ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000
  });

  client.on('error', () => {});
  try {
    await client.connect();
    console.log('Connected to Supabase (' + cfg.host + ')');
    await client.query(
      `CREATE TABLE IF NOT EXISTS public.viviskincare_state (
         id         SMALLINT PRIMARY KEY,
         db         JSONB NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`
    );
    store.updatedAt = store.updatedAt || new Date().toISOString();
    await client.query(
      `INSERT INTO public.viviskincare_state (id, db, updated_at)
       VALUES (1, $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET db = EXCLUDED.db, updated_at = now()`,
      [store]
    );
    const counts = {
      products: (store.products || []).length,
      orders: (store.orders || []).length,
      subscribers: (store.subscribers || []).length,
      reviews: (store.reviews || []).length,
      coupons: (store.coupons || []).length,
      projects: (store.projects || []).length,
      media: (store.media || []).length
    };
    console.log('Pushed data/db.json (' + Object.values(counts).reduce((a, b) => a + b, 0) + ' records) to viviskincare_state.');
    console.log('  ' + JSON.stringify(counts));
    console.log('  updatedAt: ' + store.updatedAt);
    await client.end();
    process.exit(0);
  } catch (e) {
    console.error('Seed failed:', e.message);
    try { await client.end(); } catch (_) {}
    process.exit(1);
  }
})();