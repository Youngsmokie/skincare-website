# VIVISKINCARE

Skincare storefront with an admin panel and an Express backend. Products, orders,
reviews, coupons and site content are managed through the admin panel and persisted
server-side, so nothing is lost when a browser clears its storage.

## Stack

- **Frontend** — plain HTML/CSS/JS (`index.html`, `admin.html`), no build step
- **Backend** — Node.js + Express 5 (`app.js`)
- **Storage** — Supabase Postgres over the REST API, with a local `data/db.json` mirror as fallback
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

## Configuration

Both integrations are optional — the site runs fine without them.

### Supabase (recommended)

The app persists the store to Supabase over whichever channel your network can
actually reach. It tries them in this order:

| Transport | Host | Needs | Works on IPv4-only networks |
| --- | --- | --- | --- |
| `supabase-postgres` | `db.<ref>.supabase.co:5432` | database password | no — that host is published as an **IPv6-only** DNS record, so `getaddrinfo` returns `ENOTFOUND` |
| `supabase-rest` | `<ref>.supabase.co/rest/v1` | service-role key | yes — Cloudflare-fronted, has IPv4 addresses |

**If you are on an IPv4-only network (most home/office routers), use the REST
transport.** Supabase publishes `db.<ref>.supabase.co` with an AAAA record only,
and Windows drops it when the machine has no IPv6 route — so the direct
connection fails before the password is even checked. The REST API reaches the
same tables over HTTPS.

To set it up:

1. Supabase Dashboard → **Project Settings → API Keys** → copy the **secret**
   key (`sb_secret_...`).
2. Run the helper — it stores the key, proves it works, and offers to push
   the current store up:

   ```bash
   npm run set:supabase-key
   ```

3. Restart the server. The boot line should read
   `Storage: Supabase supabase-rest (...)`, and `/api/health` should report
   `"store": "supabase-rest"`.

The key is written to `supabase-config.json` (gitignored) and never reaches a
browser. It bypasses row-level security exactly like the `postgres` superuser
the direct connection used, so the store stays private. The same key also
enables **Supabase Storage** for image uploads — without it, product images
are stored inline in the state document.

Run `supabase.sql` in the Supabase SQL editor first if the table
`public.viviskincare_state` does not exist yet. `public.admin_auth` (the admin
PIN store) is created by `supabase-admin-pin.sql`; the PIN itself is set with
`npm run set:admin-pin`.

**If you are on an IPv6-capable network** you can use the direct Postgres
connection instead: put the real database password in `db.password` in
`supabase-config.json` (the `[YOUR_PASSWORD]` placeholder is rejected at boot
so a half-filled config fails loudly instead of retrying forever), or set a
`DATABASE_URL` environment variable.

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

The store is a single JSON document holding products, orders, subscribers, reviews,
coupons, media, campaigns, messages, coupons and site content. On every write the
backend mirrors it to `data/db.json` and, when Supabase is configured, upserts it
into the `viviskincare_state` table over whichever transport is reachable (see
[Supabase](#supabase-recommended)). On boot it loads from Supabase and falls back
to the local file, keeping whichever copy is **newer** (compared by `updatedAt`) —
so offline edits (e.g. content humanized while Supabase was down) are preserved and
pushed up instead of being clobbered by a stale row. Use `npm run seed:supabase` to
force-upload `data/db.json` manually (direct Postgres only). Browsers keep carts
and wishlists in `localStorage` and use `sync.js` to merge shared state with the
server, keyed by id so the storefront and admin panel never clobber each other.

The `VIVI10` first-order discount is built into the storefront rather than stored,
so the code advertised in the site-wide banner and e-mailed to new subscribers can
never be rejected at checkout. A coupon with the same code created in the admin
panel takes precedence.

## API overview

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Backend status and storage mode |
| GET / PUT | `/api/state` | Read / merge the shared store |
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
supabase-rest.js  Supabase REST (PostgREST) storage transport
sync.js       Browser-side helper that syncs localStorage with the backend
index.html    Storefront
admin.html    Admin panel
schema.sql    Relational Postgres schema (future mirror, not used at runtime)
supabase.sql  Minimal Supabase setup — the one table the app uses
set-supabase-key.js  Stores and verifies the Supabase service-role key
set-admin-pin.js    Stores the hashed admin PIN
data/         db.json mirror (gitignored, auto-created)
```

## Roadmap

- Migrate the JSON store to the normalised tables in `schema.sql`
- Product image uploads beyond the current media library
- Abandoned-cart reminder e-mails (the store already tracks them)
