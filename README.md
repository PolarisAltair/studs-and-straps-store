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

`npm run update-stock` loads real on-hand counts from `src/stock-levels.json`, matched onto the catalogue by product + variant name, and updates **only** the `stock` column (never price, name, description or image). It's safe to re-run any time.

`src/stock-levels.json` is built from the live "Studs & Straps Stock" sheet (the one with the sealed-boxes/shelf-count tracker), which counts one physical on-hand quantity per base variant (colour/size) — shared across every pack size sold from it, since selling a box and selling a single roll both draw from the same pile of rolls. This store's schema doesn't model that shared pool yet: every sellable pack (Single Roll, Box of 6, Box of 24, ...) has its own independent `stock` column. So each SKU's number here is `floor(on_hand / pack size)` — "how many of this exact pack could be sold right now, treating every pack size independently."

That's an honest snapshot, but **it doesn't prevent overselling once real orders start flowing**: selling a Box of 6 won't decrement the Single Roll count, even though they're the same physical rolls. This is a real limitation worth fixing before go-live — it's the same shared-pool problem the Phase 2 stock-system integration needs to solve properly (decrementing the one true on-hand count regardless of which pack size sold, and keeping every pack size for that variant in sync). Treat `update-stock` as a snapshot tool for now, not the final stock model.

Products with no matching stock-sheet entry (currently just the custom logo-print tape, which is made to order rather than held in stock) keep their placeholder stock untouched.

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
