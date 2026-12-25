'use strict';
/**
 * VIVISKINCARE — store document shape and merge rules
 *
 * Shared by the Express app and the manual scripts (seed, set-admin-pin,
 * set-supabase-key) so there is exactly ONE definition of how a store
 * document is shaped and how two documents are combined. The scripts used
 * to carry their own logic, which is how a "push the local store up"
 * command could quietly shrink what was already in the database.
 *
 * The rules:
 *   • A merge is a UNION. Records present on only one side survive.
 *   • A record present on both sides is taken from the newer document.
 *   • Tombstones are the only thing that removes a record, and they are
 *     applied after the union so a delete is never undone by a stale copy.
 *   • Every write to the database goes through unionStores() first, so the
 *     stored document is always a superset of everything ever pushed.
 */

// The full shape of a store document, including the collections that are
// empty right now — so a document always has the same keys.
function emptyDB() {
  return {
    version: 1,
    products: [],
    orders: [],
    subscribers: [],
    reviews: [],
    content: {},
    media: [],
    campaigns: [],
    messages: [],
    coupons: [],
    notifyRequests: [],
    projects: [],
    blogPosts: [],
    abandonedCarts: [],
    paymentSettings: {},
    currencySettings: {},
    loyalty: { settings: {}, members: {} },
    deletions: {},
    nextOrderNumber: 1,
    settings: {},
    // Server-only: records which order/subscriber e-mails have already been
    // sent. Deliberately not in sharedKeys() — no browser sees it and no
    // client push can overwrite it.
    notified: {},
    updatedAt: new Date().toISOString()
  };
}

// Fill in any collections missing from a persisted doc (older/newer shapes).
function hydrateDB(db) {
  const base = emptyDB();
  return Object.assign(base, db && typeof db === 'object' ? db : {});
}

// Remove per-browser keys so the shared store never mixes carts etc.
function sharedKeys() {
  // Every key the Admin Panel edits AND the storefront reads/writes.
  // ('deletions' is server-held tombstone state — intentionally not shared.)
  return ['version', 'products', 'orders', 'subscribers', 'reviews', 'content', 'media', 'campaigns', 'messages', 'coupons', 'notifyRequests', 'projects', 'blogPosts', 'abandonedCarts', 'paymentSettings', 'currencySettings', 'loyalty', 'nextOrderNumber', 'settings'];
}

// Return a client-safe view of the store: only the shared collections, with
// server-only fields (notified, supabase config, etc.) stripped out. Used by
// GET /api/state so browsers never receive sensitive server state.
function sharedView(store) {
  const view = {};
  sharedKeys().forEach(k => {
    if (store[k] !== undefined) view[k] = store[k];
  });
  return view;
}

// Merge two collections by a stable key helper.
function keyOf(item, keys) {
  // Composite key: join every configured field that is present. (The old
  // "first non-empty field" behaviour collapsed all reviews sharing a
  // productId into a single server-side record.)
  const list = Array.isArray(keys) ? keys : [keys];
  const parts = [];
  for (let i = 0; i < list.length; i++) {
    if (item && item[list[i]] !== undefined && item[list[i]] !== null && item[list[i]] !== '') parts.push(String(item[list[i]]));
  }
  return parts.length ? parts.join('|') : null;
}

const MERGE_BY = {
  products: 'id',
  orders: 'id',
  coupons: 'id',
  projects: 'id',
  media: 'id',
  campaigns: 'id',
  messages: 'id',
  notifyRequests: ['id', 'email'],
  subscribers: 'email',
  reviews: ['productId', 'name', 'text'],
  blogPosts: 'id',
  abandonedCarts: 'key',
};

function mergeCollections(incoming, current, config) {
  const keys = Array.isArray(config) ? config : [config];
  const map = new Map();
  (current || []).forEach(item => {
    const k = keyOf(item, keys);
    if (k) map.set(k, item);
  });
  (incoming || []).forEach(item => {
    const k = keyOf(item, keys);
    if (k) map.set(k, item);
    else map.set('__ptr:' + (current || []).length + ':' + incoming.indexOf(item), item);
  });
  return Array.from(map.values());
}

