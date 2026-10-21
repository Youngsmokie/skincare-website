#!/usr/bin/env node
'use strict';
/**
 * VIVISKINCARE — store a Supabase service-role key (server-side only)
 *
 *   node set-supabase-key.js              interactive (the key is hidden while typing)
 *   node set-supabase-key.js --key <key>  non-interactive (leaves the key in shell history)
 *
 * Why a service-role key and not the database password:
 *   Supabase publishes the direct database host (db.<ref>.supabase.co) as an
 *   IPv6-only DNS record. On an IPv4-only network getaddrinfo() filters it
 *   out and the TCP connection fails with ENOTFOUND — the password cannot
 *   fix that. The REST API (<ref>.supabase.co/rest/v1) has IPv4 addresses,
 *   so the app reaches the same tables over HTTPS with a service-role key.
 *   That key bypasses RLS exactly like the postgres superuser the direct
 *   connection used, so the store stays private; it never leaves the server
 *   and is never sent to a browser.
 *
 * Where to find the key:
 *   Supabase Dashboard → Project Settings → API Keys → "secret" key (sb_secret_...)
 *
 * What it does:
 *   1. Validates and stores the key in supabase-config.json (gitignored).
 *   2. Probes the REST API to prove the key and the table are both usable.
 *   3. Optionally pushes the current data/db.json up to Supabase.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { createRestTransport } = require('./supabase-rest');
const { unionStores } = require('./store-merge');

const SITE_DIR = __dirname;
const CONFIG_FILE = path.join(SITE_DIR, 'supabase-config.json');
const DB_FILE = path.join(SITE_DIR, 'data', 'db.json');

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true === process.stdin.isTTY });
    if (process.stdin.isTTY && rl._writeToOutput) rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(String(answer).trim());
    });
  });
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(String(answer).trim()); });
  });
}

function readConfig() {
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

// A Supabase secret key is "sb_secret_..."; a legacy service-role key is a
// JWT. Anything else is almost certainly the wrong string.
function looksLikeAKey(key) {
  if (!key) return false;
  if (/^sb_secret_[A-Za-z0-9._-]+$/.test(key)) return true;
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return true;
  return false;
}

async function main() {
  const args = process.argv.slice(2);
  const keyIdx = args.indexOf('--key');
  let key = '';

  if (keyIdx !== -1 && args[keyIdx + 1]) {
    key = String(args[keyIdx + 1]).trim();
    console.error('Note: passing --key leaves the key in your shell history — interactive mode is safer.');
  } else {
    console.log('Supabase Dashboard → Project Settings → API Keys → copy the "secret" key (sb_secret_...).\n');
    key = await askHidden('Paste the service-role key: ');
  }

  if (!looksLikeAKey(key)) {
    console.error('Error: that does not look like a Supabase service-role key (expected sb_secret_... ). Nothing was saved.');
    process.exit(1);
  }

  const cfg = readConfig();
  if (!cfg.projectUrl) {
    console.error('Error: supabase-config.json has no projectUrl. Add it first and run this again.');
    process.exit(1);
  }
  cfg.serviceKey = key;

  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.error('Error: could not write supabase-config.json:', e.message);
    process.exit(1);
  }
  console.log('✔ Stored the service-role key in supabase-config.json (server-only, gitignored).');

  // Prove the key actually works against the live project.
  const transport = createRestTransport({ projectUrl: cfg.projectUrl, serviceKey: key, publishableKey: cfg.publishableKey });
  let ok = false;
  try {
    await transport.probe();
    ok = true;
    console.log('✔ The key works — the REST API answered.');
  } catch (e) {
    console.log('✖ The key did not work: ' + e.message);
    if (e.hint) console.log('  ' + e.hint);
    console.log('  The key is still saved — fix it and restart the server, or re-run this script.');
    process.exit(1);
  }

  // Offer to push the local store up.
  if (fs.existsSync(DB_FILE)) {
    const push = (await ask('Push the current data/db.json up to Supabase now? [y/N] ')).toLowerCase();
    if (push === 'y' || push === 'yes') {
      try {
        const store = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        // A UNION, not a replace: whatever is already stored in Supabase
        // stays there. Pushing the local file over the row used to roll
        // the database back to whatever this machine happened to have.
        let outgoing = store;
        let remote = null;
        try {
          const state = await transport.loadState();
          if (state && state.db) remote = state.db;
        } catch (e) {
          console.log('  (could not read the current row: ' + e.message + ')');
        }
        if (remote) {
          outgoing = unionStores(remote, store);
          console.log('  Merged with the row already in Supabase (union — nothing is dropped).');
        }
        outgoing.updatedAt = outgoing.updatedAt || new Date().toISOString();
        await transport.saveState(outgoing);
        console.log('✔ Pushed data/db.json (' + ((outgoing.products || []).length) + ' products, '
          + ((outgoing.orders || []).length) + ' orders, ' + ((outgoing.subscribers || []).length) + ' subscribers) to Supabase.');
      } catch (e) {
        console.error('Push failed:', e.message);
        if (e.hint) console.error('  ' + e.hint);
        process.exit(1);
      }
    }
  }

  console.log('\nNext steps:');
  console.log('  1. Restart the server:  npm start');
  console.log('  2. Check the storage line in the boot output — it should say "supabase-rest".');
  console.log('  3. Open http://localhost:8080/api/health — "store" should be "supabase-rest".');
  if (!ok) process.exit(1);
}

main().catch((e) => {
  console.error('Failed:', e.message || e);
  process.exit(1);
});
