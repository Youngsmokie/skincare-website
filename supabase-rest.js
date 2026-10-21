'use strict';
/**
 * VIVISKINCARE — Supabase REST (PostgREST) transport
 *
 * Why this exists: Supabase publishes the direct database host
 * (db.<ref>.supabase.co) as an IPv6-only DNS record. On an IPv4-only
 * machine getaddrinfo() filters that record out and the connection fails
 * with ENOTFOUND — the app can never reach Postgres over TCP, no matter
 * how correct the password is. The REST API (<ref>.supabase.co/rest/v1)
 * is fronted by Cloudflare and has IPv4 addresses, so the same tables
 * are reachable over HTTPS.
 *
 * Credentials: the REST transport needs a service-role key. It bypasses
 * RLS exactly like the postgres superuser the direct connection used, so
 * the store (orders, customer e-mails, ...) stays private — the key lives
 * only on the server and is never sent to a browser.
 *
 * The transport mirrors the Postgres one:
 *   probe()          -> boolean
 *   loadState()      -> { db, updatedAt } | null
 *   saveState(db)    -> void
 *   loadAdminRecord()-> { pinHash, updatedAt } | null
 *   saveAdminPinHash(hash) -> void
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const STATE_TABLE = 'viviskincare_state';
const ADMIN_TABLE = 'admin_auth';

// PostgREST error codes we can turn into a useful instruction.
const PGRST_CODES = {
  PGRST205: 'the table public.' + STATE_TABLE + ' does not exist — run supabase.sql in the Supabase SQL editor',
  PGRST202: 'the table public.' + ADMIN_TABLE + ' does not exist — run supabase-admin-pin.sql in the Supabase SQL editor'
};

function restConfigured(cfg) {
  return !!(cfg && cfg.projectUrl && cfg.serviceKey);
}

function request(cfg, method, pathname, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(cfg.projectUrl).replace(/\/+$/, '') + '/rest/v1' + pathname);
    } catch (e) {
      reject(new Error('Invalid Supabase projectUrl: ' + e.message));
      return;
    }
    const key = cfg.serviceKey || cfg.publishableKey || '';
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers = {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json'
    };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    if (extraHeaders) Object.assign(headers, extraHeaders);

    // The protocol follows the projectUrl, so a local mock or a proxy on
    // plain HTTP works the same way the real HTTPS endpoint does.
    const secure = u.protocol !== 'http:';
    const client = secure ? https : http;
    const req = client.request({
      hostname: u.hostname,
      port: u.port ? Number(u.port) : (secure ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) {
          let parsed = null;
          if (data) {
            try { parsed = JSON.parse(data); } catch (e) { parsed = null; }
          }
          resolve({ status, data: parsed });
          return;
        }
        let hint = '';
        let code = '';
        try {
          const j = JSON.parse(data);
          code = String(j.code || '');
          hint = String(j.message || j.hint || '');
        } catch (e) { hint = data.slice(0, 300); }
        const err = new Error('Supabase REST ' + status + (code ? ' (' + code + ')' : '') + ': ' + hint);
        err.status = status;
        err.code = code;
        if (PGRST_CODES[code]) err.hint = PGRST_CODES[code];
        reject(err);
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('Supabase REST timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

function createRestTransport(cfg) {
  return {
    name: 'supabase-rest',
    configured: restConfigured(cfg),
    lastError: null,

    async probe() {
      try {
        await request(cfg, 'GET', '/' + STATE_TABLE + '?id=eq.1&select=id');
        this.lastError = null;
        return true;
      } catch (e) {
        this.lastError = e.hint ? e.message + ' — ' + e.hint : e.message;
        throw e;
      }
    },

    async loadState() {
      const res = await request(cfg, 'GET', '/' + STATE_TABLE + '?id=eq.1&select=db,updated_at');
      const row = Array.isArray(res.data) ? res.data[0] : null;
      if (!row || !row.db) return null;
      return { db: row.db, updatedAt: row.updated_at || null };
    },

    async saveState(db) {
      await request(
        cfg, 'POST', '/' + STATE_TABLE + '?on_conflict=id',
        { id: 1, db, updated_at: new Date().toISOString() },
        { Prefer: 'resolution=merge-duplicates,return=minimal' }
      );
    },

    async loadAdminRecord() {
      const res = await request(cfg, 'GET', '/' + ADMIN_TABLE + '?id=eq.1&select=pin_hash,updated_at');
      const row = Array.isArray(res.data) ? res.data[0] : null;
      if (!row || !row.pin_hash) return null;
      return { pinHash: row.pin_hash, updatedAt: row.updated_at, source: 'supabase' };
    },

    async saveAdminPinHash(pinHash) {
      await request(
        cfg, 'POST', '/' + ADMIN_TABLE + '?on_conflict=id',
        { id: 1, pin_hash: pinHash, updated_at: new Date().toISOString() },
        { Prefer: 'resolution=merge-duplicates,return=minimal' }
      );
    }
  };
}

module.exports = { createRestTransport, restConfigured, STATE_TABLE, ADMIN_TABLE };
