'use strict';
/**
 * VIVISKINCARE — Supabase configuration (single source of truth)
 *
 * Every server-side entry point reads its credentials from here: the
 * Express app, `seed-supabase.js`, `set-admin-pin.js` and
 * `set-supabase-key.js` all used to carry their own copy of the loader,
 * which meant a host added to one was invisible to the others. There is
 * now exactly one.
 *
 * Two ways to reach Postgres, in preference order:
 *
 *   1. direct   db.<ref>.supabase.co:5432, user `postgres`
 *                Supabase publishes this host as an IPv6-only DNS record.
 *                On an IPv4-only network getaddrinfo() filters the AAAA
 *                out and the connection fails with ENOTFOUND — no password
 *                can fix that.
 *
 *   2. pooler   aws-0-<region>.pooler.supabase.com:5432 (session mode),
 *                user `postgres.<ref>`
 *                Fronted by IPv4, so it works from an IPv4-only network.
 *                The username MUST carry the project ref: Supavisor
 *                resolves the tenant from it, and a bare `postgres` is
 *                rejected with "no tenant identifier provided".
 *
 * A third route, the REST API, is handled in `supabase-rest.js` and needs
 * a service-role key rather than a database password.
 *
 * Credentials come from `supabase-config.json` (gitignored, never served
 * over HTTP) or from environment variables. None of them ever reaches a
 * browser.
 */

const fs = require('fs');
const path = require('path');

const SITE_DIR = __dirname;
const CONFIG_FILE = path.join(SITE_DIR, 'supabase-config.json');

// "[YOUR_PASSWORD]" and friends are template values, not credentials —
// treat them as "not configured" instead of hammering Postgres with a
// password that can never work.
function isPlaceholderSecret(v) {
  const s = String(v == null ? '' : v).trim();
  return !s || /^\[.*\]$/.test(s) || /^your[-_ ].*/i.test(s);
}

// postgres://user:password@host:port/database
function parseConnectionUrl(value, fallbackUser) {
  try {
    const u = new URL(String(value).trim());
    return {
      host: u.hostname,
      port: u.port ? Number(u.port) : 5432,
      database: (u.pathname || '/postgres').replace(/^\//, '') || 'postgres',
      user: decodeURIComponent(u.username || fallbackUser || 'postgres'),
      password: decodeURIComponent(u.password || ''),
      ssl: true
    };
  } catch (e) {
    return null;
  }
}

function readConfigFile() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {
    console.error('Could not read supabase-config.json:', e.message);
  }
  return {};
}

