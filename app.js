/**
 * VIVISKINCARE — Node/Express backend
 *
 * Serves the static site AND provides a REST API with server-side
 * persistence. All site data (products, orders, subscribers, content,
 * projects, ...) is persisted to Supabase Postgres (configured in
 * supabase-config.json) with a local data/db.json mirror as an offline
 * fallback, so nothing is lost when a browser clears its localStorage.
 *
 * PAYMENTS (optional):
 *  - Edit paystack-config.json with your Paystack keys, or set env vars:
 *    PAYSTACK_PUBLIC_KEY, PAYSTACK_SECRET_KEY, PAYSTACK_CURRENCY
 *  - The public key is served to the browser to open the Paystack popup.
 *  - The secret key NEVER leaves this server — it is only used to verify
 *    transactions before an order is recorded as paid.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const {
  validPinFormat, hashPin, verifyPin,
  createSessionToken, verifySessionToken, parseCookies,
  BruteRateLimiter
} = require('./admin-auth-lib');
const { createRestTransport } = require('./supabase-rest');
const { createPostgresTransport } = require('./supabase-postgres');
const { loadConfig: loadSupabaseConfig, connectionProfiles } = require('./supabase-config');
const {
  emptyDB, hydrateDB, sharedKeys, sharedView, keyOf, MERGE_BY, mergeCollections,
  applyDeletions, enforceTombstones, mergeInto, unionStores,
  recordCounts, describeCounts
} = require('./store-merge');
const emailer = require('./email');
// Ignore bogus PORT values like "0" or "abc" (a stray env PORT=0 would otherwise
// bind a random port and log unusable URLs) — fall back to 8080.
const parsedPort = parseInt(process.env.PORT, 10);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 8080;
const SITE_DIR = __dirname;
const DATA_DIR = path.join(SITE_DIR, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const CONFIG_FILE = path.join(SITE_DIR, 'paystack-config.json');
const SUPABASE_CONFIG_FILE = path.join(SITE_DIR, 'supabase-config.json');

const app = express();
app.set('trust proxy', 1); // correct req.ip / secure-cookie detection behind a proxy
app.use(express.json({ limit: '40mb' }));

// ── Persistent store ────────────────────────────────────────────────────
// The shape of a store document and the rules for combining two of them
// live in store-merge.js, shared with the manual scripts.

function readFileDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (db && typeof db === 'object') return db;
    }
  } catch (e) {
    console.error('Could not read data/db.json:', e.message);
  }
  return null;
}

// Write the local cache. Atomic: the document goes to a temp file and is
// then renamed over the target, so a crash mid-write can never leave a
// truncated cache behind. (The cache is now only a fallback — Supabase
// holds the real store — but a corrupt cache would still be read back on
// the next boot.)
function writeFileDB(db) {
  const tmp = DB_FILE + '.tmp';
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
    return true;
  } catch (e) {
    console.error('Could not write data/db.json:', e.message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    return false;
  }
}

// A one-line summary of what a store document holds — used in the boot
// log and the health endpoint (see store-merge.js).

// ── Supabase configuration ──────────────────────────────────────────────
// Credentials live in supabase-config.json (gitignored, never served over
// HTTP) or in environment variables. The loader is shared with the
// manual scripts so a host added to one place is seen by all of them —
// see supabase-config.js.
const SUPABASE_CONFIG = loadSupabaseConfig();

const supabaseAuth = (
  SUPABASE_CONFIG.projectUrl &&
  SUPABASE_CONFIG.publishableKey
)
  ? createClient(
      SUPABASE_CONFIG.projectUrl,
      SUPABASE_CONFIG.publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false
        }
      }
    )
  : null;
const store = {
  transport: null,   // active transport: 'supabase-postgres' | 'supabase-pooler' | 'supabase-rest'
  transports: [],    // candidates, in preference order
  healthy: false,
  degraded: false,   // true when the store is being served from the local cache
  lastAttemptAt: 0,
  queue: Promise.resolve()
};

// ── Supabase transports ─────────────────────────────────────────────────
// The store can be persisted over three channels, tried in this order:
//
//   supabase-postgres  db.<ref>.supabase.co:5432, user `postgres`
//                      Supabase publishes the database host as an
//                      IPv6-only DNS record, so on an IPv4-only machine
//                      getaddrinfo() filters the AAAA out and the
//                      connection fails with ENOTFOUND — the TCP route is
//                      impossible there no matter how correct the password
//                      is.
//
//   supabase-pooler    aws-0-<region>.pooler.supabase.com:5432 (session
//                      mode), user `postgres.<ref>`. Fronted by IPv4, so it
//                      works from an IPv4-only network. The username must
//                      carry the project ref — Supavisor resolves the
//                      tenant from it.
//
//   supabase-rest      <ref>.supabase.co/rest/v1 (PostgREST). Also IPv4.
//
// Every channel needs a credential the server holds and the browser never
// sees: the database password for the two Postgres routes, a service-role
// key for REST — which bypasses RLS exactly like the postgres superuser
// the direct connection used, so the store (orders, customer e-mails)
// stays private.
const restTransport = createRestTransport(SUPABASE_CONFIG);

function buildTransports() {
  const list = [];
  connectionProfiles(SUPABASE_CONFIG).forEach((profile) => {
    const t = createPostgresTransport(profile);
    if (t) list.push(t);
  });
  if (restTransport.configured) list.push(restTransport);
  return list;
}
store.transports = buildTransports();

function supabaseConfigured() {
  return store.transports.length > 0;
}

// Lightweight health probe. At most one (re)connect attempt every 15 s so
// an unreachable Supabase project can never stall request handling. When
// the active transport fails the remaining ones are tried, so a network
// that cannot reach Postgres can still reach the REST API.
async function probeSupabase() {
  if (store.healthy && store.transport) return true;
  const now = Date.now();
  if (store.lastAttemptAt && now - store.lastAttemptAt < 15000) return false;
  store.lastAttemptAt = now;
  const order = store.transport
    ? [store.transport].concat(store.transports.filter((t) => t !== store.transport))
    : store.transports;
  for (const t of order) {
    try {
      await t.probe();
      if (t !== store.transport) console.log('  Supabase:  switched to the ' + t.name + ' transport');
      store.transport = t;
      store.healthy = true;
      return true;
    } catch (e) {
      console.error('Supabase ' + t.name + ' connection failed:', e.message);
    }
  }
  store.transport = null;
  store.healthy = false;
  return false;
}

// Persist the store to Supabase.
//
// The write is a READ-MODIFY-WRITE union, not a blind full-document
// upsert: the row is re-read and unioned with the incoming store before
// it is written. That is what makes "Supabase is the database" safe — the
// row is always a superset of everything ever pushed, so a save can never
// shrink what is already stored there. A record disappears only through an
// explicit tombstone (a deliberate delete in the admin panel).
//
// The union is done here rather than inside each transport so it applies
// identically to the Postgres, pooler and REST routes.
function persistSupabase(db) {
  if (!store.transport) return Promise.reject(new Error('no active Supabase transport'));
  return (async () => {
    let outgoing = db;
    try {
      const remote = await store.transport.loadState();
      if (remote && remote.db) outgoing = unionStores(remote.db, db);
    } catch (e) {
      // The pre-read failed but the write may still work — proceed with
      // what we have rather than losing the save.
      console.error('Could not read the Supabase store before saving:', e.message);
    }
    await store.transport.saveState(outgoing);
    return outgoing;
  })();
}

// Adopt a merged document into the live store without replacing the
// object identity (other code holds a reference to STORE).
function adoptStore(merged) {
  if (!merged || merged === STORE) return;
  sharedKeys().forEach(k => {
    if (merged[k] !== undefined) STORE[k] = merged[k];
  });
  if (merged.deletions) STORE.deletions = merged.deletions;
  // The "notified" map is merged IN PLACE, never replaced. A send that is
  // still in flight holds a reference to this object, and swapping it out
  // would drop the marker it writes — which would make the same e-mail go
  // out twice.
  if (merged.notified) {
    const live = notifiedState();
    Object.keys(merged.notified).forEach((k) => {
      if (!live[k]) live[k] = merged.notified[k];
    });
  }
}

// Save the store.
//
// Supabase is the database; data/db.json is a local cache that keeps the
// site usable while Supabase is unreachable. The Supabase write happens
// FIRST and the cache is refreshed afterwards, so the cache never becomes
// the authoritative copy.
//
// Writes are queued in order so two quick saves can never reorder
// (orders, subscribers, etc.). Returns { local, supabase } so callers can
// distinguish "written to the local cache" from "written to Supabase" —
// never silently claim success.
function saveDB(db) {
  db.updatedAt = new Date().toISOString();
  if (!supabaseConfigured()) {
    const local = writeFileDB(db);
    return Promise.resolve({ local, supabase: 'not-configured' });
  }
  store.queue = store.queue.then(async () => {
    if (!(await probeSupabase())) {
      // Supabase is unreachable — keep serving from the cache and retry
      // on the next save. Nothing is lost: the next boot unions the cache
      // back into Supabase.
      store.degraded = true;
      const local = writeFileDB(db);
      return { local, supabase: 'down' };
    }
    const merged = await persistSupabase(db);
    if (merged) adoptStore(merged);
    store.healthy = true;
    store.degraded = false;
    const local = writeFileDB(STORE);
    return { local, supabase: 'up' };
  }).catch((err) => {
    store.healthy = false;
    store.degraded = true;
    console.error('Could not save to Supabase:', err.message);
    const local = writeFileDB(db);
    return { local, supabase: 'down' };
  });
  return store.queue;
}

let STORE = null;

// Load the store at boot.
//
// Supabase is the database and data/db.json is a local cache. They are
// UNIONED rather than one replacing the other, so neither side can lose
// records: a product edited in the browser while Supabase was down is
// still there after the restart, and a product added in the admin panel
// is still there even if the local cache is stale.
//
// The old code picked a winner by timestamp. That was not safe: a missing
// or corrupt data/db.json hydrated to an EMPTY store stamped with the
// current time, which looked newer than everything and was pushed over
// the Supabase row — wiping it. An absent cache now means "no local
// copy", never "an empty store that beats the database".
async function initStore() {
  const localDoc = readFileDB();   // null when absent or unreadable
  let remoteDoc = null;

  if (supabaseConfigured() && await probeSupabase()) {
    try {
      const remote = await store.transport.loadState();
      if (remote && remote.db) remoteDoc = remote.db;
    } catch (e) {
      store.healthy = false;
      console.error('Could not initialise the Supabase store:', e.message);
    }
  }

  if (!remoteDoc && !localDoc) {
    STORE = hydrateDB(null);
    writeFileDB(STORE);
    console.log('  Store:    empty — no Supabase row and no local cache yet');
    return;
  }

  if (remoteDoc && localDoc) {
    STORE = unionStores(remoteDoc, localDoc);
    console.log('  Store:    Supabase + local cache merged (' + describeCounts(STORE) + ')');
  } else if (remoteDoc) {
    STORE = hydrateDB(remoteDoc);
    console.log('  Store:    loaded from Supabase (' + describeCounts(STORE) + ') — local cache rebuilt');
  } else {
    STORE = hydrateDB(localDoc);
    store.degraded = true;
    console.log('  Store:    Supabase unavailable — serving from the local cache (' + describeCounts(STORE) + ')');
  }

  // Tombstones must be applied to whatever was loaded, otherwise a record
  // deleted elsewhere is still in the store until the first merge.
  enforceTombstones(STORE);

  // Refresh the cache, then push the merged store up so Supabase always
  // holds the union of everything known.
  writeFileDB(STORE);
  if (supabaseConfigured() && store.healthy) {
    store.queue = store.queue.then(() => persistSupabase(STORE)).then((merged) => {
      if (merged) adoptStore(merged);
      return merged;
    }).catch((err) => {
      store.healthy = false;
      store.degraded = true;
      console.error('Could not sync the store to Supabase:', err.message);
    });
  }
}

// ── Paystack configuration ──────────────────────────────────────────────
function loadConfig() {
  const base = { publicKey: '', secretKey: '', currency: 'GHS', fee: 0 };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      Object.assign(base, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
    }
  } catch (e) { console.error('Could not read paystack-config.json:', e.message); }
  base.publicKey = process.env.PAYSTACK_PUBLIC_KEY || base.publicKey;
  base.secretKey = process.env.PAYSTACK_SECRET_KEY || base.secretKey;
  base.currency = process.env.PAYSTACK_CURRENCY || base.currency;
  return base;
}

function publicConfig() {
  const c = loadConfig();
  return { key: c.publicKey || '', currency: c.currency || 'GHS', fee: parseFloat(c.fee) || 0, configured: !!(c.publicKey && c.secretKey) };
}

function verifyPaystackTransaction(reference) {
  return new Promise((resolve) => {
    const c = loadConfig();
    if (!c.secretKey || !reference) {
      resolve({ verified: false, reason: c.secretKey ? 'missing reference' : 'no secret key configured' });
      return;
    }
    const options = {
      hostname: 'api.paystack.co',
      path: '/transaction/verify/' + encodeURIComponent(reference),
      method: 'GET',
      headers: { Authorization: 'Bearer ' + c.secretKey, 'Content-Type': 'application/json' }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const body = JSON.parse(data);
          if (body.status === true && body.data && body.data.status === 'success') {
            resolve({ verified: true, reference, amount: body.data.amount, currency: body.data.currency, channel: body.data.channel, paidAt: body.data.paid_at });
          } else {
            resolve({ verified: false, reason: (body.message || 'transaction not successful') + (body.data ? ' (' + body.data.status + ')' : '') });
          }
        } catch (e) {
          resolve({ verified: false, reason: 'invalid response from Paystack' });
        }
      });
    });
    req.on('error', (e) => resolve({ verified: false, reason: e.message }));
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// ── Helpers ─────────────────────────────────────────────────────────────
// ── Admin PIN authentication (SERVER-SIDE ONLY) ─────────────────────────
// One admin; a 6-digit PIN verified HERE, never in the browser.
//  - Hash:    scrypt with a per-install random salt (admin-auth-lib.js)
//  - Session: HMAC-signed token in an HttpOnly, SameSite=Strict cookie
//  - Brute force: per-IP locks + a global backoff across IPs
// Storage: Supabase table public.admin_auth (run supabase-admin-pin.sql),
// falling back to data/admin.json (server-only, gitignored) while Supabase
// is unreachable. The PIN hash is never part of /api/state or any public API.

const SESSION_COOKIE = 'vivi_admin_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // session expires after 8 hours
const ADMIN_LOCAL_FILE = path.join(DATA_DIR, 'admin.json');
const SESSION_SECRET_FILE = path.join(DATA_DIR, 'session-secret');
const loginLimiter = new BruteRateLimiter();

let _sessionSecret = null;
function getSessionSecret() {
  if (_sessionSecret) return _sessionSecret;
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    _sessionSecret = process.env.SESSION_SECRET;
    return _sessionSecret;
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      const existing = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) { _sessionSecret = existing; return _sessionSecret; }
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SESSION_SECRET_FILE, generated, { encoding: 'utf8', mode: 0o600 });
    _sessionSecret = generated;
    console.log('  Auth:     generated session secret at data/session-secret (set SESSION_SECRET env var to manage it yourself)');
  } catch (e) {
    _sessionSecret = crypto.randomBytes(48).toString('hex');
    console.error('  Auth:     could not persist session secret (' + e.message + ') — using an in-memory one (sessions reset on restart)');
  }
  return _sessionSecret;
}

function readLocalAdminRecord() {
  try {
    if (fs.existsSync(ADMIN_LOCAL_FILE)) {
      const rec = JSON.parse(fs.readFileSync(ADMIN_LOCAL_FILE, 'utf8'));
      if (rec && typeof rec.pinHash === 'string') return rec;
    }
  } catch (e) {
    console.error('Could not read data/admin.json:', e.message);
  }
  return null;
}

function writeLocalAdminRecord(rec) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ADMIN_LOCAL_FILE, JSON.stringify(rec, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function loadAdminRecord() {
  // Supabase is the source of truth when reachable; the local server-only
  // file is the offline fallback (same pattern the store already uses).
  if (supabaseConfigured() && await probeSupabase()) {
    try {
      const rec = await store.transport.loadAdminRecord();
      const local = readLocalAdminRecord();
      if (rec) {
        // If the local copy is NEWER than the Supabase row, the last push
        // failed. Prefer it and push it up again — otherwise a PIN that was
        // changed while Supabase was down would silently keep the old one
        // in force.
        if (local && local.updatedAt && rec.updatedAt) {
          const tLocal = new Date(local.updatedAt).getTime() || 0;
          const tRemote = new Date(rec.updatedAt).getTime() || 0;
          if (tLocal > tRemote) {
            await store.transport.saveAdminPinHash(local.pinHash);
            return { pinHash: local.pinHash, source: 'supabase' };
          }
        }
        writeLocalAdminRecord({ pinHash: rec.pinHash, updatedAt: rec.updatedAt, source: 'supabase' });
        return { pinHash: rec.pinHash, source: 'supabase' };
      }
      // Table reachable but empty — push a locally-set PIN up so both copies converge.
      if (local) {
        await store.transport.saveAdminPinHash(local.pinHash);
        return { pinHash: local.pinHash, source: 'supabase' };
      }
    } catch (e) {
      console.error('[admin-auth] Could not read the admin record over ' + store.transport.name
        + ' (run supabase-admin-pin.sql in the Supabase SQL editor if the table is missing):', e.message);
    }
  }
  const local = readLocalAdminRecord();
  return local ? { pinHash: local.pinHash, source: 'local' } : null;
}

async function saveAdminPinHash(pinHash) {
  let pushed = false;
  if (supabaseConfigured() && await probeSupabase()) {
    try {
      await store.transport.saveAdminPinHash(pinHash);
      pushed = true;
      store.healthy = true;
    } catch (e) {
      console.error('[admin-auth] Could not save the PIN hash over ' + store.transport.name
        + ' (run supabase-admin-pin.sql first if the table is missing):', e.message);
    }
  }
  // The local copy is written LAST, on purpose. If the Supabase write
  // failed, the local copy is the newer one, and loadAdminRecord() will
  // notice that and push it up on the next sign-in.
  writeLocalAdminRecord({ pinHash, updatedAt: new Date().toISOString(), source: 'server' });
  return { local: true, supabase: pushed };
}

function clientIp(req) { return req.ip || req.socket.remoteAddress || 'unknown'; }

function isSecureRequest(req) {
  if (req.secure) return true;
  const xfp = req.headers['x-forwarded-proto'];
  return !!xfp && String(xfp).split(',')[0].trim() === 'https';
}

function sameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin fetch or curl (no CORS origin sent)
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

function adminSessionFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  return verifySessionToken(getSessionSecret(), token);
}

function startAdminSession(req, res) {
  const exp = Date.now() + SESSION_TTL_MS;
  res.cookie(SESSION_COOKIE, createSessionToken(getSessionSecret(), exp), {
    httpOnly: true,        // JavaScript can never read the session token
    sameSite: 'strict',    // no cross-site request carries the cookie
    secure: isSecureRequest(req),
    path: '/',
    maxAge: SESSION_TTL_MS
  });
  return exp;
}

function requireAdmin(req, res, next) {
  const session = adminSessionFromRequest(req);
  if (!session) { res.status(401).json({ error: 'Admin session required' }); return; }
  req.adminSession = session;
  next();
}

function formatRetry(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m ? m + ' min ' + s + ' s' : s + ' s';
}

function nextOrderId() {
  const n = Number(STORE.nextOrderNumber) || 1;
  const id = 'ORD-' + String(n).padStart(6, '0');
  STORE.nextOrderNumber = n + 1;
  return id;
}

function generateTrackingNumber() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let num = 'VIVI-';
  for (let i = 0; i < 4; i++) num += chars.charAt(Math.floor(Math.random() * chars.length));
  num += '-';
  for (let i = 0; i < 4; i++) num += chars.charAt(Math.floor(Math.random() * chars.length));
  return num;
}

// Merge a client's push into the live store. The merge rules live in
// store-merge.js — this is just the wrapper that points them at STORE.
function mergeState(incoming, explicitDeletions) {
  mergeInto(STORE, incoming, explicitDeletions);
}

// One-time migration: product images used positional slots ("product_3" =
// 3rd product), which broke whenever products were added, removed or
// reordered — a deleted product's image reappeared on whichever product
// slid into its index. Slots are now keyed by product id ("product_p12").
function migrateProductSlotMedia(store) {
  if ((store.mediaSlotVersion || 1) >= 2) return false;
  store.mediaSlotVersion = 2;
  if (!Array.isArray(store.media)) return true;
  const products = Array.isArray(store.products) ? store.products : [];
  store.media.forEach((m) => {
    if (!m || typeof m.slot !== 'string') return;
    const match = /^product_(\d+)$/.exec(m.slot);
    if (!match) return;
    const idx = parseInt(match[1], 10) - 1;
    const p = products[idx];
    // Slot number = 1-based position in the products array (the legacy rule).
    m.slot = (p && p.id) ? 'product_' + p.id : '';
  });
  return true; // persist the version flag
}

// ── Transactional email ────────────────────────────────────────────────
// Orders and subscribers reach the server through PUT /api/state — the
// storefront pushes its whole store — so what has already been sent is
// tracked on the server in STORE.notified, keyed by order id (and by
// subscriber e-mail for the welcome mail).
//
// Sends are fire-and-forget: the request that placed the order is never
// held up by the mail server, and a mail failure never fails the order.
const emailInFlight = new Set();

function notifiedState() {
  if (!STORE.notified || typeof STORE.notified !== 'object') STORE.notified = {};
  return STORE.notified;
}

function queueEmail(key, run, onSent) {
  if (emailInFlight.has(key)) return;
  emailInFlight.add(key);
  run().then((res) => {
    emailInFlight.delete(key);
    if (res && res.sent) {
      onSent();
      saveDB(STORE);
    } else {
      console.warn('[email] ' + key + ' not sent: ' + ((res && res.reason) || 'unknown reason'));
    }
  }).catch((e) => {
    emailInFlight.delete(key);
    console.error('[email] ' + key + ' failed:', e.message);
  });
}

// Queue every e-mail the current store state implies. Called after every
// merge; the "already sent" record makes it idempotent.
function dispatchEmails() {
  const notified = notifiedState();

  (STORE.orders || []).forEach((order) => {
    if (!order || !order.id) return;
    const to = order.delivery && order.delivery.email;
    if (!to) return;
    const rec = notified[order.id] || {};
    const status = String(order.status || '').toLowerCase();

    if (!rec.confirmation) {
      // First time this order is visible to the server — confirm it.
      queueEmail('confirmation ' + order.id, () => emailer.sendOrderConfirmation(order), () => {
        // Read the live map again: it may have been merged into since this
        // send started.
        const live = notifiedState();
        live[order.id] = Object.assign({}, live[order.id], {
          confirmation: new Date().toISOString(),
          status: status
        });
      });
      return;
    }

    // A status change only earns an e-mail when the status actually moved.
    if (rec.status && rec.status !== status) {
      queueEmail('status ' + order.id, () => emailer.sendOrderStatusUpdate(order), () => {
        const live = notifiedState();
        live[order.id] = Object.assign({}, live[order.id], { status: status });
      });
    }
  });

  (STORE.subscribers || []).forEach((sub) => {
    if (!sub || !sub.email) return;
    const key = String(sub.email).toLowerCase();
    if (notified['sub:' + key]) return;
    queueEmail('welcome ' + key, () => emailer.sendNewsletterWelcome(key), () => {
      notifiedState()['sub:' + key] = new Date().toISOString();
    });
  });
}

// Subscribers that were already on the list when the server started are
// marked as "already welcomed". Without this, switching e-mail on would
// send a welcome to every existing subscriber in one go — which is how a
// mailing list gets flagged as spam. Set MAIL_WELCOME_EXISTING=1 to
// welcome the backlog deliberately (a one-off campaign, done on purpose).
function suppressWelcomeBacklog() {
  if (!STORE.subscribers || !STORE.subscribers.length) return;
  if (String(process.env.MAIL_WELCOME_EXISTING || '').toLowerCase() === 'true') {
    console.log('  Email:    MAIL_WELCOME_EXISTING is set — the existing subscriber list will be welcomed');
    return;
  }
  const notified = notifiedState();
  const stamp = new Date().toISOString();
  let changed = false;
  STORE.subscribers.forEach((sub) => {
    if (!sub || !sub.email) return;
    const key = 'sub:' + String(sub.email).toLowerCase();
    if (!notified[key]) { notified[key] = stamp; changed = true; }
  });
  if (changed) {
    saveDB(STORE);
    console.log('  Email:    existing subscribers marked as welcomed (only new sign-ups get the welcome e-mail)');
  }
}

// ── Mass-deletion guard ─────────────────────────────────────────────────
// The admin panel's "Reset all data" and "Import backup" replace the whole
// local store. Before, that translated into a deferred tombstone storm
// which silently trimmed the server down to whatever the seed happened to
// contain — a genuinely destructive outcome reached by clicking a button
// that only looked like a local edit.
//
// Deletions now only ever arrive from a deliberate, authenticated,
// server-side action. This guard stops an accidental mass deletion from
// reaching the database: a push that would remove more than
// MASS_DELETE_LIMIT records at once, or more than half of a large
// collection, is refused.
const MASS_DELETE_LIMIT = 20;
const MASS_DELETE_COLLECTION_MIN = 10;

function countDeletionImpact(deletions) {
  const impact = { total: 0, worst: 0, coll: null, size: 0 };
  if (!deletions || typeof deletions !== 'object') return impact;
  const known = new Set(Object.keys(STORE.deletions || {}));
  Object.keys(deletions).forEach((coll) => {
    const ids = Array.isArray(deletions[coll]) ? deletions[coll] : [];
    const size = Array.isArray(STORE[coll]) ? STORE[coll].length : 0;
    let fresh = 0;
    ids.slice(0, 5000).forEach((id) => {
      if (id === undefined || id === null || id === '') return;
      if (known.has(coll + ':' + String(id))) return; // already tombstoned
      fresh++;
    });
    impact.total += fresh;
    if (fresh > impact.worst) { impact.worst = fresh; impact.coll = coll; impact.size = size; }
  });
  return impact;
}

// Deliberate, authenticated replacement of the whole store. This is the
// ONLY path that can actually remove records — every other write is a
// union, so a stale browser can never shrink the store by accident.
//
// Everything the old store held is tombstoned first, so a browser that
// still has the old data cannot push it back afterwards.
async function replaceStore(doc) {
  const old = STORE || {};
  const next = hydrateDB(doc);
  const del = {};
  Object.keys(old).forEach((coll) => {
    if (!Array.isArray(old[coll])) return;
    const spec = MERGE_BY[coll] || 'id';
    const ids = [];
    old[coll].forEach((it) => {
      const k = keyOf(it, spec);
      if (k) ids.push(k);
    });
    if (ids.length) del[coll] = ids;
  });
  if (old.loyalty && old.loyalty.members) {
    const ids = Object.keys(old.loyalty.members);
    if (ids.length) del.loyaltyMembers = ids;
  }
  next.deletions = Object.assign({}, next.deletions || {}, del);
  STORE = next;
  enforceTombstones(STORE);

  let supabase = 'not-configured';
  if (supabaseConfigured() && await probeSupabase()) {
    try {
      // Straight through — deliberately NOT the union write.
      await store.transport.saveState(STORE);
      store.healthy = true;
      store.degraded = false;
      supabase = 'up';
    } catch (e) {
      store.healthy = false;
      store.degraded = true;
      supabase = 'down';
      console.error('Could not write the replaced store to Supabase:', e.message);
    }
  }
  const local = writeFileDB(STORE);
  return { local, supabase };
}

// ── REST API ────────────────────────────────────────────────────────────

// Health / info
app.get('/api/health', (req, res) => {
  const transport = store.healthy && store.transport ? store.transport.name : null;
  const storeMode = !supabaseConfigured() ? 'express-json-file' : (transport || 'supabase-offline-file');
  res.json({
    ok: true,
    store: storeMode,
    transport,
    // Which backend is the real one right now. 'supabase' means the row in
    // Supabase is authoritative; 'local-cache' means Supabase is
    // unreachable and the site is running from the local file.
    authoritative: transport ? 'supabase' : 'local-cache',
    degraded: !!store.degraded,
    records: recordCounts(STORE),
    time: new Date().toISOString()
  });
});

// Full store: read
app.get('/api/state', (req, res) => {
  const db = sharedView(STORE);
  // Tombstones travel with the state so every browser learns what was
  // deleted elsewhere (never applied client-side as data).
  db.deletions = STORE.deletions || {};
  res.json({ db, updatedAt: STORE.updatedAt });
});

// Full store: merge (called by the front end on save — merges by id so
// multiple browsers / the storefront and the admin never clobber each other)
app.put('/api/state', async (req, res) => {
  const incoming = req.body && (req.body.db || req.body);
  if (!incoming || typeof incoming !== 'object') {
    res.status(400).json({ error: 'Expected { db: {...} }' });
    return;
  }
  const deletions = req.body && req.body.deletions;
  const impact = countDeletionImpact(deletions);
  if (impact.total > MASS_DELETE_LIMIT) {
    res.status(409).json({
      error: 'This change would delete ' + impact.total + ' records at once, which is refused. '
        + 'Use the admin panel\'s explicit Reset or Import action if you really mean it.',
      deletions: impact.total
    });
    return;
  }
  if (impact.worst >= MASS_DELETE_COLLECTION_MIN && impact.worst > impact.size / 2) {
    res.status(409).json({
      error: 'This change would delete ' + impact.worst + ' of ' + impact.size + ' ' + impact.coll
        + ' records at once, which is refused. Use the admin panel\'s explicit Reset or Import action if you really mean it.',
      deletions: impact.worst
    });
    return;
  }
  mergeState(incoming, deletions);
  dispatchEmails();
  const result = await saveDB(STORE);
  res.json({
    saved: result.local !== false,
    supabase: result.supabase,
    updatedAt: STORE.updatedAt
  });
});

// Reset the whole store. Admin only, and deliberately destructive: the
// only route that can actually remove records.
app.post('/api/state/reset', requireAdmin, async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const result = await replaceStore(null);
  res.json({ reset: true, saved: result.local !== false, supabase: result.supabase });
});

// Restore the store from an exported file. Admin only, and deliberately
// destructive in the same way as the reset — it replaces the store rather
// than merging into it.
app.post('/api/state/import', requireAdmin, async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const doc = req.body && (req.body.db || req.body);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    res.status(400).json({ error: 'Expected { db: {...} }' });
    return;
  }
  const result = await replaceStore(doc);
  res.json({ imported: true, saved: result.local !== false, supabase: result.supabase, records: recordCounts(STORE) });
});

// ── Orders ──
app.get('/api/orders', (req, res) => {
  const email = (req.query.email || '').toLowerCase();
  const orders = email
    ? STORE.orders.filter(o => o.delivery && (o.delivery.email || '').toLowerCase() === email)
    : STORE.orders;
  res.json({ orders: orders.slice().reverse() });
});

app.post('/api/orders', async (req, res) => {
  const body = req.body || {};
  const payload = body.order || body;
  const items = payload.items || [];
  if (!items.length) { res.status(400).json({ error: 'Order must include items' }); return; }

  const order = {
    id: payload.id || nextOrderId(),
    trackingNumber: payload.trackingNumber || generateTrackingNumber(),
    items: items.map(i => ({ id: (i.id || i.product_id), name: i.name || '', price: Number(i.price) || 0, qty: Number(i.qty) || 1 })),
    total: Number(payload.total) || items.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0),
    status: payload.status || 'pending',
    payment: payload.payment || {},
    paymentStatus: payload.paymentStatus || (payload.status ? 'paid' : ''),
    delivery: payload.delivery || {},
    coupon: payload.coupon || null,
    points: payload.points || null,
    date: payload.date || new Date().toISOString()
  };

  STORE.orders.push(order);
  await saveDB(STORE);
  dispatchEmails();
  res.status(201).json({ order });
});

// Track an order by order id or tracking number
app.get('/api/track/:query', (req, res) => {
  const q = decodeURIComponent(req.params.query).toUpperCase();
  const order = STORE.orders.find(o =>
    (o.id || '').toUpperCase() === q || (o.trackingNumber || '').toUpperCase() === q
  );
  if (!order) res.status(404).json({ error: 'Order not found' });
  else res.json({ order });
});

// ── Subscribers ──
app.get('/api/subscribers', (req, res) => {
  res.json({ subscribers: STORE.subscribers || [] });
});

app.post('/api/subscribers', async (req, res) => {
  const email = ((req.body || {}).email || '').toLowerCase().trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    res.status(400).json({ error: 'Invalid email' });
    return;
  }
  if (!STORE.subscribers.some(s => s.email === email)) {
    STORE.subscribers.push({ email, joined: new Date().toISOString() });
    await saveDB(STORE);
    dispatchEmails();
  }
  res.json({ subscribed: true, count: STORE.subscribers.length });
});

// ── Projects (project manager) ──
app.get('/api/projects', (req, res) => {
  res.json({ projects: STORE.projects || [] });
});

app.post('/api/projects', async (req, res) => {
  const p = req.body || {};
  const project = {
    id: p.id || 'PRJ-' + Date.now().toString(36).toUpperCase(),
    title: (p.title || '').trim(),
    desc: p.desc || '',
    status: p.status || 'planning',
    priority: p.priority || 'medium',
    owner: p.owner || '',
    deadline: p.deadline || '',
    createdAt: p.createdAt || new Date().toISOString(),
    tasks: Array.isArray(p.tasks) ? p.tasks : []
  };
  if (!project.title) { res.status(400).json({ error: 'Project title is required' }); return; }
  STORE.projects = STORE.projects || [];
  STORE.projects.push(project);
  await saveDB(STORE);
  res.status(201).json({ project });
});

app.put('/api/projects/:id', async (req, res) => {
  const id = req.params.id;
  const p = req.body || {};
  const idx = (STORE.projects || []).findIndex(x => x.id === id);
  if (idx === -1) { res.status(404).json({ error: 'Project not found' }); return; }
  const existing = STORE.projects[idx];
  STORE.projects[idx] = Object.assign({}, existing, p, {
    title: p.title !== undefined ? p.title : existing.title,
    tasks: Array.isArray(p.tasks) ? p.tasks : existing.tasks
  });
  await saveDB(STORE);
  res.json({ project: STORE.projects[idx] });
});

app.delete('/api/projects/:id', async (req, res) => {
  const before = (STORE.projects || []).length;
  STORE.projects = (STORE.projects || []).filter(x => x.id !== req.params.id);
  const ok = STORE.projects.length < before;
  if (ok) await saveDB(STORE);
  res.json({ deleted: ok });
});

// ── Paystack ──
app.get('/api/paystack-key', (req, res) => {
  res.json(publicConfig());
});

app.post('/api/verify-payment', async (req, res) => {
  const reference = ((req.body || {}).reference || '').toString().trim();
  const result = await verifyPaystackTransaction(reference);
  res.json(result);
});

app.post('/api/paystack-config', requireAdmin, (req, res) => {
  const input = req.body || {};
  const c = loadConfig();
  if (typeof input.publicKey === 'string') c.publicKey = input.publicKey.trim();
  if (typeof input.currency === 'string') c.currency = input.currency.trim();
  if (typeof input.fee === 'number') c.fee = input.fee;
  let err = null;
  try {
    if (!fs.existsSync(SITE_DIR)) fs.mkdirSync(SITE_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), 'utf8');
  } catch (e) { err = e.message; }
  if (err) {
    res.status(500).json({ saved: false, error: err });
    return;
  }
  res.json({ saved: true, config: publicConfig() });
});

// ── Supabase configuration (admin) ─────────────────────────────────────
// Project URL + publishable key are safe to send to the browser (they are
// already embedded in the client-side Supabase client). The service-role
// key is server-only and never leaves this file.
function publicSupabaseConfig() {
  return {
    projectUrl: SUPABASE_CONFIG.projectUrl || '',
    publishableKey: SUPABASE_CONFIG.publishableKey || '',
    storageBucket: SUPABASE_CONFIG.storageBucket || ''
  };
}

app.get('/api/supabase-key', (req, res) => {
  res.json(publicSupabaseConfig());
});

app.get('/api/supabase-status', requireAdmin, (req, res) => {
  const transport = store.healthy && store.transport ? store.transport.name : null;
  res.json({
    configured: !!SUPABASE_CONFIG.projectUrl,
    hasPublishableKey: !!SUPABASE_CONFIG.publishableKey,
    hasServiceKey: !!SUPABASE_CONFIG.serviceKey,
    hasStorageBucket: !!SUPABASE_CONFIG.storageBucket,
    hasDatabaseUrl: !!SUPABASE_CONFIG.databaseUrl,
    transport,
    healthy: !!store.healthy,
    degraded: !!store.degraded,
    projectUrl: SUPABASE_CONFIG.projectUrl || ''
  });
});

app.post('/api/supabase-config', requireAdmin, async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const input = req.body || {};
  const cfg = { projectUrl: '', publishableKey: '', serviceKey: '', storageBucket: '', databaseUrl: '' };
  try {
    if (fs.existsSync(SUPABASE_CONFIG_FILE)) {
      Object.assign(cfg, JSON.parse(fs.readFileSync(SUPABASE_CONFIG_FILE, 'utf8')));
    }
  } catch (e) { console.error('Could not read supabase-config.json:', e.message); }
  if (typeof input.projectUrl === 'string') cfg.projectUrl = input.projectUrl.trim();
  if (typeof input.publishableKey === 'string') cfg.publishableKey = input.publishableKey.trim();
  if (typeof input.serviceKey === 'string') cfg.serviceKey = input.serviceKey.trim();
  if (typeof input.storageBucket === 'string') cfg.storageBucket = input.storageBucket.trim();
  if (typeof input.databaseUrl === 'string') cfg.databaseUrl = input.databaseUrl.trim();
  try {
    fs.writeFileSync(SUPABASE_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    res.status(500).json({ saved: false, error: e.message });
    return;
  }
  // Re-load so the running server picks up the new credentials without a restart.
  Object.assign(SUPABASE_CONFIG, cfg);
  res.json({ saved: true, config: publicSupabaseConfig() });
});

// ── Transactional email (admin) ────────────────────────────────────────
// The SMTP details never leave the server: the browser only learns
// whether e-mail is switched on and where it sends from.
app.get('/api/email/status', requireAdmin, (req, res) => {
  res.json(emailer.mailStatus());
});

app.post('/api/email/test', requireAdmin, async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const to = String((req.body || {}).to || '').trim();
  if (!to) { res.status(400).json({ error: 'Enter an e-mail address to send the test to.' }); return; }
  const result = await emailer.sendMail({
    to,
    subject: 'VIVISKINCARE — test e-mail',
    text: 'This is a test e-mail from your VIVISKINCARE server. If you are reading it, e-mail is working.',
    html: '<div style="font-family:sans-serif;color:#1A1A1A"><h2 style="margin:0 0 8px">VIVISKINCARE</h2>'
      + '<p style="margin:0;color:#4A4A4A">This is a test e-mail from your VIVISKINCARE server. '
      + 'If you are reading it, e-mail is working.</p></div>'
  });
  if (!result.sent) { res.status(502).json({ sent: false, error: result.reason }); return; }
  res.json({ sent: true, outbox: !!result.outbox });
});

// ── Supabase Storage (image uploads) ──────────────────────────────────
// Server-only. Uses the service-role key from supabase-config.json or the
// SUPABASE_SERVICE_ROLE_KEY env var — it is never sent to the browser.
// Without a service key the system falls back to the legacy behaviour of
// keeping image data inline in the state document.
function storageBucket() {
  return SUPABASE_CONFIG.storageBucket || 'vivimedia';
}
function storageConfigured() {
  return !!(SUPABASE_CONFIG.projectUrl && SUPABASE_CONFIG.serviceKey);
}
function storageRequest(method, urlPath, body, contentType) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(SUPABASE_CONFIG.projectUrl + urlPath); } catch (e) { reject(e); return; }
    const headers = {
      Authorization: 'Bearer ' + SUPABASE_CONFIG.serviceKey,
      apikey: SUPABASE_CONFIG.serviceKey
    };
    if (contentType) headers['Content-Type'] = contentType;
    if (method !== 'DELETE') headers['x-upsert'] = 'true';
    const req = https.request({
      hostname: u.hostname,
      port: u.port ? Number(u.port) : 443,
      path: u.pathname + u.search,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) { resolve(data); return; }
        const err = new Error('Storage HTTP ' + status + ': ' + data.slice(0, 300));
        err.status = status;
        reject(err);
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Supabase Storage timeout')));
    if (body) req.write(body);
    req.end();
  });
}

const IMAGE_MIME_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg',
  'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'image/avif': 'avif', 'image/x-icon': 'ico'
};

// Create an image record. Data-URL images are uploaded to Supabase Storage
// first and the record stores the public URL; plain URLs are stored as-is.
// Any Storage failure is returned to the admin — never swallowed.
app.post('/api/media', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || 'image').slice(0, 120);
  const slot = typeof b.slot === 'string' ? b.slot.slice(0, 64) : '';
  const raw = typeof b.data === 'string' ? b.data : '';
  if (!raw) { res.status(400).json({ error: 'Image data is required' }); return; }

  const record = {
    id: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    name,
    slot,
    data: raw,
    uploadedAt: new Date().toISOString()
  };

  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw);
  if (m) {
    if (storageConfigured()) {
      const mime = m[1];
      const ext = IMAGE_MIME_EXT[mime] || 'bin';
      const key = 'media/' + record.id + '.' + ext;
      const buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
      try {
        await storageRequest('PUT', '/storage/v1/object/' + storageBucket() + '/' + key, buffer, mime);
        record.data = SUPABASE_CONFIG.projectUrl + '/storage/v1/object/public/' + storageBucket() + '/' + key;
        record.storagePath = key;
      } catch (e) {
        console.error('Supabase Storage upload failed:', e.message);
        res.status(502).json({ error: 'Supabase Storage upload failed: ' + e.message });
        return;
      }
    }
    // No service key → keep legacy inline data so the site still works.
  }

  STORE.media = STORE.media || [];
  STORE.media.push(record);
  const result = await saveDB(STORE);
  if (result.local === false) {
    STORE.media = STORE.media.filter((x) => x.id !== record.id);
    res.status(500).json({ error: 'Could not persist state on the server' });
    return;
  }
  res.status(201).json({ media: record, saved: true, supabase: result.supabase });
});

// Delete an image record AND its Storage object. Storage is deleted first
// and verified (404 = already gone); only then is the record removed and a
// tombstone recorded so no merge can resurrect it.
app.delete('/api/media/:id', requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  STORE.media = STORE.media || [];
  const idx = STORE.media.findIndex((x) => x && x.id === id);
  const rec = idx === -1 ? null : STORE.media[idx];

  if (rec && rec.storagePath && storageConfigured()) {
    try {
      await storageRequest('DELETE', '/storage/v1/object/' + storageBucket() + '/' + rec.storagePath);
    } catch (e) {
      if (e.status !== 404) {
        console.error('Supabase Storage delete failed:', e.message);
        res.status(502).json({ error: 'Could not delete the image from Supabase Storage: ' + e.message });
        return;
      }
    }
  }

  if (rec) STORE.media.splice(idx, 1);
  STORE.deletions = STORE.deletions || {};
  STORE.deletions['media:' + id] = new Date().toISOString();
  enforceTombstones(STORE);

  const result = await saveDB(STORE);
  if (result.local === false) {
    res.status(500).json({ error: 'Could not persist state on the server' });
    return;
  }
  res.json({ deleted: !!rec, supabase: result.supabase });
});

// ── Static files (whitelist-guarded, no data/ access) ──────────────────
// ── Admin auth API ──────────────────────────────────────────────────────
// Login: 6-digit PIN verified server-side; sets an HttpOnly session cookie.
app.post('/api/admin/login', async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const ip = clientIp(req);
  const lock = loginLimiter.status(ip);
  if (lock.locked) {
    res.status(429).json({ error: 'Too many failed attempts. Try again in ' + formatRetry(lock.retryAfter) + '.', retryAfter: lock.retryAfter });
    return;
  }
  const pin = String((req.body || {}).pin || '');
  if (!validPinFormat(pin)) { res.status(400).json({ error: 'Enter the 6-digit PIN.' }); return; }
  const record = await loadAdminRecord();
  if (!record) {
    res.status(503).json({ error: 'Admin PIN not configured yet. Run: node set-admin-pin.js' });
    return;
  }
  if (!verifyPin(pin, record.pinHash)) {
    const after = loginLimiter.fail(ip);
    if (after.locked) {
      res.status(429).json({ error: 'Too many failed attempts. Try again in ' + formatRetry(after.retryAfter) + '.', retryAfter: after.retryAfter });
    } else {
      res.status(401).json({ error: 'Incorrect PIN.', attemptsLeft: loginLimiter.remaining(ip) });
    }
    return;
  }
  loginLimiter.success(ip);
  const exp = startAdminSession(req, res);
  res.json({ ok: true, expiresAt: new Date(exp).toISOString() });
});

// Session probe used by admin.html to redirect unauthenticated visitors.
app.get('/api/admin/session', (req, res) => {
  const session = adminSessionFromRequest(req);
  if (!session) { res.status(401).json({ authenticated: false, error: 'No active admin session' }); return; }
  res.json({ authenticated: true, expiresAt: new Date(session.exp).toISOString() });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: isSecureRequest(req), path: '/' });
  res.json({ ok: true });
});

// Change PIN: requires a valid session AND re-entering the current PIN.
app.post('/api/admin/change-pin', requireAdmin, async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const ip = clientIp(req);
  const lock = loginLimiter.status(ip);
  if (lock.locked) {
    res.status(429).json({ error: 'Too many failed attempts. Try again in ' + formatRetry(lock.retryAfter) + '.', retryAfter: lock.retryAfter });
    return;
  }
  const body = req.body || {};
  const currentPin = String(body.currentPin || '');
  const newPin = String(body.newPin || '');
  if (!validPinFormat(currentPin) || !validPinFormat(newPin)) {
    res.status(400).json({ error: 'Both the current and new PIN must be 6 digits.' });
    return;
  }
  if (currentPin === newPin) {
    res.status(400).json({ error: 'The new PIN must be different from the current one.' });
    return;
  }
  const record = await loadAdminRecord();
  if (!record) { res.status(503).json({ error: 'Admin PIN not configured yet. Run: node set-admin-pin.js' }); return; }
  // Re-authentication: the stored hash is never returned — only verified here.
  if (!verifyPin(currentPin, record.pinHash)) {
    const after = loginLimiter.fail(ip);
    if (after.locked) res.status(429).json({ error: 'Too many failed attempts. Try again in ' + formatRetry(after.retryAfter) + '.', retryAfter: after.retryAfter });
    else res.status(401).json({ error: 'Current PIN is incorrect.', attemptsLeft: loginLimiter.remaining(ip) });
    return;
  }
  const saved = await saveAdminPinHash(hashPin(newPin));
  res.json({ ok: true, stored: saved });
});

// ── Customer authentication (Supabase Auth) ──────────────────────────────
// login.html posts HERE instead of calling GoTrue directly, so key
// handling, rate limits and error mapping live in one place. Contract:
//   200 {ok:true, user, session}         success (session = Supabase tokens)
//   400 {error}                          validation / upstream rejection
//   401 {code:'invalid_credentials'}     wrong email or password
//   409 {code:'exists'}                  email already registered
//   429 {error, retryAfter}              brute-force lockout
//   503 {code:'not-configured'|'upstream', error}
// On 401/503 the browser falls back to its localStorage accounts (the
// pre-cloud behaviour), so sign-in keeps working offline and for accounts
// created before cloud auth existed. Successful sign-ups are mirrored to
// localStorage too — the storefront reads avatars/profiles from there.
const customerAuthLimiter = new BruteRateLimiter({ maxFails: 10, lockMs: 5 * 60 * 1000, globalMaxFails: 200, globalLockMs: 15 * 60 * 1000 });

function authUnavailable(res, code, message) {
  res.status(503).json({ code, error: message });
}

// GoTrue error → HTTP mapping shared by the routes below.
function authErrorResponse(res, error) {
  const msg = String((error && error.message) || 'Authentication failed');
  const code = String((error && error.code) || '');
  if (code === 'user_already_exists' || /already (been )?registered|already exists/i.test(msg)) {
    res.status(409).json({ code: 'exists', error: 'An account with that email already exists. Sign in instead.' });
  } else if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) {
    res.status(401).json({ code: 'invalid_credentials', error: 'Incorrect email or password.' });
  } else if ((error && error.status === 429) || /rate limit|too many requests|for security purposes/i.test(msg)) {
    res.status(429).json({ code: 'rate_limit', error: 'Too many attempts — please wait a moment and try again.' });
  } else if (/fetch failed|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|getaddrinfo|socket hang up/i.test(msg) || (error && error.name === 'AuthRetryableFetchError')) {
    authUnavailable(res, 'upstream', 'Supabase is unreachable right now. Please try again shortly.');
  } else if (/confirm.*email|email.*not confirmed/i.test(msg)) {
    res.status(400).json({ code: 'email_unconfirmed', error: 'Confirm your email address first, then sign in.' });
  } else {
    res.status(400).json({ code: 'rejected', error: msg });
  }
}

// Raw GoTrue call for flows supabase-js does not expose without a session
// (logout, refresh + password update). Resolves { status, body } and never
// rejects — network problems surface as status 0.
function goTrue(method, pathname, body, bearer) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(SUPABASE_CONFIG.projectUrl + pathname); } catch (e) { resolve({ status: 0, body: null }); return; }
    const payload = body ? JSON.stringify(body) : null;
    const headers = { apikey: SUPABASE_CONFIG.publishableKey, 'Content-Type': 'application/json' };
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request({ hostname: url.hostname, path: url.pathname + url.search, method, headers, timeout: 12000 }, (r) => {
      let data = '';
      r.on('data', (c) => { data += c; });
      r.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (e) { parsed = null; }
        resolve({ status: r.statusCode, body: parsed });
      });
    });
    req.on('error', () => resolve({ status: 0, body: null }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null }); });
    if (payload) req.write(payload);
    req.end();
  });
}

// Normalise a GoTrue session for the browser: snake_case → the camelCase
// shape login.html stores under viviskincare_session.sb.
function cloudSession(s) {
  if (!s || !s.access_token) return null;
  const now = Math.floor(Date.now() / 1000);
  return {
    accessToken: s.access_token,
    refreshToken: s.refresh_token || '',
    expiresAt: (typeof s.expires_at === 'number' && s.expires_at > 1e9) ? s.expires_at : now + (s.expires_in || 3600)
  };
}

app.post('/api/auth/signup', async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const ip = clientIp(req);
  const lock = customerAuthLimiter.status(ip);
  if (lock.locked) {
    res.status(429).json({ error: 'Too many attempts. Try again in ' + formatRetry(lock.retryAfter) + '.', retryAfter: lock.retryAfter });
    return;
  }
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!name) { res.status(400).json({ error: 'Please enter your name.' }); return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).json({ error: 'That email address does not look right.' }); return; }
  if (password.length < 8) { res.status(400).json({ error: 'Password must be at least 8 characters.' }); return; }
  if (!supabaseAuth) { authUnavailable(res, 'not-configured', 'Cloud sign-in is not configured on this server.'); return; }
  try {
    const { data, error } = await supabaseAuth.auth.signUp({ email, password, options: { data: { name } } });
    if (error) { authErrorResponse(res, error); return; }
    const user = data && data.user;
    if (user && Array.isArray(user.identities) && user.identities.length === 0) {
      // GoTrue hides existing accounts (anti-enumeration) behind a fake user.
      res.status(409).json({ code: 'exists', error: 'An account with that email already exists. Sign in instead.' });
      return;
    }
    // This project auto-confirms e-mails but returns no session at signup —
    // sign in once so the browser gets tokens for logout / password changes.
    let session = data && data.session;
    if (user && !session) {
      const li = await supabaseAuth.auth.signInWithPassword({ email, password });
      if (!li.error) session = li.data && li.data.session;
    }
    customerAuthLimiter.success(ip);
    res.json({
      ok: true,
      user: {
        id: user ? user.id : '',
        email: (user && user.email) || email,
        name: (user && user.user_metadata && user.user_metadata.name) || name
      },
      session: cloudSession(session)
    });
  } catch (e) {
    authErrorResponse(res, { message: e.message || String(e) });
  }
});

app.post('/api/auth/login', async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const ip = clientIp(req);
  const lock = customerAuthLimiter.status(ip);
  if (lock.locked) {
    res.status(429).json({ error: 'Too many attempts. Try again in ' + formatRetry(lock.retryAfter) + '.', retryAfter: lock.retryAfter });
    return;
  }
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) { res.status(400).json({ error: 'Enter your email and password.' }); return; }
  if (!supabaseAuth) { authUnavailable(res, 'not-configured', 'Cloud sign-in is not configured on this server.'); return; }
  try {
    const { data, error } = await supabaseAuth.auth.signInWithPassword({ email, password });
    if (error) {
      const isBadCreds = String(error.code || '') === 'invalid_credentials' || /invalid login credentials/i.test(String(error.message || ''));
      if (!isBadCreds) { authErrorResponse(res, error); return; }
      const after = customerAuthLimiter.fail(ip);
      if (after.locked) {
        res.status(429).json({ error: 'Too many failed attempts. Try again in ' + formatRetry(after.retryAfter) + '.', retryAfter: after.retryAfter });
      } else {
        res.status(401).json({ code: 'invalid_credentials', error: 'Incorrect email or password.', attemptsLeft: customerAuthLimiter.remaining(ip) });
      }
      return;
    }
    customerAuthLimiter.success(ip);
    const u = data.user || {};
    res.json({
      ok: true,
      user: { id: u.id || '', email: u.email || email, name: (u.user_metadata && u.user_metadata.name) || '' },
      session: cloudSession(data.session)
    });
  } catch (e) {
    authErrorResponse(res, { message: e.message || String(e) });
  }
});

// Idempotent: the browser always clears its local session, so a failed
// upstream revocation must not turn sign-out into an error.
app.post('/api/auth/logout', async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const body = req.body || {};
  const token = String(body.accessToken || body.refreshToken || '');
  if (token && SUPABASE_CONFIG.projectUrl && SUPABASE_CONFIG.publishableKey) {
    await goTrue('POST', '/auth/v1/logout?scope=global', null, token);
  }
  res.json({ ok: true });
});

// Password change for cloud-linked accounts. Accepts an expired access
// token: it refreshes once before retrying, so the client only needs to
// hold on to its refresh token.
app.post('/api/auth/password', async (req, res) => {
  if (!sameOriginRequest(req)) { res.status(403).json({ error: 'Request blocked (origin mismatch).' }); return; }
  const body = req.body || {};
  const newPassword = String(body.newPassword || '');
  const refresh = String(body.refreshToken || '');
  let access = String(body.accessToken || '');
  if (newPassword.length < 8) { res.status(400).json({ error: 'Password must be at least 8 characters.' }); return; }
  if (!supabaseAuth) { authUnavailable(res, 'not-configured', 'Cloud sign-in is not configured on this server.'); return; }
  if (!access && !refresh) { res.status(401).json({ code: 'expired', error: 'Session expired — sign out, sign back in, then try again.' }); return; }
  let r = access ? await goTrue('PUT', '/auth/v1/user', { password: newPassword }, access) : { status: 401, body: null };
  if ((r.status === 401 || r.status === 403) && refresh) {
    const rr = await goTrue('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: refresh });
    if (rr.status === 200 && rr.body && rr.body.access_token) {
      access = rr.body.access_token;
      r = await goTrue('PUT', '/auth/v1/user', { password: newPassword }, access);
    } else {
      res.status(401).json({ code: 'expired', error: 'Session expired — sign out, sign back in, then try again.' });
      return;
    }
  }
  if (r.status >= 200 && r.status < 300) {
    const s = (r.body && r.body.session) || (r.body && r.body.access_token ? r.body : null);
    res.json({ ok: true, session: cloudSession(s) });
    return;
  }
  if (r.status === 401 || r.status === 403) {
    res.status(401).json({ code: 'expired', error: 'Session expired — sign out, sign back in, then try again.' });
    return;
  }
  if (r.status === 400) {
    res.status(400).json({ error: (r.body && (r.body.msg || r.body.message)) || 'Supabase rejected the new password.' });
    return;
  }
  authUnavailable(res, 'upstream', 'Supabase is unreachable right now. Please try again shortly.');
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// Explicit allowlist: only pages/assets the browser needs are ever served.
// Server sources (app.js, set-admin-pin.js), config files (supabase-config.json,
// paystack-config.json), .env*, data/ and node_modules/ are NEVER reachable
// over HTTP — before this check, /supabase-config.json exposed the database
// password to any visitor.
const PUBLIC_PATHS = new Set(['/', '/index.html', '/login.html', '/admin.html', '/admin-login.html', '/robots.txt', '/sitemap.xml', '/sync.js']);
const PUBLIC_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif', '.woff', '.woff2']);

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  let relPath;
  try { relPath = decodeURIComponent(req.path); } catch (e) { res.status(400).type('text/plain').send('Bad request'); return; }
  if (relPath.endsWith('/')) relPath += 'index.html';

  const filePath = path.normalize(path.join(SITE_DIR, relPath));
  const siteRoot = SITE_DIR.endsWith(path.sep) ? SITE_DIR : SITE_DIR + path.sep;
  if (filePath !== SITE_DIR && !filePath.startsWith(siteRoot)) {
    res.status(403).end('Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const insideData = filePath.startsWith(path.join(SITE_DIR, 'data') + path.sep);
  const insideModules = filePath.includes(path.sep + 'node_modules' + path.sep);
  const allowed = (PUBLIC_PATHS.has(relPath) || (PUBLIC_EXTS.has(ext) && !insideData)) && !insideModules;
  if (!allowed) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }

  // Admin dashboard: served ONLY to an authenticated admin. Typing the URL
  // by hand without a valid session redirects to the admin login page.
  if (filePath === path.join(SITE_DIR, 'admin.html')) {
    const hadCookie = !!parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!adminSessionFromRequest(req)) {
      res.setHeader('Location', '/admin-login.html' + (hadCookie ? '?expired=1' : ''));
      res.status(302).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    res.type(MIME[ext] || 'application/octet-stream');
    res.send(data);
  });
});

// ── Boot ────────────────────────────────────────────────────────────────
async function boot() {
  await initStore();
  suppressWelcomeBacklog();

  // One-time data migration: product images used positional slots
  // ("product_3" = 3rd product), which broke whenever products were added,
  // removed or reordered (images jumped between products and "deleted"
  // images reappeared on neighbours). Slots are now keyed by product id.
  if (migrateProductSlotMedia(STORE)) {
    console.log('  Media:    migrated positional product image slots → product-id slots');
    saveDB(STORE);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    const addr = server.address();
    // The callback can still fire after a failed bind — say nothing here
    // and let the 'error' handler below explain what went wrong.
    if (!addr || typeof addr !== 'object') return;
    const boundPort = addr.port;
    const config = loadConfig();
    const nets = require('os').networkInterfaces();
    const addresses = [];
    Object.values(nets).forEach(ifaces => {
      (ifaces || []).forEach(iface => {
        if (iface.family === 'IPv4' && !iface.internal) addresses.push(iface.address);
      });
    });

    console.log('VIVISKINCARE Express server running');
    console.log('  Local:    http://localhost:' + boundPort + '/index.html');
    console.log('  Admin:    http://localhost:' + boundPort + '/admin.html');
    console.log('  API:      http://localhost:' + boundPort + '/api/health');
    if (addresses.length) console.log('  Network:  http://' + addresses[0] + ':' + boundPort + '/index.html');
    if (supabaseConfigured()) {
      console.log('  Storage:  Supabase ' + (store.transport ? store.transport.name : 'unreachable') + ' (' + SUPABASE_CONFIG.projectUrl + ')'
        + (store.healthy ? ' — AUTHORITATIVE' : ' — UNREACHABLE, serving from the local cache'));
    } else if (SUPABASE_CONFIG.poolerPasswordPlaceholder || SUPABASE_CONFIG.dbPasswordPlaceholder) {
      console.log('  Storage:  local cache only — Supabase NOT configured. supabase-config.json still has the');
      console.log('            [YOUR_PASSWORD] placeholder. The project database password comes from:');
      console.log('            Supabase Dashboard → Project Settings → Database → Connection string →');
      console.log('            the "Session pooler" tab. Paste it into the pooler block of');
      console.log('            supabase-config.json (host aws-0-eu-central-1.pooler.supabase.com).');
      console.log('            The direct db.<ref>.supabase.co host is IPv6-only, so the pooler is the');
      console.log('            route that works from an IPv4-only network.');
    } else {
      console.log('  Storage:  local cache only (server-side persistence) — Supabase not configured');
    }
    if (storageConfigured()) {
      console.log('  Images:   Supabase Storage bucket "' + storageBucket() + '"');
    } else {
      console.log('  Images:   inline in state document — Supabase Storage NOT configured (add serviceKey to supabase-config.json or SUPABASE_SERVICE_ROLE_KEY)');
    }
    if (config.publicKey && config.secretKey) {
      console.log('  Paystack: configured (' + config.currency + ') — payments active');
    } else if (config.publicKey) {
      console.log('  Paystack: public key set but NO secret key — payments shown but NOT verified');
    } else {
      console.log('  Paystack: not configured — add keys to paystack-config.json to accept payments');
    }
    console.log('  Admin:    PIN login enabled — session cookie expires after 8 h');
    console.log('  Auth:     customer login via Supabase Auth' + (supabaseAuth ? ' (configured)' : ' — not configured (projectUrl / publishableKey missing in supabase-config.json)'));
    const mail = emailer.mailStatus();
    if (mail.configured) {
      console.log('  Email:    ' + (mail.mode === 'outbox'
        ? 'outbox mode — messages are written to ' + mail.outboxFile
        : 'SMTP ' + mail.host + ':' + mail.port + ' from ' + mail.from) + ' — order and newsletter e-mails active');
    } else {
      console.log('  Email:    not configured — set SMTP_HOST and MAIL_FROM to send order and newsletter e-mails');
    }
  });

  // A port clash used to kill the process with "Cannot read properties of
  // null (reading 'port')" — say what actually went wrong instead.
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error('Cannot start: port ' + PORT + ' is already in use.');
      console.error('  Another VIVISKINCARE instance is probably still running — stop it and retry,');
      console.error('  or start this one on another port:  set PORT=8081  then  npm start');
    } else {
      console.error('Server error:', (err && err.message) || err);
    }
    process.exit(1);
  });
}

// Boot — only start the long-running server locally, not on Vercel
// (Vercel routes requests to api/index.js which exports the Express app).
if (process.env.VERCEL !== '1') {
  boot().catch((err) => {
    console.error('Boot failed:', err);
    process.exit(1);
  });
}

module.exports = app;
