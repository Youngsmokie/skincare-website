'use strict';
/**
 * VIVISKINCARE — Supabase Postgres transport
 *
 * One implementation, parameterised by a connection profile, so the
 * direct host (`db.<ref>.supabase.co`) and the connection pooler
 * (`aws-0-<region>.pooler.supabase.com`) behave identically. The only
 * difference between them is where the bytes go.
 *
 * The transport interface matches `supabase-rest.js`:
 *   probe()               -> boolean
 *   loadState()           -> { db, updatedAt } | null
 *   saveState(db)         -> void
 *   loadAdminRecord()     -> { pinHash, updatedAt } | null
 *   saveAdminPinHash(hash)-> void
 *
 * SECURITY: the table DDL below creates `public.viviskincare_state` with
 * row-level security ENABLED and the `anon` / `authenticated` grants
 * REVOKED. Without that, a table created in a Supabase `public` schema
 * inherits grants to the `anon` role — and the publishable key is embedded
 * in the client-side HTML, so the whole store (every order, every customer
 * e-mail) would be readable and writable by anyone who opened the page.
 * The existing table is already protected this way; this keeps the
 * create-the-table path safe too.
 *
 * `public.admin_auth` is deliberately NOT created here: that table holds
 * the admin PIN hash, and the RLS/REVOKE setup in `supabase-admin-pin.sql`
 * is what keeps it private. If it is missing, the caller falls back to
 * the server-only local file.
 */

const { Pool } = require('pg');

const STATE_TABLE = 'public.viviskincare_state';
const ADMIN_TABLE = 'public.admin_auth';

// Idempotent, and safe to run on every boot.
const ENSURE_STATE_TABLE = `
  CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (
    id         SMALLINT PRIMARY KEY,
    db         JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE ${STATE_TABLE} ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON ${STATE_TABLE} FROM PUBLIC;
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE 'REVOKE ALL ON ${STATE_TABLE} FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE 'REVOKE ALL ON ${STATE_TABLE} FROM authenticated';
    END IF;
  END $$;
`;

function createPostgresTransport(profile) {
  if (!profile || !profile.host) return null;
  return {
    name: profile.name || 'supabase-postgres',
    host: profile.host,
    port: profile.port || 5432,
    configured: true,
    pool: null,
    tableEnsured: false,
    lastError: null,

    getPool() {
      if (!this.pool) {
        this.pool = new Pool({
          host: this.host,
          port: Number(this.port) || 5432,
          database: profile.database || 'postgres',
          user: profile.user || 'postgres',
          password: profile.password,
          ssl: profile.ssl === false ? false : { rejectUnauthorized: false },
          max: 5,
          connectionTimeoutMillis: 10000,
          idleTimeoutMillis: 30000
        });
        // A pool-level error must not crash the process.
        this.pool.on('error', () => {});
      }
      return this.pool;
    },

    async probe() {
      try {
        await this.getPool().query('SELECT 1');
        this.lastError = null;
        return true;
      } catch (e) {
        this.lastError = e.message;
        throw e;
      }
    },

    async ensureStateTable() {
      if (this.tableEnsured) return;
      await this.getPool().query(ENSURE_STATE_TABLE);
      this.tableEnsured = true;
    },

    async loadState() {
      await this.ensureStateTable();
      const { rows } = await this.getPool().query(
        `SELECT db, updated_at FROM ${STATE_TABLE} WHERE id = 1`
      );
      if (!rows.length || !rows[0] || !rows[0].db) return null;
      return { db: rows[0].db, updatedAt: rows[0].updated_at };
    },

    async saveState(db) {
      await this.ensureStateTable();
      await this.getPool().query(
        `INSERT INTO ${STATE_TABLE} (id, db, updated_at)
         VALUES (1, $1::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET db = EXCLUDED.db, updated_at = now()`,
        [db]
      );
    },

    async loadAdminRecord() {
      const { rows } = await this.getPool().query(
        `SELECT pin_hash, updated_at FROM ${ADMIN_TABLE} WHERE id = 1`
      );
      if (!rows[0] || !rows[0].pin_hash) return null;
      return { pinHash: rows[0].pin_hash, updatedAt: rows[0].updated_at, source: 'supabase' };
    },

    async saveAdminPinHash(pinHash) {
      await this.getPool().query(
        `INSERT INTO ${ADMIN_TABLE} (id, pin_hash, updated_at) VALUES (1, $1, now())
         ON CONFLICT (id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, updated_at = now()`,
        [pinHash]
      );
    },

    async close() {
      if (this.pool) {
        try { await this.pool.end(); } catch (e) { /* ignore */ }
        this.pool = null;
      }
    }
  };
}

module.exports = { createPostgresTransport, STATE_TABLE, ADMIN_TABLE, ENSURE_STATE_TABLE };
