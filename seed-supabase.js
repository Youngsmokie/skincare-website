#!/usr/bin/env node
'use strict';
/**
 * VIVISKINCARE — push the local store up to Supabase (non-destructive)
 *
 *   npm run seed:supabase
 *
 * Uploads the current local cache (data/db.json) into the
 * viviskincare_state row in Supabase.
 *
 * It is a UNION, not a replace: whatever is already stored in Supabase
 * stays there, and the local records are added on top. That matters —
 * this command used to overwrite the row with the local file, so running
 * it from a machine with a stale cache would silently roll the database
 * back.
 *
 * If you really do want to replace the row, use the admin panel's
 * Import action, which is explicit and authenticated.
 *
 * Config comes from the same shared loader the server uses
 * (supabase-config.js): the direct host, the pooler, or the REST API.
 */

const fs = require('fs');
const path = require('path');
const { loadConfig, connectionProfiles } = require('./supabase-config');
const { createPostgresTransport } = require('./supabase-postgres');
const { createRestTransport } = require('./supabase-rest');
const { unionStores, recordCounts } = require('./store-merge');

const SITE_DIR = __dirname;
const DB_FILE = path.join(SITE_DIR, 'data', 'db.json');

(async () => {
  const cfg = loadConfig();

  if (!fs.existsSync(DB_FILE)) {
    console.error('No data/db.json found to push. Run the server once so it creates one.');
    process.exit(1);
  }
  let local;
  try {
    local = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error('data/db.json is not valid JSON:', e.message);
    process.exit(1);
  }

  // Find a transport that actually works.
  const candidates = [];
  connectionProfiles(cfg).forEach((p) => { const t = createPostgresTransport(p); if (t) candidates.push(t); });
  const rest = createRestTransport(cfg);
  if (rest.configured) candidates.push(rest);

  if (!candidates.length) {
    console.error('No usable Supabase transport is configured.');
    console.error('  Add the database password:  node set-supabase-pooler.js');
    console.error('  or a service-role key:     node set-supabase-key.js');
    process.exit(1);
  }

  let transport = null;
  for (const t of candidates) {
    try {
      await t.probe();
      console.log('Connected over ' + t.name + '.');
      transport = t;
      break;
    } catch (e) {
      console.error('  ' + t.name + ' failed: ' + String(e.message || e).split('\n')[0]);
    }
  }
  if (!transport) {
    console.error('No transport could reach Supabase — nothing was pushed.');
    process.exit(1);
  }

  // Union with whatever is already there, so nothing is lost.
  let outgoing = local;
  try {
    const state = await transport.loadState();
    if (state && state.db) {
      outgoing = unionStores(state.db, local);
      console.log('Merged with the row already in Supabase (union — nothing is dropped).');
    } else {
      console.log('Supabase has no state row yet — the local store will be created there.');
    }
  } catch (e) {
    console.error('  Could not read the current row (' + e.message + ') — pushing the local store as-is.');
  }

  outgoing.updatedAt = outgoing.updatedAt || new Date().toISOString();
  try {
    await transport.saveState(outgoing);
  } catch (e) {
    console.error('Push failed:', e.message);
    process.exit(1);
  }

  const counts = recordCounts(outgoing);
  console.log('Pushed data/db.json to viviskincare_state over ' + transport.name + '.');
  console.log('  ' + JSON.stringify(counts));
  console.log('  updatedAt: ' + outgoing.updatedAt);
  process.exit(0);
})().catch((e) => {
  console.error('Seed failed:', e && e.message ? e.message : e);
  process.exit(1);
});
