/**
 * VIVISKINCARE — Vercel serverless entry point
 *
 * Exports the Express app from app.js as a Vercel serverless function handler.
 * The long-running app.listen() in app.js is skipped on Vercel (see the
 * VERCEL guard there), so this file simply re-exports `app` for the
 * @vercel/node runtime to invoke per-request.
 *
 * Deploy:
 *   vercel --prod
 *
 * Required environment variables (set in Vercel Project Settings):
 *   SUPABASE_PROJECT_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY,
 *   SUPABASE_STORAGE_BUCKET, SESSION_SECRET, SMTP_*, PAYSTACK_*
 */

const app = require('../app.js');

module.exports = app;
