# Studs & Straps — custom store (Phase 1)

Product catalogue, cart, and Stripe Checkout, running on Node.js/TypeScript + SQLite, deployed as a Docker container on the same EC2 server as Sport101. This is Phase 1 of the build-out plan: stock tracking and PA-numbered invoicing stay in their existing systems for now and plug in at Phase 2 (see the comments in `src/server.ts` for exactly where).

## Run it locally

```bash
npm install
cp .env.example .env    # fill in Stripe test-mode keys
npm run seed             # loads the real catalogue from src/catalogue.json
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

## Product catalogue

`src/catalogue.json` is the real catalogue, built from a Shopify product export (Dec 2026): 23 products, 170 variants, with names, descriptions, images and prices (in AED). `npm run seed` loads it in, and re-running it is safe — it refreshes each product's name/description/image but never touches variants/stock for a product that already has them, so it won't wipe out real stock numbers once those exist.

It deliberately excludes two groups from that export:

- The First Aid / medics range (Steri Strips, dressings, bandages, sprays, etc.) and the `taurus-tape-training` test product — these were still in **draft** / unpublished on Shopify, presumably pending the medics order form (Phase 3). Re-export and re-run the catalogue build once that range is ready to go live.
- The two "Hidden" pseudo-products (`Pitch-side Service Charge`, `Delivery Fee – Medics Orders`) — Shopify line-item add-ons with no checkout flow to attach to yet, also Phase 3.

To refresh the catalogue later (new products, price changes), regenerate `src/catalogue.json` from a fresh Shopify export and re-run `npm run seed`.

### Stock levels

Real stock is held per physical base variant (e.g. "Black / 5cm x 4.5m"), shared across every pack size it's sold as — a single roll, a box of 6, a box of 24. Selling any of them draws from the same on_hand rolls, and a `stock_pools` table (see `src/db.ts`) models that directly: one row per base variant with an `on_hand` count, and each `variants` row that sells from it carries a `pool_id` and a `pack_size` (how many physical units that pack consumes). A pooled variant's real availability is always computed as `floor(on_hand / pack_size)` — in `/api/products`, at checkout, and nowhere cached — so it can never drift out of sync with the pool.

`npm run update-stock` loads `src/stock-pools.json` (built from the live "Studs & Straps Stock" sheet — the one with the sealed-boxes/shelf-count tracker) and upserts each pool's `on_hand`, linking every matching variant to it. It only ever touches `stock_pools.on_hand` and `variants.pool_id`/`pack_size` — never price, name, description or image — and is safe to re-run any time the stock sheet changes.

Checkout (`POST /api/checkout`) now rejects a request for more than a variant's real availability *before* creating a Stripe session, and the `checkout.session.completed` webhook decrements the shared pool (by quantity × pack size) rather than an independent per-SKU counter — so selling a box of 6 correctly reduces what's left to sell as single rolls or boxes of 24 of the same colour/size, closing the overselling gap flagged when stock levels were first loaded in.

A product/variant with no pool (currently just the custom logo-print tape, which is made to order rather than held in stock) falls back to its own `stock` column, unaffected by any of this.

One known limitation: stock is checked at the moment a checkout session is created, not reserved for the few minutes the customer is on the Stripe payment page. Two near-simultaneous checkouts for the last unit of something could both pass that check before either completes payment — a real but narrow race, and not something this pass tries to close (a proper reservation/hold system is further Phase 2 work, not a one-line fix).

## Deploying (shares the Sport101 server)

This app runs as its own Docker container on the same EC2 box as Sport101, behind the Caddy instance Sport101 already runs — it does **not** run its own Caddy. See `deploy/CADDY-SNIPPET.txt` for the one-time steps to wire that up.

```bash
sudo bash deploy/install.sh   # first time: installs Docker if needed, creates the shared network, starts the app
sudo bash deploy/update.sh    # after pulling a new version: rebuilds and restarts
```

## What's not here yet (by design — see the build roadmap)

- Admin screens for products/orders, and PA-numbered quotes/invoices (Phase 2)
- Wiring order events into the existing stock-tracking system (Phase 2)
- The pitch-side and medics-order pages, and the First Aid / medics product range that sells through them (Phase 3)
- Real stock levels (every variant currently seeds with a placeholder — see "Product catalogue" above)
