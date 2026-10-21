/**
 * VIVISKINCARE — server sync helper
 *
 * Keeps the browser's localStorage mirror in sync with the Express backend
 * (data/db.json → mirrored to Supabase). Shared store keys are the source
 * of truth on the server; per-browser keys (cart, wishlist, session) never
 * leave the browser.
 *
 * Deletions: the server merge is a UNION by design (so stale browsers never
 * clobber each other), so this client tracks deletions explicitly and sends
 * them as tombstones (`deletions`) with every push. The server records and
 * enforces them after each merge, so a deleted record can never resurrect —
 * even if another client re-pushes an old snapshot.
 *
 * Usage:
 *   VIVI_SYNC.pull(localDB)           // merge server data into the local db
 *   VIVI_SYNC.push(db, keys)          // persist selected keys → Promise<{ok, error}>
 *   VIVI_SYNC.schedule(db, keys)      // debounced push (for saveDB hooks)
 *   VIVI_SYNC.flush(db)               // push immediately (deaths/tab close, sendBeacon)
 */
(function (global) {
  'use strict';

  const API = '/api/state';

  // Keys that live on the server and are safe to sync. Per-browser keys
  // (cart, wishlist, session) are intentionally excluded.
  const SHARED = [
    'version', 'products', 'orders', 'subscribers', 'reviews', 'content',
    'media', 'campaigns', 'messages', 'coupons', 'notifyRequests',
    'projects', 'nextOrderNumber', 'settings',
    // Previously missing — edits to these only lived in the editing browser
    // and never reached the server or the client website:
    'blogPosts', 'loyalty', 'paymentSettings', 'currencySettings',
    'adminCarts', 'abandonedCarts'
  ];

  function isMeaningful(db) {
    if (!db || typeof db !== 'object') return false;
    const hasArr = (k) => Array.isArray(db[k]) && db[k].length > 0;
    return hasArr('products') || hasArr('orders') || hasArr('subscribers') || hasArr('reviews') ||
      hasArr('media') || hasArr('campaigns') || hasArr('coupons') || hasArr('projects') ||
      hasArr('messages') || hasArr('notifyRequests') || hasArr('blogPosts') ||
      // Abandoned carts and loyalty members were missing here, so a store
      // holding only those looked "empty" — and the next browser to open
      // the site seeded the server from its OWN localStorage instead of
      // the other way round.
      hasArr('abandonedCarts') ||
      (db.loyalty && db.loyalty.members && Object.keys(db.loyalty.members).length > 0) ||
      (db.content && Object.keys(db.content).length > 0) ||
      (db.settings && Object.keys(db.settings).length > 0) ||
      (db.paymentSettings && Object.keys(db.paymentSettings).length > 0) ||
      (db.currencySettings && Object.keys(db.currencySettings).length > 0);
  }

  function from(arr, keys) {
    const out = {};
    keys.forEach(k => { if (arr[k] !== undefined) out[k] = arr[k]; });
    return out;
  }

  // ── Deletion tombstones ────────────────────────────────────────────────
  const delKey = 'viviskincare_deletions';
  let delTimer = null;

  function getDel() {
    try { return JSON.parse(localStorage.getItem(delKey)) || {}; }
    catch (e) { return {}; }
  }
  function saveDel(d) {
    try { localStorage.setItem(delKey, JSON.stringify(d)); } catch (e) { /* quota */ }
  }

  function idOf(x) {
    if (x === null || x === undefined) return null;
    if (typeof x === 'string' || typeof x === 'number') return String(x);
    return (x.id === undefined || x.id === null) ? null : String(x.id);
  }

  /**
   * Diff the last-known server snapshot against `db` and record removals
   * as tombstones. Accepts (prev, db) explicitly, or uses the baseline of
   * the last successful pull/push.
   */
  function collectDeletions(prev, db) {
    prev = prev || lastSeen;
    const out = {};
    if (!prev) return out;
    const list = (obj, k) => Array.isArray(obj && obj[k]) ? obj[k] : [];
    const put = (coll, id) => { if (id !== null) { (out[coll] = out[coll] || []).push(id); } };

    ['products', 'orders', 'coupons', 'projects', 'media', 'campaigns', 'messages',
     'notifyRequests', 'subscribers', 'reviews', 'blogPosts', 'abandonedCarts'
    ].forEach((k) => {
      const seen = {};
      list(prev, k).forEach((x) => { const id = idOf(x); if (id !== null) seen[id] = 1; });
      list(db, k).forEach((x) => {
        const id = idOf(x);
        if (id !== null && seen[id] && !db[k].some((y) => idOf(y) === id)) delete seen[id];
      });
      // IDs present before but absent now → deleted.
      Object.keys(seen).forEach((id) => {
        const stillThere = Array.isArray(db[k]) && db[k].some((y) => idOf(y) === id);
        if (!stillThere) put(k, id);
      });
    });

    // Loyalty members are an object map keyed by member id.
    const prevM = (prev.loyalty && prev.loyalty.members) || {};
    const nowM = (db.loyalty && db.loyalty.members) || {};
    Object.keys(prevM).forEach((mid) => { if (!(mid in nowM)) put('loyaltyMembers', mid); });

    return out;
  }

  /** Record removals found by collectDeletions into the durable pending set. */
  function record(removed) {
    if (!removed || typeof removed !== 'object') return;
    const pending = getDel();
    Object.keys(removed).forEach((coll) => {
      if (!Array.isArray(removed[coll]) || !removed[coll].length) return;
      pending[coll] = pending[coll] || [];
      removed[coll].forEach((id) => {
        const s = String(id);
        if (pending[coll].indexOf(s) === -1) pending[coll].push(s);
      });
    });
    saveDel(pending);
  }

  /** Merge pending deletions into a payload, and drop any that were re-added. */
  function buildDeletions(db) {
    const pending = getDel();
    const restored = {};
    Object.keys(pending).forEach((coll) => {
      const ids = pending[coll].filter((id) => {
        const present = coll === 'loyaltyMembers'
          ? !!(db.loyalty && db.loyalty.members && db.loyalty.members[id])
          : (Array.isArray(db[coll]) && db[coll].some((x) => idOf(x) === id));
        if (present) { (restored[coll] = restored[coll] || []).push(id); return false; }
        return true;
      });
      if (ids.length) pending[coll] = ids; else delete pending[coll];
    });
    // Anything re-added locally cancels its pending tombstone.
    if (Object.keys(restored).length) {
      Object.keys(restored).forEach((coll) => {
        pending[coll] = (pending[coll] || []).filter((id) => restored[coll].indexOf(id) === -1);
        if (!pending[coll].length) delete pending[coll];
      });
      saveDel(pending);
    }
    return pending;
  }

  // ── Baseline bookkeeping ───────────────────────────────────────────────
  let lastSeen = null;            // last server snapshot we agreed with
  let serverUpdatedAt = '';       // server doc timestamp of that snapshot

  /** Local db → snapshot of just the shared keys (for diffing). */
  function snapshot(db) {
    const out = {};
    SHARED.forEach((k) => { if (db[k] !== undefined) out[k] = db[k]; });
    return out;
  }

  function remember(server) {
    lastSeen = JSON.parse(JSON.stringify(server));
    serverUpdatedAt = server.updatedAt || serverUpdatedAt;
  }

  // After the server acknowledges a push, its own tombstones are durable —
  // drop the confirmed ids from the local pending set.
  function clearSent(sent) {
    if (!sent || typeof sent !== 'object') return;
    const pending = getDel();
    let changed = false;
    Object.keys(sent).forEach((coll) => {
      if (!pending[coll] || !Array.isArray(sent[coll])) return;
      const before = pending[coll].length;
      pending[coll] = pending[coll].filter((id) => sent[coll].map(String).indexOf(String(id)) === -1);
      if (pending[coll].length !== before) changed = true;
      if (!pending[coll].length) delete pending[coll];
    });
    if (changed) saveDel(pending);
  }

  /**
   * Pull server state into the local db.
   * @returns {Promise<boolean>} true if server data changed the local db.
   *   If the server store is unseeded, this pushes the local snapshot up
   *   (first-visit seeding) and returns false.
   */
  async function pull(db) {
    try {
      const res = await fetch(API, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json();
      const server = data && data.db;
      if (!server || typeof server !== 'object') return false;

      // First visit / empty server store → seed it from this browser.
      if (!isMeaningful(server)) {
        const keys = SHARED.filter(k => db[k] !== undefined);
        await fetch(API, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ db: from(db, keys), deletions: buildDeletions(db) })
        });
        remember(server);
        return false;
      }

      // Pick up deletions recorded by other devices, so THIS browser drops
      // the record too instead of re-pushing it and resurrecting it.
      // `changed` must flag records REMOVED here: callers only persist the
      // cleaned db and re-render when pull() returns true — without that the
      // stale record survives in localStorage forever (every later pull
      // re-filters it in memory, finds no other diff, returns false, and the
      // rendered image never goes away).
      let changed = false;
      if (server.deletions && typeof server.deletions === 'object') {
        const localDel = getDel();
        let added = false;
        Object.keys(server.deletions).forEach((compound) => {
          const i = compound.indexOf(':');
          if (i < 0) return;
          const coll = compound.slice(0, i);
          const id = compound.slice(i + 1);
          if (coll === 'loyaltyMembers') {
            if (db.loyalty && db.loyalty.members && db.loyalty.members[id]) {
              delete db.loyalty.members[id];
              added = true;
              changed = true;
            }
          } else if (Array.isArray(db[coll])) {
            const before = db[coll].length;
            db[coll] = db[coll].filter((x) => idOf(x) !== id);
            if (db[coll].length !== before) { added = true; changed = true; }
          }
          // Remember it locally too so our own later pushes keep it dead.
          if (!localDel[coll]) localDel[coll] = [];
          if (localDel[coll].indexOf(id) === -1) { localDel[coll].push(id); added = true; }
        });
        if (added) { saveDel(localDel); lastSeen = snapshot(db); }
      }

      SHARED.forEach(k => {
        if (server[k] !== undefined && JSON.stringify(server[k]) !== JSON.stringify(db[k])) {
          db[k] = server[k];
          changed = true;
        }
      });

      // Never restore a record whose deletion this browser has not flushed
      // to the server yet (the server still holds the stale copy until the
      // retried push lands — the UI must not flash the deleted image back).
      const pendingDel = getDel();
      Object.keys(pendingDel).forEach((coll) => {
        if (coll === 'loyaltyMembers') return;
        if (!Array.isArray(db[coll]) || !Array.isArray(pendingDel[coll])) return;
        const gone = {};
        pendingDel[coll].forEach((id) => { gone[String(id)] = 1; });
        const before = db[coll].length;
        db[coll] = db[coll].filter((x) => !gone[idOf(x)]);
        if (db[coll].length !== before) changed = true;
      });

      remember(snapshot(db));
      return changed;
    } catch (e) {
      console.warn('[sync] pull failed (offline?)', e);
      return false;
    }
  }

  // ── Push (with offline retry queue) ────────────────────────────────────
  const MAX_ATTEMPTS = 8;
  const queue = [];   // [{ keys, body, deletions, attempts }]
  let resultCb = null;

  /** Register a callback for every push outcome: { ok, supabase?, error? }. */
  function onResult(cb) { resultCb = cb; }
  function notify(info) { if (resultCb) { try { resultCb(info); } catch (e) { /* listener error */ } } }

  function send(item) {
    const payload = { db: item.body, deletions: item.deletions };
    return fetch(API, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(async (res) => {
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (e) { /* non-JSON */ }
      if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
      if (data && data.saved === false) throw new Error(data.error || 'server refused save');
      return data || {};
    });
  }

  function pump() {
    if (!queue.length) return Promise.resolve({ ok: true });
    const item = queue[0];
    return send(item).then((data) => {
      queue.shift();
      clearSent(item.deletions);
      remember({ ...item.body, updatedAt: data.updatedAt, deletions: item.deletions });
      notify({ ok: true, supabase: data.supabase });
      if (queue.length) return pump();
      return { ok: true };
    }).catch((err) => {
      item.attempts += 1;
      if (item.attempts >= MAX_ATTEMPTS) {
        queue.shift();   // give up on this one; keep newer queued items
        console.error('[sync] push gave up after ' + MAX_ATTEMPTS + ' attempts:', err.message);
        notify({ ok: false, error: err.message });
      } else {
        console.warn('[sync] push failed (attempt ' + item.attempts + '), queued for retry:', err.message);
        setTimeout(pump, 1500 * item.attempts);
        notify({ ok: false, error: err.message, retrying: true });
      }
      return { ok: false, error: err.message };
    });
  }

  /**
   * Persist selected keys immediately.
   * @returns {Promise<{ok: boolean, error?: string, supabase?: string}>}
   */
  function push(db, keys) {
    const body = from(db, keys || SHARED);
    const deletions = buildDeletions(db);
    queue.push({ keys: keys || SHARED, body, deletions, attempts: 0 });
    return pump();
  }

  let timer = null;
  function schedule(db, keys) {
    clearTimeout(timer);
    timer = setTimeout(() => push(db, keys), 500);
  }

  /** Push right now (pagehide/beforeunload) using sendBeacon. */
  function flush(db, keys) {
    try {
      const body = from(db, keys || SHARED);
      const payload = JSON.stringify({ db: body, deletions: buildDeletions(db) });
      if (global.navigator && navigator.sendBeacon &&
          navigator.sendBeacon(API, new Blob([payload], { type: 'application/json' }))) {
        remember({ ...body, deletions: buildDeletions(db) });
        return true;
      }
    } catch (e) { /* fall through to normal push */ }
    push(db, keys);
    return false;
  }

  global.VIVI_SYNC = { pull, push, schedule, flush, onResult, SHARED, isMeaningful, collectDeletions, record };
})(window);
