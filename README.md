# VIVISKINCARE

Skincare storefront with an admin panel and an Express backend. Products, orders,
reviews, coupons and site content are managed through the admin panel and persisted
server-side, so nothing is lost when a browser clears its storage.

## Stack

- **Frontend** — plain HTML/CSS/JS (`index.html`, `admin.html`), no build step
- **Backend** — Node.js + Express 5 (`app.js`)
- **Database** — Supabase Postgres, over the connection pooler or the REST API depending on what the network can reach; `data/db.json` is a local cache, not the source of truth
- **Payments** — Paystack (Ghana, optional)
- **Email** — Nodemailer over SMTP (optional): order confirmations, order status updates, newsletter welcome

## Getting started

Requires Node 18+.

```bash
npm install
npm start
```

Then open:

| URL | Page |
| --- | --- |
| `http://localhost:8080/index.html` | Storefront |
| `http://localhost:8080/admin.html` | Admin panel |
| `http://localhost:8080/api/health` | Backend health check |

For development with auto-restart on file changes:

```bash
npm run dev
```

Windows users can also double-click `start.bat`.

To put the store in Supabase (the database), see
[Supabase](#supabase-recommended) — it needs one credential from your
dashboard:

```bash
npm run set:supabase-pooler   # the database password
npm run verify:supabase       # read-only check
```

## Configuration

Both integrations are optional — the site runs fine without them.

### Supabase (recommended)

Supabase is the **database**. `data/db.json` is only a local cache: the app
reads from Supabase, writes to Supabase first, and keeps the file in step so
the site still works if Supabase is briefly unreachable.

The app persists the store over whichever channel your network can actually
reach. It tries them in this order:

| Transport | Host | Needs | Works on IPv4-only networks |
| --- | --- | --- | --- |
| `supabase-postgres` | `db.<ref>.supabase.co:5432` | database password | no — that host is published as an **IPv6-only** DNS record, so `getaddrinfo` returns `ENOTFOUND` |
| `supabase-pooler` | `aws-0-<region>.pooler.supabase.com:5432` (session mode) | database password | **yes** — fronted by IPv4 |
| `supabase-rest` | `<ref>.supabase.co/rest/v1` | service-role key | yes — Cloudflare-fronted |

**On an IPv4-only network (most home/office routers) use the pooler.**
Supabase publishes `db.<ref>.supabase.co` with an AAAA record only, and
Windows drops it when the machine has no IPv6 route — so the direct
connection fails before the password is even checked. The pooler reaches the
same database over IPv4. Its username must carry the project ref
(`postgres.<project-ref>`): Supavisor resolves the tenant from it, and a bare
`postgres` is refused with *"no tenant identifier provided"*.

#### What you need, and where to find it

| Credential | Where in the Supabase dashboard | Needed for | Required? |
| --- | --- | --- | --- |
| **Database password** | **Project Settings → Database → Connection string → the "Session pooler" tab.** It shows `postgresql://postgres.<ref>:<PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres`. If the password is not displayed, set one with **"Reset database password"** (that changes it project-wide). | the pooler transport | **yes** |
| **Secret key** (`sb_secret_…`) | **Project Settings → API Keys → "Secret key"** (not the publishable one) | the REST transport, and **Supabase Storage** for real image uploads | optional |
| Storage bucket name | **Storage → Buckets** (the code defaults to `vivimedia`) | image uploads | optional |

The project URL, publishable key and region are already in
`supabase-config.json`.

#### Setting it up

```bash
npm run set:supabase-pooler   # prompts for the database password, verifies it
npm run set:supabase-key      # optional: the secret key, for Storage + REST
npm run verify:supabase       # read-only: shows what each side holds
```

`set:supabase-pooler` stores the password in `supabase-config.json`
(gitignored, never served over HTTP), proves the connection works, and
offers to push the current store up **as a union**, so nothing already in
the database is lost.

Restart the server afterwards. The boot line should read
`Storage: Supabase supabase-pooler (...) — AUTHORITATIVE`, and
`/api/health` should report `"authoritative": "supabase"`.

The secret key bypasses row-level security exactly like the `postgres`
superuser the direct connection used, so the store stays private — the key
lives only on the server and is never sent to a browser. The same key also
enables **Supabase Storage** for image uploads; without it, product images
are stored inline in the state document.

Run `supabase.sql` in the Supabase SQL editor first if the table
`public.viviskincare_state` does not exist yet (the app will create it, with
row-level security enabled and the `anon` grants revoked, so it can never be
created unprotected). `public.admin_auth` (the admin PIN store) is created by
`supabase-admin-pin.sql`; the PIN itself is set with `npm run set:admin-pin`.

**If you are on an IPv6-capable network** you can use the direct Postgres
connection instead: put the real database password in `db.password` in
`supabase-config.json` (the `[YOUR_PASSWORD]` placeholder is rejected at boot
so a half-filled config fails loudly instead of retrying forever), or set a
`DATABASE_URL` environment variable.

#### Never put a secret in a file the browser can fetch

The database password and the secret key belong in `supabase-config.json`
(gitignored) or in an environment variable (`DATABASE_POOLER_URL`,
`DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) — never in `index.html`,
`admin.html`, `sync.js`, `login.html` or any other file served to a
browser. The publishable key is the only Supabase credential that may
appear client-side, and it is already there.

**Customer accounts (Supabase Auth)**: `projectUrl` + `publishableKey` also enable
cloud sign-in. The browser never talks to Supabase directly — `login.html` posts to
`/api/auth/signup|login|logout|password` in `app.js`, which proxies GoTrue, applies
rate limits and maps errors. Accounts are mirrored to `localStorage` as an offline
fallback: legacy local-only accounts still sign in and are lifted to the cloud on
first success, and the storefront keeps working when Supabase is unreachable.

**Paystack**: copy `paystack-config.example.json` to `paystack-config.json` and add
your keys from the [Paystack dashboard](https://dashboard.paystack.com/#/settings/developers).
Environment variables (`PAYSTACK_PUBLIC_KEY`, `PAYSTACK_SECRET_KEY`,
`PAYSTACK_CURRENCY`) override the file. The secret key is only ever used server-side.

Both config files are gitignored — never commit the real ones.

### Email notifications

Order confirmations, order status updates and the newsletter welcome e-mail are
sent by the server (`email.js`). Configuration is environment-only — it is never
sent to a browser:

| Variable | Purpose |
| --- | --- |
| `SMTP_HOST` | SMTP server, e.g. `smtp.gmail.com` |
| `SMTP_PORT` | usually `587` (STARTTLS) or `465` (implicit TLS) |
| `SMTP_SECURE` | `true` for implicit TLS (port 465) |
| `SMTP_USER` / `SMTP_PASS` | credentials — optional for open relay servers |
| `MAIL_FROM` | the From address, e.g. `VIVISKINCARE <hello@yourdomain.com>` |
| `MAIL_REPLY_TO` | optional Reply-To; defaults to `MAIL_FROM` |

Without SMTP the site still works — every send is skipped and logged, and an
order is never failed by a broken mail server.

To preview the templates without a mail server, set `MAIL_TRANSPORT=outbox`:
every message is written to `data/mail-outbox.jsonl` instead of being sent.
The admin panel (Settings → Email Notifications) shows whether e-mail is on and
can send a test message.

Subscribers who were already on the list when the server started are **not**
welcomed — only new sign-ups get the welcome e-mail, so switching e-mail on
never turns into a mass send. Set `MAIL_WELCOME_EXISTING=1` if you deliberately
want to welcome the existing list.

## How persistence works

Supabase is the database. `data/db.json` is a **local cache**, not a second
copy of the truth.

The store is a single JSON document holding products, orders, subscribers, reviews,
coupons, media, campaigns, messages, coupons and site content. It lives in one row
of the `viviskincare_state` table.

**The rule the whole design hangs on: the row in Supabase is a superset of every
record ever pushed.** A record disappears only through an explicit tombstone —
that is, a deliberate delete in the admin panel. Three things enforce it:

1. **Every write is a union.** A push is merged into the store collection by
   collection, by id. Records present on only one side survive.
2. **Every write re-reads the row first.** The document in the database is
   unioned with the incoming one before it is written, so a full-document
   upsert can never shrink what is already stored — even if the server booted
   while Supabase was unreachable and is holding a stale cache.
3. **Tombstones are applied last.** A delete is never undone by a stale copy
   of the store.

At boot, the Supabase row and the local cache are **unioned** rather than one
replacing the other, so neither side can lose records. (The previous design
picked a winner by timestamp, which meant a missing or corrupt `data/db.json`
looked "newer than everything" and wiped the row — the cache being absent now
simply means "no local copy".)

If Supabase is unreachable the site keeps serving from the cache, reports
`"degraded": true` on `/api/health`, and the next boot unions the cache back
into the database. `npm run verify:supabase` shows both sides side by side and
never writes anything. `npm run seed:supabase` pushes the cache up **as a
union**, so it can no longer roll the database back.

Browsers keep carts and wishlists in `localStorage` and use `sync.js` to merge
shared state with the server, keyed by id so the storefront and admin panel
never clobber each other.

Deleting a large number of records in one push is refused with a `409`: the
admin panel's Reset and Import actions are deliberate, authenticated,
server-side operations (`POST /api/state/reset` and `POST /api/state/import`),
so an accidental edit cannot quietly trim the database.

The `VIVI10` first-order discount is built into the storefront rather than stored,
so the code advertised in the site-wide banner and e-mailed to new subscribers can
never be rejected at checkout. A coupon with the same code created in the admin
panel takes precedence.

### Switching Supabase on (and turning it off again)

1. Back up the cache: copy `data/db.json` to `data/db.json.bak-<date>`.
2. `npm run set:supabase-pooler` — enter the database password.
3. `npm run verify:supabase` — confirms the connection and shows both sides.
4. `npm start` — the boot line reports `— AUTHORITATIVE`, and the union is
   written to Supabase.
5. `npm run verify:supabase` again — the two sides should now match.

**To roll back:** restore the `.bak` file and put the `[YOUR_PASSWORD]`
placeholder back in `supabase-config.json`. The site runs from the cache again
and nothing in Supabase is harmed.

## API overview

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Backend status, active transport, which side is authoritative, record counts |
| GET / PUT | `/api/state` | Read / merge the shared store |
| POST | `/api/state/reset` | Replace the whole store with an empty one (admin) |
| POST | `/api/state/import` | Replace the whole store with an imported document (admin) |
| GET / POST | `/api/orders` | List orders (filter by email) / place an order |
| GET | `/api/track/:query` | Track an order by id or tracking number |
| GET / POST | `/api/subscribers` | Newsletter list |
| GET / POST / PUT / DELETE | `/api/projects` | Project manager CRUD |
| GET | `/api/paystack-key` | Public Paystack config for the browser |
| POST | `/api/verify-payment` | Verify a Paystack transaction server-side |
| POST | `/api/paystack-config` | Update Paystack settings from the admin panel |
| POST | `/api/auth/signup` | Create a customer account (Supabase Auth) |
| POST | `/api/auth/login` | Customer sign-in (Supabase Auth) |
| POST | `/api/auth/logout` | Revoke a customer session (idempotent) |
| POST | `/api/auth/password` | Change a customer password (auto-refreshes an expired token) |
| GET | `/api/email/status` | Whether e-mail is configured (admin) |
| POST | `/api/email/test` | Send a test e-mail (admin) |

## Project structure

```
app.js        Express backend: API, storage, Paystack, email, static hosting
email.js      Transactional e-mail: order confirmations, status updates, welcome
store-merge.js   The store document shape and the union/merge rules
supabase-config.js  One loader for the Supabase credentials (direct + pooler)
supabase-postgres.js  Supabase Postgres transport (direct host and pooler)
supabase-rest.js  Supabase REST (PostgREST) storage transport
sync.js       Browser-side helper that syncs localStorage with the backend
index.html    Storefront
admin.html    Admin panel
schema.sql    Relational Postgres schema (future mirror, not used at runtime)
supabase.sql  Minimal Supabase setup — the one table the app uses
set-supabase-pooler.js  Stores and verifies the Supabase database password
set-supabase-key.js  Stores and verifies the Supabase service-role key
set-admin-pin.js    Stores the hashed admin PIN
verify-supabase.js  Read-only check of the connection and both sides
data/         db.json local cache (gitignored, auto-created)
```

## Roadmap

- Migrate the JSON store to the normalised tables in `schema.sql`
- Product image uploads beyond the current media library
- Abandoned-cart reminder e-mails (the store already tracks them)
