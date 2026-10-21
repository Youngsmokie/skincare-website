#!/usr/bin/env node
'use strict';
/**
 * VIVISKINCARE — first-time admin PIN setup (runs ONLY on the server/machine
 * that hosts the site, never in a browser).
 *
 *   node set-admin-pin.js               interactive (PIN hidden while typing)
 *   node set-admin-pin.js --pin 123456  non-interactive (avoid on shared
 *                                       machines — visible in shell history)
 *
 * What it does:
 *   1. Asks for a 6-digit PIN twice and validates it.
 *   2. Hashes it with scrypt (salted) via admin-auth-lib.js — the plain PIN
 *      is never written anywhere.
 *   3. Stores the hash in Supabase table public.admin_auth when the project
 *      is reachable (run supabase-admin-pin.sql first), and always mirrors
 *      it to the server-only file data/admin.json (gitignored) as the
 *      offline fallback.
 *
 * The app server prefers the Supabase row and auto-syncs a local record up
 * once Supabase is reachable, so it is safe to run this while Supabase is
 * down and run the SQL later.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { validPinFormat, hashPin } = require('./admin-auth-lib');

const SITE_DIR = __dirname;
const SUPABASE_CONFIG_FILE = path.join(SITE_DIR, 'supabase-config.json');
const DATA_DIR = path.join(SITE_DIR, 'data');
const ADMIN_LOCAL_FILE = path.join(DATA_DIR, 'admin.json');

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true === process.stdin.isTTY });
    if (process.stdin.isTTY && rl._writeToOutput) rl._writeToOutput = () => {}; // hide typed characters
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(String(answer).trim());
    });
  });
}

function askVisible(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(String(answer).trim()); });
  });
}

// Same supabase-config.json / DATABASE_URL loading as app.js (server-only files).
function loadSupabaseDbConfig() {
  let base = null;
  try {
    if (fs.existsSync(SUPABASE_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SUPABASE_CONFIG_FILE, 'utf8'));
      if (parsed.db && parsed.db.host) base = parsed.db;
    }
  } catch (e) {
    console.error('Could not read supabase-config.json:', e.message);
  }
  if (process.env.DATABASE_URL) {
    try {
      const u = new URL(process.env.DATABASE_URL);
      base = {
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

async function pushToSupabase(pinHash) {
  const db = loadSupabaseDbConfig();
  if (!db || !db.host || !db.user || isPlaceholderSecret(db.password)) {
    return { pushed: false, reason: 'Supabase db password not set (supabase-config.json still has the [YOUR_PASSWORD] placeholder, or the file / DATABASE_URL is missing)' };
  }
  let Pool;
  try {
    ({ Pool } = require('pg'));
  } catch (e) {
    return { pushed: false, reason: 'pg module not installed — run npm install first' };
  }
  const pool = new Pool({
    host: db.host,
    port: Number(db.port) || 5432,
    database: db.database || 'postgres',
    user: db.user,
    password: db.password,
    ssl: db.ssl === false ? false : { rejectUnauthorized: false },
    max: 2,
    connectionTimeoutMillis: 10000
  });
  try {
    await pool.query(
      `INSERT INTO public.admin_auth (id, pin_hash, updated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, updated_at = now()`,
      [pinHash]
    );
    return { pushed: true };
  } catch (e) {
    let reason = e.message;
    if (/relation .*admin_auth.* does not exist/i.test(e.message)) {
      reason = 'Table public.admin_auth does not exist — run supabase-admin-pin.sql in the Supabase SQL Editor first';
    }
    return { pushed: false, reason };
  } finally {
    try { await pool.end(); } catch (e) { /* ignore */ }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const pinArgIdx = args.indexOf('--pin');
  let pin = '';

  if (pinArgIdx !== -1 && args[pinArgIdx + 1]) {
    pin = String(args[pinArgIdx + 1]).trim();
    console.error('Note: passing --pin leaves the PIN in your shell history — interactive mode is safer.');
  } else {
    pin = await askHidden('Choose a 6-digit admin PIN: ');
  }

  if (!validPinFormat(pin)) {
    console.error('Error: the PIN must be exactly 6 digits (000000-999999). Nothing was saved.');
    process.exit(1);
  }

  if (pinArgIdx === -1) {
    const again = await askHidden('Confirm the 6-digit PIN: ');
    if (again !== pin) {
      console.error('Error: the PINs did not match. Nothing was saved.');
      process.exit(1);
    }
  }

  // Reject trivially weak PINs (all same digit, sequential runs, or a
  // common year/pin patterns are the first things a brute-force tries).
  const weak = new Set(['000000', '111111', '222222', '333333', '444444', '555555', '666666', '777777', '888888', '999999',
    '123456', '654321', '123121', '112233', '010101', '121212', '654321', '111222', '123321']);
  if (weak.has(pin)) {
    console.error('Error: that PIN is too easy to guess (sequential/repeated digits). Choose something less obvious.');
    process.exit(1);
  }

  const hash = hashPin(pin); // scrypt with random salt — plain PIN is never stored
  pin = '';

  // 1) Always store the server-only local copy (data/ is gitignored).
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ADMIN_LOCAL_FILE, JSON.stringify({ pinHash: hash, updatedAt: new Date().toISOString(), source: 'set-admin-pin.js' }, null, 2), { encoding: 'utf8', mode: 0o600 });
  console.log('✔ Stored salted PIN hash in data/admin.json (server-only, gitignored).');

  // 2) Push to Supabase when reachable.
  const result = await pushToSupabase(hash);
  if (result.pushed) {
    console.log('✔ Stored salted PIN hash in Supabase table public.admin_auth.');
  } else {
    console.log('• Supabase not updated: ' + result.reason);
    console.log('  The server will auto-sync the local hash up once Supabase is reachable.');
  }

  console.log('\nNext steps:');
  console.log('  1. Restart the server if it is running:  npm start');
  console.log('  2. Open http://localhost:8080/admin-login.html and sign in with your PIN.');
}

main().catch((e) => {
  console.error('Failed to set the admin PIN:', e.message || e);
  process.exit(1);
});
