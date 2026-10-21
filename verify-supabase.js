#!/usr/bin/env node
'use strict';
/**
 * VIVISKINCARE — check the Supabase connection (READ-ONLY)
 *
 *   npm run verify:supabase
 *
 * Answers, without changing anything:
 *   • which transport can actually reach the database from this machine
 *   • what the row in Supabase currently holds
 *   • what the local cache holds
 *   • where the two differ, and which records would be added or are
 *     missing on either side
 *
 * It never writes — not to Supabase, not to data/db.json. If the two
 * sides differ, it tells you what to run next rather than doing it.
 */

const fs = require('fs');
const path = require('path');
const { loadConfig, connectionProfiles } = require('./supabase-config');
const { createPostgresTransport } = require('./supabase-postgres');
const { createRestTransport } = require('./supabase-rest');
const { recordCounts, unionStores, hydrateDB } = require('./store-merge');

const SITE_DIR = __dirname;
const DB_FILE = path.join(SITE_DIR, 'data', 'db.json');

const COUNTED = ['products', 'orders', 'subscribers', 'reviews', 'media', 'coupons', 'blogPosts', 'projects', 'messages', 'campaigns', 'notifyRequests', 'abandonedCarts'];

function readLocal() {
  try {
    if (!fs.existsSync(DB_FILE)) return null;
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return db && typeof db === 'object' ? db : null;
  } catch (e) {
    console.log('  Could not read data/db.json: ' + e.message);
    return null;
  }
}

function counts(db) {
  const c = recordCounts(db);
  COUNTED.forEach((k) => { if (!c[k]) c[k] = 0; });
  return c;
}

function idsOf(db, coll) {
  if (!db || !Array.isArray(db[coll])) return new Set();
  return new Set(db[coll].map((x) => (x && x.id !== undefined && x.id !== null) ? String(x.id) : null).filter(Boolean));
}

function diff(label, remote, local) {
  const lines = [];
  COUNTED.forEach((coll) => {
    const r = idsOf(remote, coll);
    const l = idsOf(local, coll);
    const onlyRemote = [...r].filter((id) => !l.has(id));
    const onlyLocal = [...l].filter((id) => !r.has(id));
    if (onlyRemote.length) lines.push('    ' + coll + ': ' + onlyRemote.length + ' only in ' + label + ' (' + onlyRemote.slice(0, 6).join(', ') + (onlyRemote.length > 6 ? ', …' : '') + ')');
    if (onlyLocal.length) lines.push('    ' + coll + ': ' + onlyLocal.length + ' only in the local cache (' + onlyLocal.slice(0, 6).join(', ') + (onlyLocal.length > 6 ? ', …' : '') + ')');
  });
  return lines;
}

(async () => {
  const cfg = loadConfig();

  console.log('VIVISKINCARE — Supabase check (read-only)');
  console.log('  project URL : ' + (cfg.projectUrl || 'NOT SET'));
  console.log('  publishable : ' + (cfg.publishableKey ? 'set' : 'NOT SET'));
  console.log('  service key : ' + (cfg.serviceKey ? 'set' : 'not set'));
  console.log('');

  // 1) Which transports are even configured?
  const profiles = connectionProfiles(cfg);
  const rest = createRestTransport(cfg);
  console.log('Configured transports:');
  profiles.forEach((p) => console.log('  • ' + p.name + '  ' + p.host + ':' + p.port + '  user ' + p.user));
  if (rest.configured) console.log('  • ' + rest.name + '  ' + cfg.projectUrl + '/rest/v1');
  if (!profiles.length && !rest.configured) {
    console.log('  (none — no password or service key is configured yet)');
  }
  console.log('');

  // 2) Which one actually works?
  const candidates = [];
  profiles.forEach((p) => { const t = createPostgresTransport(p); if (t) candidates.push(t); });
  if (rest.configured) candidates.push(rest);

  let active = null;
  for (const t of candidates) {
    try {
      await t.probe();
      console.log('  ✔ ' + t.name + ' is reachable');
      if (!active) active = t;
    } catch (e) {
      console.log('  ✖ ' + t.name + ' — ' + String(e.message || e).split('\n')[0]);
    }
  }
  console.log('');

  if (!active) {
    console.log('RESULT: no Supabase transport is reachable.');
    console.log('');
    console.log('To fix it:');
    console.log('  • Database password (for the pooler):');
    console.log('      Supabase Dashboard → Project Settings → Database → Connection string →');
    console.log('      the "Session pooler" tab. It shows:');
    console.log('      postgresql://postgres.ascpkbrkbkotyuemdpge:<PASSWORD>@aws-0-eu-central-1.pooler.supabase.com:5432/postgres');
    console.log('    Then run:  node set-supabase-pooler.js');
    console.log('  • Service-role key (optional, also enables Storage for image uploads):');
    console.log('      Supabase Dashboard → Project Settings → API Keys → "Secret key"');
    console.log('    Then run:  node set-supabase-key.js');
    process.exit(1);
  }

  // 3) What does each side hold?
  let remoteDoc = null;
  try {
    const state = await active.loadState();
    if (state && state.db) remoteDoc = state.db;
  } catch (e) {
    console.log('  Could not read the state row: ' + e.message);
  }
  const localDoc = readLocal();

  const rc = counts(remoteDoc);
  const lc = counts(localDoc);
  console.log('Records');
  console.log('  collection          Supabase    local cache');
  COUNTED.forEach((k) => {
    console.log('  ' + k.padEnd(20) + String(rc[k]).padStart(9) + String(lc[k]).padStart(14));
  });
  console.log('');

  if (!remoteDoc && !localDoc) {
    console.log('RESULT: nothing in Supabase and nothing in the local cache yet.');
    process.exit(0);
  }
  if (!remoteDoc) {
    console.log('RESULT: Supabase has no state row yet — the local cache holds everything.');
    console.log('        Start the server (npm start) and it will be pushed up, unchanged.');
    process.exit(0);
  }
  if (!localDoc) {
    console.log('RESULT: Supabase holds the store; there is no local cache (it is rebuilt on boot).');
    process.exit(0);
  }

  const differences = diff('Supabase', remoteDoc, localDoc);
  if (!differences.length) {
    console.log('RESULT: ✔ Supabase and the local cache hold the same records.');
    process.exit(0);
  }

  console.log('Differences:');
  differences.forEach((l) => console.log(l));
  console.log('');
  const merged = unionStores(remoteDoc, localDoc);
  console.log('Merged (what the server would store): ' + JSON.stringify(counts(merged)));
  console.log('');
  console.log('Nothing has been changed. To converge the two sides, start the server:');
  console.log('  npm start');
  console.log('It unions the two and writes the union to Supabase — neither side loses records.');
  process.exit(0);
})().catch((e) => {
  console.error('verify:supabase failed:', e && e.message ? e.message : e);
  process.exit(1);
});