// ── Deletions (tombstones) ───────────────────────────────────────────────
// The merge below is a UNION by design (so stale browsers never clobber
// each other), which means a plain array diff can never remove anything.
// Clients therefore declare deletions explicitly; the server records a
// durable tombstone and enforces it AFTER every merge, so a stale client
// re-pushing an old snapshot can never resurrect a deleted record.
const DELETION_TOMBSTONE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function applyDeletions(target, deletions) {
  if (!deletions || typeof deletions !== 'object') return;
  target.deletions = target.deletions || {};
  Object.keys(deletions).forEach((coll) => {
    const value = deletions[coll];
    // Two shapes reach this function and BOTH must be honoured:
    //   • the client's form — {"products": ["p3"]}
    //   • the stored form — {"products:p3": "2026-10-19T…"}
    // Treating one as the other silently drops every tombstone, which
    // would let a stale browser resurrect a deleted record.
    if (Array.isArray(value)) {
      value.slice(0, 5000).forEach((id) => {
        if (id === undefined || id === null || id === '') return;
        target.deletions[coll + ':' + String(id)] = new Date().toISOString();
      });
      return;
    }
    if (typeof value === 'string' && coll.indexOf(':') !== -1) {
      target.deletions[coll] = value;
    }
  });
  enforceTombstones(target);
}

function enforceTombstones(target) {
  const del = target.deletions || {};
  Object.keys(del).forEach((compound) => {
    const i = compound.indexOf(':');
    if (i < 0) return;
    const coll = compound.slice(0, i);
    const key = compound.slice(i + 1);
    if (coll === 'loyaltyMembers') {
      if (target.loyalty && target.loyalty.members) delete target.loyalty.members[key];
      return;
    }
    if (Array.isArray(target[coll])) {
      const spec = MERGE_BY[coll] || 'id';
      target[coll] = target[coll].filter((it) => keyOf(it, spec) !== key);
    }
  });
  // Prune tombstones older than a year so the doc cannot grow forever.
  const cutoff = Date.now() - DELETION_TOMBSTONE_TTL_MS;
  Object.keys(del).forEach((k) => {
    const t = new Date(del[k]).getTime();
    if (!t || t < cutoff) delete del[k];
  });
}

const SYNC_COLLECTION_KEYS = ['products', 'orders', 'coupons', 'projects', 'media', 'campaigns', 'messages', 'notifyRequests', 'subscribers', 'reviews', 'blogPosts', 'abandonedCarts'];
const SYNC_OBJECT_KEYS = ['content', 'settings', 'paymentSettings', 'currencySettings'];

// The merge core. `target` is the store being merged into — the live store
// for a client push, or a scratch document when two existing stores are
// unioned at boot. Splitting it out is what lets boot merge the database
// row and the local cache instead of choosing one of them.
function mergeInto(target, incoming, explicitDeletions) {
  if (!target || !incoming) return;
  // 1) Explicit deletions first (recorded as durable tombstones). Clients
  //    send them at the body top level; older payloads may nest them.
  const del = explicitDeletions || incoming.deletions;
  if (del) applyDeletions(target, del);

  // 2) Union-merge the shared collections/objects.
  sharedKeys().forEach(k => {
    if (incoming[k] === undefined) return;
    if (SYNC_COLLECTION_KEYS.indexOf(k) !== -1) {
      target[k] = mergeCollections(incoming[k], target[k], MERGE_BY[k]);
    } else if (SYNC_OBJECT_KEYS.indexOf(k) !== -1) {
      target[k] = Object.assign({}, target[k] || {}, incoming[k] || {});
    } else if (k === 'loyalty') {
      // Deep-ish merge: settings shallow, members union by member key so a
      // client's stale copy cannot wipe other members' points.
      const inc = incoming.loyalty && typeof incoming.loyalty === 'object' ? incoming.loyalty : {};
      target.loyalty = target.loyalty && typeof target.loyalty === 'object' ? target.loyalty : { settings: {}, members: {} };
      target.loyalty.settings = Object.assign({}, target.loyalty.settings || {}, inc.settings || {});
      target.loyalty.members = Object.assign({}, target.loyalty.members || {}, inc.members || {});
    } else if (k === 'nextOrderNumber') {
      target[k] = Math.max(Number(target[k]) || 1, Number(incoming[k]) || 1);
    } else if (k === 'version') {
      target[k] = Math.max(Number(target[k]) || 1, Number(incoming[k]) || 1);
    }
  });

  // 3) Re-apply tombstones AFTER the merge — this is what makes deletions
  //    permanent no matter what any stale client pushes.
  enforceTombstones(target);
}