function loadConfig() {
  const parsed = readConfigFile();
  const base = {
    projectUrl: '',
    publishableKey: '',
    serviceKey: '',
    storageBucket: '',
    databaseUrl: '',
    db: null,
    pooler: null,
    dbPasswordPlaceholder: false,
    poolerPasswordPlaceholder: false
  };

  if (parsed.projectUrl) base.projectUrl = parsed.projectUrl;
  if (parsed.publishableKey) base.publishableKey = parsed.publishableKey;
  if (parsed.serviceKey) base.serviceKey = parsed.serviceKey;
  if (parsed.storageBucket) base.storageBucket = parsed.storageBucket;

  // A single connection string (DATABASE_URL / DATABASE_POOLER_URL) pasted
  // from the Supabase Dashboard → Database → Connection string. Parsed into
  // the `db` profile so the same code path is used whether it came from the
  // config file or an env var.
  if (parsed.databaseUrl) {
    const parsedUrl = parseConnectionUrl(parsed.databaseUrl, 'postgres');
    if (parsedUrl) base.db = parsedUrl;
    else console.error('Could not parse databaseUrl from supabase-config.json.');
  }

  if (parsed.db && parsed.db.host) {
    if (isPlaceholderSecret(parsed.db.password)) base.dbPasswordPlaceholder = true;
    else base.db = Object.assign({}, parsed.db);
  }
  if (parsed.pooler && parsed.pooler.host) {
    if (isPlaceholderSecret(parsed.pooler.password)) base.poolerPasswordPlaceholder = true;
    else base.pooler = Object.assign({}, parsed.pooler);
  }

  // The pooler authenticates as the same project role as the direct
  // connection, so one password covers both. Fall back to it so the
  // project password only has to be supplied once.
  if (!base.pooler && base.db) {
    base.pooler = Object.assign({}, base.db);
  }
  if (base.pooler && isPlaceholderSecret(base.pooler.password)) {
    base.pooler = null;
    base.poolerPasswordPlaceholder = true;
  }

  // Server-side env overrides — the service-role key NEVER reaches a browser.
  if (process.env.SUPABASE_PROJECT_URL) base.projectUrl = process.env.SUPABASE_PROJECT_URL.trim();
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) base.serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (process.env.SUPABASE_STORAGE_BUCKET) base.storageBucket = process.env.SUPABASE_STORAGE_BUCKET;

  if (process.env.DATABASE_URL) {
    const parsedUrl = parseConnectionUrl(process.env.DATABASE_URL, 'postgres');
    if (parsedUrl) base.db = parsedUrl;
    else console.error('Could not parse DATABASE_URL.');
  }
  if (process.env.DATABASE_POOLER_URL) {
    const parsedUrl = parseConnectionUrl(process.env.DATABASE_POOLER_URL, 'postgres');
    if (parsedUrl) base.pooler = parsedUrl;
    else console.error('Could not parse DATABASE_POOLER_URL.');
  }

  // Individual pooler overrides — handy on hosts where only the host name
  // differs from the config file.
  if (process.env.SUPABASE_POOLER_HOST) {
    base.pooler = Object.assign({}, base.pooler || {}, {
      host: process.env.SUPABASE_POOLER_HOST.trim(),
      port: parseInt(process.env.SUPABASE_POOLER_PORT, 10) || (base.pooler && base.pooler.port) || 5432,
      database: process.env.SUPABASE_POOLER_DATABASE || (base.pooler && base.pooler.database) || 'postgres',
      user: process.env.SUPABASE_POOLER_USER || (base.pooler && base.pooler.user) || 'postgres',
      password: process.env.SUPABASE_POOLER_PASSWORD || (base.pooler && base.pooler.password) || '',
      ssl: base.pooler && base.pooler.ssl !== undefined ? base.pooler.ssl : true
    });
  }

  if (base.db && isPlaceholderSecret(base.db.password)) {
    base.db = null;
    base.dbPasswordPlaceholder = true;
  }
  if (base.pooler && isPlaceholderSecret(base.pooler.password)) {
    base.pooler = null;
    base.poolerPasswordPlaceholder = true;
  }

  return base;
}

// The Postgres profiles worth trying, in preference order. A profile is
// only listed when it has a real host AND a real password.
function connectionProfiles(cfg) {
  const profiles = [];
  if (cfg && cfg.db && cfg.db.host && !isPlaceholderSecret(cfg.db.password)) {
    profiles.push({
      name: 'supabase-postgres',
      host: cfg.db.host,
      port: Number(cfg.db.port) || 5432,
      database: cfg.db.database || 'postgres',
      user: cfg.db.user || 'postgres',
      password: cfg.db.password,
      ssl: cfg.db.ssl === false ? false : { rejectUnauthorized: false }
    });
  }
  if (cfg && cfg.pooler && cfg.pooler.host && !isPlaceholderSecret(cfg.pooler.password)) {
    profiles.push({
      name: 'supabase-pooler',
      host: cfg.pooler.host,
      port: Number(cfg.pooler.port) || 5432,
      database: cfg.pooler.database || 'postgres',
      user: cfg.pooler.user || 'postgres',
      password: cfg.pooler.password,
      ssl: cfg.pooler.ssl === false ? false : { rejectUnauthorized: false }
    });
  }
  return profiles;
}

// Writes the pooler block into supabase-config.json, keeping the rest of
// the file intact. Used by the setup helper.
function savePoolerSettings(pooler) {
  const parsed = readConfigFile();
  parsed.pooler = Object.assign({}, parsed.pooler || {}, pooler);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(parsed, null, 2), 'utf8');
  return parsed;
}

module.exports = {
  SITE_DIR,
  CONFIG_FILE,
  loadConfig,
  connectionProfiles,
  savePoolerSettings,
  isPlaceholderSecret,
  parseConnectionUrl
};
