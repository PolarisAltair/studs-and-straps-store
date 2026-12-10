# Studs & Straps — custom store (Phase 1)

Product catalogue, cart, and Stripe Checkout, running on Node.js/TypeScript + SQLite, deployed as a Docker container on the same EC2 server as Sport101. This is Phase 1 of the build-out plan: stock tracking and PA-numbered invoicing stay in their existing systems for now and plug in at Phase 2 (see the comments in `src/server.ts` for exactly where).

## Run it locally

```bash
npm install
cp .env.example .env    # fill in Stripe test-mode keys
npm run seed             # adds placeholder products so there's something to buy
npm run dev
```

Open http://localhost:3000.

To test the webhook locally, forward Stripe events with the Stripe CLI:

```bash
stripe listen --forward-to localhost:3000/webhooks/stripe
```

Copy the `whsec_...` value it prints into `.env` as `STRIPE_WEBHOOK_SECRET`.

## Configuration

| Variable | Meaning |
| --- | --- |
| `PORT` | Port the app listens on (default `3000`) |
| `DOMAIN` | Public domain, used to build the Stripe redirect URLs |
| `ADMIN_KEY` | Reserved for the Phase 2 admin screens |
| `DB_FILE` | SQLite file path |
| `STRIPE_SECRET_KEY` | Stripe secret key (test or live) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for the `/webhooks/stripe` endpoint |
| `ORG_SLUG` / `ORG_NAME` | Which organization this deployment serves — see "Organizations" below |

## Organizations

Every product and order belongs to an `organizations` row, even though today there's only one (`studsandstraps`). This is the seam for later growth: Polaris Altair's brands (Studs & Straps, Sport101) may eventually spin off into separate legal entities, and Sport101 clubs may want to log their own kit inventory and sell to members through this same kind of backend. Adding either later is "run another deployment with its own `ORG_SLUG`/`ORG_NAME`" (or, for true multiple-organizations-in-one-deployment, resolving the organization per request instead of once at startup) — not a schema change. It's also the natural key for the eventual Zoho Books e-invoicing integration: which organization a sale belongs to is what decides which Zoho Books organization and invoice-number sequence its invoice gets created under.

## Deploying (shares the Sport101 server)

This app runs as its own Docker container on the same EC2 box as Sport101, behind the Caddy instance Sport101 already runs — it does **not** run its own Caddy. See `deploy/CADDY-SNIPPET.txt` for the one-time steps to wire that up.

```bash
sudo bash deploy/install.sh   # first time: installs Docker if needed, creates the shared network, starts the app
sudo bash deploy/update.sh    # after pulling a new version: rebuilds and restarts
```

## What's not here yet (by design — see the build roadmap)

- Admin screens for products/orders, and PA-numbered quotes/invoices (Phase 2)
- Wiring order events into the existing stock-tracking system (Phase 2)
- The pitch-side and medics-order pages (Phase 3)
- A real product catalogue — `npm run seed` adds placeholder items only, for testing checkout end to end