// The timestamp of a store document. hydrateDB() always stamps a fresh
// updatedAt, so the RAW document must be used to decide which side of a
// union is newer.
function docUpdatedAt(doc) {
  if (!doc || typeof doc !== 'object') return 0;
  return new Date(doc.updatedAt || 0).getTime() || 0;
}

// Union of two store documents. Records present on only one side survive;
// records present on both are taken from whichever document is newer.
// Tombstones from both sides are unioned and applied last, so a record
// deleted on either side stays deleted.
//
// This is the guarantee that the database row can never shrink: merging
// is additive, and only an explicit tombstone removes a record.
function unionStores(a, b) {
  const first = a && typeof a === 'object' ? a : null;
  const second = b && typeof b === 'object' ? b : null;
  if (!first) return second ? hydrateDB(second) : hydrateDB(null);
  if (!second) return hydrateDB(first);

  // The newer document wins per record.
  const aNewer = docUpdatedAt(first) >= docUpdatedAt(second);
  const winner = aNewer ? first : second;
  const loser = aNewer ? second : first;

  const result = hydrateDB(null);
  // Start from the winner so every field it defines is kept verbatim,
  // then union the loser on top — the loser's records that the winner
  // lacks are added, and the winner's records win where both have one.
  mergeInto(result, loser);
  mergeInto(result, winner);

  // Tombstones from both sides. applyDeletions() understands both the
  // client's shape ({"products": ["p3"]}) and the stored shape
  // ("products:p3" -> timestamp), so it can be handed either directly.
  const del = {};
  [first, second].forEach((doc) => {
    if (doc && doc.deletions && typeof doc.deletions === 'object') {
      Object.keys(doc.deletions).forEach((k) => { del[k] = doc.deletions[k]; });
    }
  });
  if (Object.keys(del).length) applyDeletions(result, del);
  enforceTombstones(result);

  // Server-side bookkeeping (which e-mails have already been sent) is not
  // a client-visible key, but it must not be lost either.
  const aN = (first.notified && typeof first.notified === 'object') ? first.notified : {};
  const bN = (second.notified && typeof second.notified === 'object') ? second.notified : {};
  result.notified = aNewer ? Object.assign({}, bN, aN) : Object.assign({}, aN, bN);

  return result;
}

// A one-line summary of what a store document holds.
const COUNTED_KEYS = ['products', 'orders', 'subscribers', 'reviews', 'media', 'coupons', 'blogPosts', 'projects', 'messages', 'campaigns', 'notifyRequests', 'abandonedCarts'];

function recordCounts(db) {
  const out = {};
  if (!db || typeof db !== 'object') return out;
  COUNTED_KEYS.forEach((k) => {
    if (Array.isArray(db[k])) out[k] = db[k].length;
  });
  if (db.loyalty && db.loyalty.members) out.loyaltyMembers = Object.keys(db.loyalty.members).length;
  return out;
}

function describeCounts(db) {
  const c = recordCounts(db);
  const parts = COUNTED_KEYS.filter((k) => c[k]).map((k) => k + ' ' + c[k]);
  return parts.length ? parts.join(', ') : 'no records';
}

module.exports = {
  emptyDB,
  hydrateDB,
  sharedKeys,
  sharedView,
  keyOf,
  MERGE_BY,
  mergeCollections,
  applyDeletions,
  enforceTombstones,
  mergeInto,
  unionStores,
  docUpdatedAt,
  recordCounts,
  describeCounts,
  SYNC_COLLECTION_KEYS,
  SYNC_OBJECT_KEYS,
  DELETION_TOMBSTONE_TTL_MS
};
