'use strict';
/**
 * VIVISKINCARE — admin authentication primitives (server-side only).
 *
 * Shared by app.js (request handling) and set-admin-pin.js (first PIN setup).
 * This module NEVER returns or stores anything the browser may see:
 *  - PINs are hashed with scrypt (salted, memory-hard) before storage.
 *  - Sessions are HMAC-SHA256-signed tokens carried in an HttpOnly cookie;
 *    the signing secret lives in SESSION_SECRET / data/session-secret only.
 *
 * No dependencies beyond Node's crypto — nothing new to install.
 */

const crypto = require('crypto');

// ── PIN format ──────────────────────────────────────────────────────────
const PIN_RE = /^\d{6}$/;

function validPinFormat(pin) {
  return typeof pin === 'string' && PIN_RE.test(pin);
}

// ── Hashing (scrypt) ────────────────────────────────────────────────────
// Encoded format: scrypt$N$r$p$saltHex$hashHex
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 64;

function hashPin(pin) {
  if (!validPinFormat(pin)) throw new Error('PIN must be exactly 6 digits');
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(pin), salt, KEY_LEN, SCRYPT_OPTS);
  return [
    'scrypt',
    SCRYPT_OPTS.N,
    SCRYPT_OPTS.r,
    SCRYPT_OPTS.p,
    salt.toString('hex'),
    derived.toString('hex')
  ].join('$');
}

function verifyPin(pin, stored) {
  if (!validPinFormat(pin) || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const opts = { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]), maxmem: 64 * 1024 * 1024 };
  if (!Number.isInteger(opts.N) || !Number.isInteger(opts.r) || !Number.isInteger(opts.p)) return false;
  let expected;
  try {
    expected = Buffer.from(parts[5], 'hex');
  } catch (e) {
    return false;
  }
  if (!expected.length) return false;
  let actual;
  try {
    actual = crypto.scryptSync(String(pin), Buffer.from(parts[4], 'hex'), expected.length, opts);
  } catch (e) {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// ── Session tokens (HMAC-signed, stateless) ─────────────────────────────
// Format: base64url(json payload) + '.' + base64url(HMAC-SHA256(payload))
function createSessionToken(secret, expiresAtMs) {
  if (!secret || String(secret).length < 32) throw new Error('Session secret missing or too short');
  const now = Date.now();
  const payload = Buffer.from(JSON.stringify({ v: 1, iat: now, exp: expiresAtMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifySessionToken(secret, token) {
  if (!secret || typeof token !== 'string') return null;
  const idx = token.indexOf('.');
  if (idx <= 0 || idx !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac('sha256', String(secret)).update(payloadB64).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number') return null;
  if (payload.exp <= Date.now()) return null; // expired
  return payload;
}

// ── Cookies ─────────────────────────────────────────────────────────────
function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  header.split(';').forEach(pair => {
    const eq = pair.indexOf('=');
    if (eq === -1) return;
    const k = pair.slice(0, eq).trim();
    const v = pair.slice(eq + 1).trim();
    if (k) out[k] = v;
  });
  return out;
}

// ── Brute-force rate limiting ───────────────────────────────────────────
// Two layers for a single-admin system:
//   per-IP:   maxFails consecutive failures inside windowMs → lock lockMs
//   global:   globalMaxFails consecutive failures across all IPs → global lock
//             (defeats rotating source addresses against a 6-digit PIN)
class BruteRateLimiter {
  constructor(opts) {
    const o = opts || {};
    this.maxFails = o.maxFails || 5;
    this.windowMs = o.windowMs || 15 * 60 * 1000;
    this.lockMs = o.lockMs || 5 * 60 * 1000;
    this.globalMaxFails = o.globalMaxFails || 20;
    this.globalLockMs = o.globalLockMs || 15 * 60 * 1000;
    this.byIp = new Map();
    this.global = { fails: 0, lockedUntil: 0 };
    // Periodic cleanup so a long-running server never grows unbounded.
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [ip, rec] of this.byIp) {
        if (rec.lockedUntil <= now && now - rec.lastFail > this.windowMs) this.byIp.delete(ip);
      }
    }, 5 * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  _entry(ip) {
    const now = Date.now();
    let rec = this.byIp.get(ip);
    if (!rec) {
      rec = { fails: 0, lastFail: 0, lockedUntil: 0 };
      this.byIp.set(ip, rec);
    }
    if (rec.lockedUntil && rec.lockedUntil <= now) {
      // Lock served out — start a fresh window.
      rec.fails = 0;
      rec.lockedUntil = 0;
    }
    if (rec.fails > 0 && now - rec.lastFail > this.windowMs) {
      rec.fails = 0; // window decayed
    }
    return rec;
  }

  /** @returns {{locked:boolean, retryAfter:number, scope:string}} retryAfter in seconds */
  status(ip) {
    const now = Date.now();
    if (this.global.lockedUntil > now) {
      return { locked: true, retryAfter: Math.ceil((this.global.lockedUntil - now) / 1000), scope: 'global' };
    }
    const rec = this._entry(ip);
    if (rec.lockedUntil > now) {
      return { locked: true, retryAfter: Math.ceil((rec.lockedUntil - now) / 1000), scope: 'ip' };
    }
    return { locked: false, retryAfter: 0, scope: '' };
  }

  remaining(ip) {
    const rec = this._entry(ip);
    return Math.max(0, this.maxFails - rec.fails);
  }

  /** Register a failed attempt. Returns the resulting status(). */
  fail(ip) {
    const now = Date.now();
    const rec = this._entry(ip);
    rec.fails += 1;
    rec.lastFail = now;
    if (rec.fails >= this.maxFails && !rec.lockedUntil) {
      rec.lockedUntil = now + this.lockMs;
    }
    this.global.fails += 1;
    if (this.global.fails >= this.globalMaxFails && !this.global.lockedUntil) {
      this.global.lockedUntil = now + this.globalLockMs;
      this.global.fails = 0;
      console.warn('[admin-auth] Global lockout engaged after', this.globalMaxFails, 'failed PIN attempts');
    }
    return this.status(ip);
  }

  /** A successful login clears the counters for that IP and the global one. */
  success(ip) {
    this.byIp.delete(ip);
    this.global.fails = 0;
    this.global.lockedUntil = 0;
  }
}

module.exports = {
  validPinFormat,
  hashPin,
  verifyPin,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  BruteRateLimiter
};
