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
const { loadConfig, connectionProfiles } = require('./supabase-config');
const { createPostgresTransport } = require('./supabase-postgres');
const { createRestTransport } = require('./supabase-rest');

const SITE_DIR = __dirname;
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

// Push the PIN hash to Supabase using the same shared config and the same
// transports the server uses (direct host, pooler, or REST) — so a
// pooler-only setup works here too.
async function pushToSupabase(pinHash) {
  const cfg = loadConfig();
  const candidates = [];
  connectionProfiles(cfg).forEach((p) => { const t = createPostgresTransport(p); if (t) candidates.push(t); });
  const rest = createRestTransport(cfg);
  if (rest.configured) candidates.push(rest);

  if (!candidates.length) {
    return { pushed: false, reason: 'No Supabase credentials configured — add the database password (node set-supabase-pooler.js) or a service-role key (node set-supabase-key.js)' };
  }

  let lastReason = '';
  for (const t of candidates) {
    try {
      await t.probe();
      await t.saveAdminPinHash(pinHash);
      return { pushed: true, transport: t.name };
    } catch (e) {
      lastReason = String(e.message || e).split('\n')[0];
      if (/relation .*admin_auth.* does not exist/i.test(lastReason)) {
        return { pushed: false, reason: 'Table public.admin_auth does not exist — run supabase-admin-pin.sql in the Supabase SQL Editor first' };
      }
    }
  }
  return { pushed: false, reason: lastReason || 'Supabase could not be reached' };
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

  // 1) Push to Supabase FIRST. If that write fails, the local copy stays
  //    newer than the row, and the server notices on the next sign-in and
  //    pushes it up — the reverse order left the OLD PIN in force with no
  //    sign that anything had gone wrong.
  const result = await pushToSupabase(hash);
  if (result.pushed) {
    console.log('✔ Stored salted PIN hash in Supabase table public.admin_auth (via ' + result.transport + ').');
  } else {
    console.log('• Supabase not updated: ' + result.reason);
    console.log('  The server will auto-sync the local hash up once Supabase is reachable.');
  }

  // 2) Always store the server-only local copy (data/ is gitignored).
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ADMIN_LOCAL_FILE, JSON.stringify({ pinHash: hash, updatedAt: new Date().toISOString(), source: 'set-admin-pin.js' }, null, 2), { encoding: 'utf8', mode: 0o600 });
  console.log('✔ Stored salted PIN hash in data/admin.json (server-only, gitignored).');

  console.log('\nNext steps:');
  console.log('  1. Restart the server if it is running:  npm start');
  console.log('  2. Open http://localhost:8080/admin-login.html and sign in with your PIN.');
}

main().catch((e) => {
  console.error('Failed to set the admin PIN:', e.message || e);
  process.exit(1);
});
