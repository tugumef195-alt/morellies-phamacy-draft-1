# Render deployment

## Project layout

| Folder | Contents |
| --- | --- |
| `frontend/` | The existing pharmacy HTML application and its logo. |
| `backend/` | The Node.js API, Supabase synchronization code, tests, and database schema. |
| `api/` | Vercel proxy that forwards `/api/*` requests to Render. |

Vercel serves the static frontend from `frontend/`. Its `/api/*` function
proxies requests to Render, so the browser continues using a same-origin API
and the existing hosted-auth cookies remain compatible.

## Supabase setup

`backend/database/setup.sql` creates the hosted PostgreSQL schema. Run the
complete file in the Supabase SQL Editor before opening the application.
Confirm the schema and RPC functions were created; row-level security is
enabled and direct `anon`/`authenticated` table access is revoked.

The server requires these environment variables, both from the same Supabase
project:

| Variable | Required | Notes |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-only key; never put it in `frontend/`, browser storage, or a `NEXT_PUBLIC_` variable. |
| `APP_ORIGIN` | Yes | Exact Vercel origin; used to validate browser API requests. |
| `PESAPAL_MODE` | No | Defaults to `live`; use `sandbox` while testing. |
| `PESAPAL_CURRENCY` | No | Defaults to `UGX`. |
| `PESAPAL_PUBLIC_URL` | For PesaPal | Public HTTPS Vercel URL, without an API path; callbacks are proxied to Render. |
| `PESAPAL_CONSUMER_KEY` | For PesaPal | Server-side PesaPal credential. |
| `PESAPAL_CONSUMER_SECRET` | For PesaPal | Server-side PesaPal credential. |
| `PESAPAL_IPN_ID` | Optional | Existing PesaPal IPN registration. |

Never commit production credentials. If a credential was exposed, rotate it
at its provider and update the Render environment before deploying.

## Vercel and Render setup

1. Deploy the frontend from this repository to Vercel. Its build command is
   `npm run build` and its output directory is `public`.
2. Create a Render **Blueprint** from this repository. Render reads
   `render.yaml` and runs `npm ci` and `npm start`.
3. Set `RENDER_API_URL` in the Vercel project to the Render service's HTTPS
   origin, for example `https://morellies-pharmacy.onrender.com`. Do not add
   an `/api` suffix. Set it for the Vercel Production environment; the Vercel
   function proxies API traffic to this origin.
4. Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in Render. Use values
   from the same Supabase project where `backend/database/setup.sql` was run.
   `APP_ORIGIN` and `PESAPAL_PUBLIC_URL` are set by the Blueprint to the
   current Vercel production origin; update them if the Vercel domain changes.
5. Redeploy both services after changing configuration. Open the Render
   service's `/api/health`; it should return `"ok": true` and
   `"syncConfigured": true`. Then open `/api/auth/config`; it should return
   `"enabled": true` through the Vercel domain as well.
6. Test director registration, login, invitations, synchronization, account
   changes, and PesaPal sandbox payments before using the service for live
   pharmacy operations.

The Render Blueprint allows writes only from the Vercel Production origin.
For Preview deployments, set `APP_ORIGIN` to the exact preview origin before
testing write operations; do not allow arbitrary origins.

The Blueprint uses Render's free web-service plan to avoid unexpected
charges. Free instances can spin down while idle; this can add latency to
the first request after inactivity. Choose a paid plan if the pharmacy needs
uninterrupted availability.

On a fresh hosted installation, the first account registered without an
invitation becomes the director. Existing local accounts and passwords are
not imported; staff need new invitations and hosted registrations.

## Local development and data

Copy `.env.example` to `.env`, add the server-side Supabase credentials, run
`npm start`, and open `http://localhost:3000`. Run tests with `npm test`.

The browser keeps an IndexedDB copy and queues edits made while an already
authenticated session is offline. Signing in or restoring an expired hosted
session requires a connection. Business data and payment orders are stored in
Supabase when hosted storage is configured; do not rely on Render's
ephemeral local filesystem for persistent application data.

The SQL creates a new schema but does not migrate a MariaDB database or
automatically import device backups. Export existing IndexedDB data with the
app's Backup page and keep an independent copy before changing hosts.
