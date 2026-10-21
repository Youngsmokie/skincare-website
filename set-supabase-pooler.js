#!/usr/bin/env node
'use strict';
/**
 * VIVISKINCARE — store the Supabase database password for the pooler
 *
 *   node set-supabase-pooler.js              interactive (the password is hidden while typing)
 *   node set-supabase-pooler.js --password X  non-interactive (leaves it in shell history)
 *
 * Why the pooler and not the direct database host:
 *   Supabase publishes db.<ref>.supabase.co as an IPv6-only DNS record. On
 *   an IPv4-only network getaddrinfo() filters the AAAA out and the
 *   connection fails with ENOTFOUND — the password cannot fix that. The
 *   connection pooler (aws-0-<region>.pooler.supabase.com) is fronted by
 *   IPv4, so it works from such a network. The username MUST carry the
 *   project ref — Supavisor resolves the tenant from it, and a bare
 *   `postgres` is refused with "no tenant identifier provided".
 *
 * Where to find the password:
 *   Supabase Dashboard → Project Settings → Database → Connection string →
 *   the "Session pooler" tab. It shows:
 *   postgresql://postgres.ascpkbrkbkotyuemdpge:<PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres
 *   If the password is not displayed, set one with "Reset database password"
 *   (that changes it for the whole project).
 *
 * What it does:
 *   1. Stores the password in supabase-config.json (gitignored, never served
 *      over HTTP) together with the pooler host/port/user.
 *   2. Proves the connection works.
 *   3. Optionally pushes the current store up — as a UNION, so nothing that
 *      is already in the database is lost.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { loadConfig, savePoolerSettings } = require('./supabase-config');
const { createPostgresTransport } = require('./supabase-postgres');
const { unionStores, hydrateDB } = require('./store-merge');

const SITE_DIR = __dirname;
const DB_FILE = path.join(SITE_DIR, 'data', 'db.json');

// Discovered by probing every Supabase region: only this one recognises
// the project. The pooler hostname is region-scoped.
const DEFAULT_REGION = 'eu-central-1';
const DEFAULT_USER = 'postgres.ascpkbrkbkotyuemdpge';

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

async function main() {
  const args = process.argv.slice(2);
  const pwIdx = args.indexOf('--password');
  let password = '';

  const cfg = loadConfig();
  const projectUrl = cfg.projectUrl || '';
  const ref = (projectUrl.match(/https?:\/\/([a-z0-9]+)\./i) || [])[1] || '';
  const user = ref ? 'postgres.' + ref : DEFAULT_USER;

  if (pwIdx !== -1 && args[pwIdx + 1]) {
    password = String(args[pwIdx + 1]).trim();
    console.error('Note: passing --password leaves it in your shell history — interactive mode is safer.');
  } else {
    console.log('Supabase Dashboard → Project Settings → Database → Connection string →');
    console.log('the "Session pooler" tab. Copy the password out of the connection string.\n');
    password = await askHidden('Database password: ');
  }

  if (!password) {
    console.error('Error: no password entered. Nothing was saved.');
    process.exit(1);
  }
  if (/^\[.*\]$/.test(password) || /^your[-_ ]/i.test(password)) {
    console.error('Error: that is still a placeholder. Nothing was saved.');
    process.exit(1);
  }

  const host = 'aws-0-' + DEFAULT_REGION + '.pooler.supabase.com';
  savePoolerSettings({
    host: host,
    port: 5432,
    database: 'postgres',
    user: user,
    password: password,
    ssl: true
  });
  console.log('✔ Stored the pooler settings in supabase-config.json (server-only, gitignored).');
  console.log('    host ' + host + ':5432   user ' + user);
  password = '';

  // Prove it works.
  const fresh = loadConfig();
  const profile = fresh.pooler;
  const transport = createPostgresTransport({
    name: 'supabase-pooler',
    host: profile.host,
    port: profile.port,
    database: profile.database,
    user: profile.user,
    password: profile.password,
    ssl: profile.ssl === false ? false : { rejectUnauthorized: false }
  });

  try {
    await transport.probe();
    console.log('✔ Connected to Supabase through the pooler.');
  } catch (e) {
    console.log('✖ The connection failed: ' + String(e.message || e).split('\n')[0]);
    console.log('  The password is still saved — correct it and run this again.');
    console.log('  Common causes: the password belongs to the "postgres" role, and the');
    console.log('  username must be "postgres.<project-ref>".');
    process.exit(1);
  }

  // Offer to push the current store up.
  if (fs.existsSync(DB_FILE)) {
    const push = (await ask('Push the current data/db.json up to Supabase now? [y/N] ')).toLowerCase();
    if (push === 'y' || push === 'yes') {
      try {
        const local = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        let outgoing = local;
        let remote = null;
        try {
          const state = await transport.loadState();
          if (state && state.db) remote = state.db;
        } catch (e) {
          console.log('  (could not read the current row: ' + e.message + ')');
        }
        if (remote) {
          // A UNION, never a replace — whatever is already in the database
          // stays there.
          outgoing = unionStores(remote, local);
          console.log('  Merged with the row already in Supabase (union — nothing is dropped).');
        }
        outgoing.updatedAt = outgoing.updatedAt || new Date().toISOString();
        await transport.saveState(outgoing);
        console.log('✔ Pushed the store to Supabase (' + (outgoing.products || []).length + ' products, '
          + (outgoing.orders || []).length + ' orders, ' + (outgoing.subscribers || []).length + ' subscribers).');
      } catch (e) {
        console.error('Push failed:', e.message);
        process.exit(1);
      }
    }
  }

  console.log('\nNext steps:');
  console.log('  1. Restart the server:  npm start');
  console.log('  2. The boot line should read "Storage: Supabase supabase-pooler ... — AUTHORITATIVE".');
  console.log('  3. Check it:  npm run verify:supabase');
}

main().catch((e) => {
  console.error('Failed:', e.message || e);
  process.exit(1);
});
