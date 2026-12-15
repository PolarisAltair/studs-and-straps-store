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

### Store categories

The main store page groups products under headings — **Taurus Tapes, Taping Accessories, Physio Accessories, First Aid**, always in that order (`CATEGORY_ORDER` in `server.ts`), so Taurus's own range stays at the top and the not-yet-sourced First Aid range sits at the bottom rather than mixed in. This is a nullable `category` column on `products`, set from `src/categories.json` (`{ productSlug: categoryName }`, derived from each product's original Shopify tags) via `npm run update-categories` — same pattern as `update-stock`/`update-discounts`/`update-channels`: edit the JSON, re-run the script, no code or HTML change needed. A product the file doesn't mention still shows, grouped under "Other" at the very end, rather than silently disappearing — `update-categories` also prints any active product it didn't find a category for, so a newly added product doesn't go unnoticed. `GET /api/products` does the sorting server-side (by category order, then name) for every caller, including the pitch-side and medics order forms; `public/app.js` just drops in a heading whenever the category changes from the previous product, so it can never fall out of sync with the server's own order.

## Payments, discounts, and manual orders (Phase A)

Every order now tracks more than one `total_cents` figure, because the Taurus Tape Ltd commission agreement needs to see the pieces separately: `payment_method` (`card` / `bank_transfer` / `cash` / `paypal`), `subtotal_cents` (before any discount), `discount_cents`, `discount_code` (if one was used), `discount_source`, and `delivery_fee_cents`. `total_cents` keeps its existing meaning — the amount actually collected, i.e. `subtotal_cents - discount_cents + delivery_fee_cents`.

`discount_source` is either `taurus_approved` or `polaris_discretionary`, and it's the field the monthly Taurus commission report hinges on: a Taurus-approved discount still counts the full discounted price as what Taurus earns its 20% on, while a Polaris-discretionary discount (one Taurus never signed off on) is borne by Polaris alone and excluded from Taurus's cost base. Every discount needs this classification — whether it comes in through a stored discount code (which carries its own `taurus_approved` flag) or as an ad-hoc amount on a manual order (where `discountSource` must be supplied explicitly alongside `discountCents`, or the order is rejected).

### Discount codes

The `discount_codes` table holds organization-scoped codes, looked up case-insensitively. Three kinds:

- `percent` — a percentage off the subtotal
- `fixed_cents` — a flat amount off
- `free_delivery` — zeroes the delivery fee, regardless of what was requested

Each code carries its own `taurus_approved` flag, plus optional `max_uses` / `expires_at` / `active` guards. `src/discount-codes.json` is the source list — currently `EMIL15` (15% off, Polaris-discretionary, matching its historical Shopify usage) and `MEDICSDELIVERY` (free delivery, Polaris-discretionary). `npm run update-discounts` upserts it into the database; re-running it is safe (it never resets `used_count`).

`POST /api/checkout` accepts an optional `discountCode` and applies it via an ad-hoc Stripe coupon created at checkout time (Stripe Checkout line items can't go negative, so the coupon is how the locally-computed discount and what Stripe actually charges stay in sync).

### Manual orders (bank transfer, cash, PayPal)

Not every sale should have to go through Stripe's cart checkout — a pitch-side cash sale or a bank transfer from an existing customer needs to be recorded without one. `POST /api/orders/manual` does that: it's protected by a shared-secret `x-admin-key` header (checked against the `ADMIN_KEY` env var), validates the cart against real stock the same way checkout does, creates the order immediately as `status='paid'` (no Stripe session involved), and decrements stock right away through the same pool-aware logic the webhook uses.

It accepts either a `discountCode`, or an ad-hoc `discountCents` with a required `discountSource` — the endpoint has no way to infer Taurus-vs-Polaris for a discount that isn't a known code, so it insists on being told.

```bash
curl -X POST https://beta.studsandstraps.com/api/orders/manual \
  -H "Content-Type: application/json" \
  -H "x-admin-key: $ADMIN_KEY" \
  -d '{"items":[{"variantId":156,"quantity":2}],"paymentMethod":"bank_transfer","discountCode":"EMIL15","deliveryFeeCents":2500}'
```

## Quotes (Phase B)

`POST /api/quotes` (admin-key protected, same as manual orders) records a quote the way `finance/invoice-numbering-system.md` rule 11 numbers them: `PA-Q-YYYY-NNNN`, its own sequence separate from invoices, resetting each year. A quote's items can name a real catalog `variantId` (its current price and name are pulled in as defaults — both overridable, since a quote is a price at a point in time, not a live link to the catalog) or be entirely freeform — `description` + `unitPriceCents` with no `variantId` — because real quotes regularly carry lines that aren't in the catalog at all: Arasca first-aid items repriced at ex-VAT + 10% (rule 13), or made-to-order custom logo print at a quoted rate. `availability` (`in_stock` / `on_order` / `subject_to_availability`) is informational only — it's auto-filled from current stock for a catalog item if not given, but never enforced, because **quotes are never deducted from stock** (rule 11) — creating or revising one has no effect on any `stock_pools` row.

```bash
curl -X POST https://beta.studsandstraps.com/api/quotes \
  -H "Content-Type: application/json" \
  -H "x-admin-key: $ADMIN_KEY" \
  -d '{
    "customerName": "Beci (Sevens event)",
    "customerEmail": "asbbalance@gmail.com",
    "items": [
      {"variantId": 156, "quantity": 7},
      {"description": "Cotton gauze swabs 5x5, pk100 (Arasca +10%)", "quantity": 2, "unitPriceCents": 1375, "availability": "on_order"}
    ],
    "deliveryFeeCents": 2500
  }'
```

`valid_until` defaults to 30 days from the quote date (rule 11's "Valid Until (30 days)"), overridable with `validDays`.

A quote moves `draft → sent → accepted / declined / expired` via `POST /api/quotes/:quoteNumber/status`. Accepting only records `accepted_at` — per rule 11 that's the moment the next PA invoice number would be issued, but actually assigning `PA-YYYY-NNNN` and generating the invoice is Phase C, deliberately not done here (a quote's items don't all map to real catalog variants, and acceptance doesn't by itself mean paid or ready to ship).

A revised quote (rule 12) keeps its number with a new `-R` suffix: `POST /api/quotes/:quoteNumber/revise` (accepts either the base number or any existing revision's number — it always revises whichever revision is currently latest) marks the old revision `superseded` and creates the next one, recording the link both ways (`supersedes` / `superseded_by`).

Splitting one enquiry into several quotes by availability (rule 14 — stock / Taurus order / other sourcing, each its own number) is the same `POST /api/quotes` call with a `supersedes` field naming the quote_number(s) it replaces; each one is marked `superseded` and points at the new number. `supersedes` takes a single string or an array, for splitting into more than one.

`GET /api/quotes` (optionally `?status=`) lists quotes; `GET /api/quotes/:quoteNumber` returns one with its items.

## Invoices (Phase C)

Every sale eventually gets a PA-numbered invoice for the books, regardless of how it was sold — cart checkout, a manual bank/cash/PayPal sale, or one converted from an accepted quote. `POST /api/orders/:orderId/invoice` allocates the next `PA-YYYY-NNNN` (idempotent — calling it again just returns the number already assigned) and `GET /api/orders/:orderId/invoice.pdf` renders the PDF, always from the order's *current* data: subtotal/discount/delivery/total, items, and a status mark that reflects whatever the order's real `status`/`paid_at`/`delivered_at` are right now (`PAID & DELIVERED`, `PAID`, `DELIVERED · PAYMENT PENDING`, or `PAYMENT DUE` — rules 8 and 10). There's no separately-stored invoice status to go stale: mark an order paid or delivered and the next PDF fetch reflects it immediately.

**Before this app issues a single real invoice**, seed the sequence with the last number already in `finance/invoice-numbering-system.md`'s register — this is not optional:

```bash
curl -X POST https://beta.studsandstraps.com/api/invoices/seed-sequence \
  -H "Content-Type: application/json" -H "x-admin-key: $ADMIN_KEY" \
  -d '{"year": 2026, "lastIssuedSequence": 16}'
```

Without this, the app would start from `PA-2026-0001` and collide with an invoice already issued by hand. `getNextInvoiceSequence` refuses outright to allocate a number for a year that hasn't been seeded, rather than silently defaulting to 0 — an unseeded year fails loudly instead of quietly colliding. Seeding only moves the counter forward; it refuses to lower it.

An accepted quote becomes an order via `POST /api/quotes/:quoteNumber/order` (copies its items — catalog or freeform — customer details and totals; idempotent, same as invoicing). This deliberately does **not** decrement stock or assign an invoice number by itself — those are the separate `POST /api/orders/:orderId/delivered` and `POST /api/orders/:orderId/invoice` calls, because a quote-derived sale's stock should only be committed once goods actually ship, not the moment the quote is accepted (matching how the real register shows stock "deducted on delivery", sometimes days after payment). `decrementStockForOrder` now guards against running twice for the same order (`orders.stock_decremented_at`) — safe to call `/delivered` on any order regardless of whether its stock was already decremented at payment time (checkout, manual sale) or is only decremented now (quote-derived).

`POST /api/orders/:orderId/mark-paid` records payment arriving after the invoice was issued (the normal case for a quote-derived sale) — `paymentMethod`, optional `paymentReference`. `POST /api/invoices/:invoiceNumber/void` marks an invoice VOID with a required reason, keeping its number rather than reissuing it (rule 3).

### Credit notes, delivery notes, PAY ONLINE, and a Zoho Books export

`POST /api/invoices/:invoiceNumber/credit-notes` (`{ reason, amountCents }`) issues a `PA-CN-YYYY-NNNN` (rule 2) against an existing invoice — `amountCents` is whatever was actually agreed, partial or full, not derived from the invoice (e.g. the AED 25 duplicate-delivery refund noted against PA-2026-0010). Unlike invoices, this sequence does **not** need seeding before first use — the real register has no credit notes issued yet, so there's nothing to collide with — but `POST /api/credit-notes/seed-sequence` exists for parity if one's ever issued by hand first. `GET /api/credit-notes` lists them; `GET /api/credit-notes/:creditNoteNumber/pdf` renders the PDF.

`POST /api/orders/:orderId/delivery-notes` issues a `DN-YYYY-NNNN` (rule 7) — omit `items` to snapshot the full order as it stands, or pass `{ items: [{ description, quantityDue }] }` to cover only part of it, for a partial delivery (PA-2026-0001/Mediclinic needed three delivery notes across three separate shipments of the same order, so there's deliberately no one-note-per-order constraint). The PDF has no prices at all — a tick box, item, Qty Due, a blank Qty Delivered and Notes column, five spare blank rows for anything added by hand at the point of delivery, and two signature blocks (Received by client / Delivered by). **This sequence DOES need seeding** — the real register already has DN-2026-0001 through DN-2026-0014 — run `POST /api/delivery-notes/seed-sequence` with `{"year": 2026, "lastIssuedSequence": 14}` before issuing the first one through this app, same reasoning as the invoice sequence.

`GET /api/orders/:orderId/pay` is the rule-15a "PAY ONLINE" link: deliberately the one endpoint in this whole section with **no** `x-admin-key` check, because it's meant to be clicked directly by a real customer from the invoice PDF, not called by Emil's own tooling. It creates a fresh Stripe Checkout session for the order's current `total_cents` as a single line item and redirects straight to it; setting the order's `stripe_session_id` to that new session means the existing `checkout.session.completed` webhook marks it paid and decrements stock exactly like a normal cart checkout, with no webhook changes needed. Already-paid redirects to `/success.html` instead of charging again; a voided invoice is refused. `GET /api/orders/:orderId/invoice.pdf` automatically includes this link on the PDF whenever the order is unpaid and the invoice isn't void.

`GET /api/invoices/export.csv` is a CSV, not a live Zoho Books API integration (that needs Emil's own Zoho OAuth app and credentials, which don't exist yet). One row per invoice line item — delivery fee, pitch-side service charge, and any discount each get their own synthetic line, matching exactly how they're already itemized on the invoice PDF — because Zoho's importer expects a multi-line invoice as repeated rows sharing one Invoice Number. The column names are sensible labels, not guaranteed to be Zoho's own exact field names; its own import flow has a "Map Fields" step where every column gets remapped by hand regardless, and this hasn't been tested against a real Zoho Books account — check it against Zoho's sample template before relying on it for a real import.

**Not done here, by design:**
- The PDF's business/bank details come from env vars (`INVOICE_ISSUER_*`, `INVOICE_BANK_*` — see `.env.example`), left blank until you fill them in on the server. Unset, they render as visible `[Set ... in .env]` placeholders on the PDF itself rather than blank or fabricated — fill these in with the real values before sending a generated invoice to an actual customer.
- A real Zoho Books e-invoicing integration (live API, OAuth) — the CSV export above is the buildable-today version; the full integration needs Zoho credentials Emil hasn't set up yet.

All of the endpoints above now also have a front end — see "Admin UI (Phase G)" below.

## Pitch-side and medics order forms (Phase D)

Two customer-facing pages replace the old hard-coded Shopify pages (`sales/order-forms.md`): `public/pitch-side.html` and `public/medics-order.html`. Both pull their product lists live from the database rather than a hand-edited HTML list, so a line that sells out just disappears (shown disabled, not deleted) with nothing to edit — the exact pain point in `inventory/stock-system.md` rule 10.

Which products show on which form is **tag-based**: `src/channels.json` maps `{ productSlug: { variantName: [channelTag, ...] } }`, applied to the live `variants.channels` column by `npm run update-channels` (same pattern as `update-stock`/`update-discounts` — re-run it any time the curated lists change, no code or HTML edit needed). Three channels:

- `pitch_side_in_stock` — pitch-side page, section 1 ("In stock — take it today"): the curated single-roll/each list from `sales/order-forms.md`, tagged by hand in `channels.json`.
- `pitch_side_order_in` — pitch-side page, section 2 ("Order in — delivered to you"): **not** a stored tag. Computed at request time as every active product except Custom Logo Print (made to order), minus whatever's tagged `pitch_side_in_stock` — so a line dropped from the in-stock tag falls straight into this list automatically.
- `medics_order_form` — the medics WhatsApp order form: full boxes only, tagged by hand in `channels.json` same as the in-stock list.

`GET /api/products?channel=<tag>` returns just that channel's catalog (plain `GET /api/products`, used by the main store, is unchanged). `POST /api/checkout` accepts an optional `channel`, and re-validates server-side that every item in the cart is actually allowed on that channel (not just trusted from what the page displayed) — mirrors the existing stock-amount check.

Business rules specific to each channel are enforced server-side, not left to the page:

- **`pitch_side_in_stock`**: adds a 10% pitch-side service charge, computed from the goods subtotal and rounded to the nearest AED (`finance/invoice-numbering-system.md` rule 19) — shown on the invoice as its own "Pitch-side service charge" line, kept in `orders.service_charge_cents`, deliberately **separate from `subtotal_cents`** so it stays out of the Taurus commission base, same reasoning as `delivery_fee_cents`. Delivery is the customer's choice (pitch-side collection, free; or Standard, AED 25) — whatever the page sends.
- **`pitch_side_order_in`** and **`medics_order_form`**: always carry the fixed AED 25 delivery fee waived via the `MEDICSDELIVERY` code, so the customer pays AED 0 — forced here regardless of what the request sends, not merely defaulted, so a page bug or a direct API call can't skip it or substitute a different code.

Each order also gets `orders.channel` set and an auto-composed `orders.notes` line matching the real historical phrasing exactly (e.g. `"Pitch-side order · ITEMS TO ORDER · Jane Doe · DELIVERY (AED 25 fee paid)"` — yes, it still says "fee paid" even though `MEDICSDELIVERY` nets the customer to AED 0; that's the existing convention being replicated, not a bug), for Taurus-report-style reconciliation later (Phase E).

Note: Custom Logo Print aside, every product sellable through these two pages today is already in `src/catalogue.json` (ordinary Taurus tape/accessories). The separate "First Aid / medics product range" mentioned in `inventory/stock-system.md` is still draft/unpublished and genuinely isn't in the catalog yet — adding it is its own task, not part of this phase.

**Not done here, by design:**
- No admin UI for editing `channels.json` — it's still a JSON file + `npm run update-channels`, same pattern as stock pools and discount codes; this wasn't in scope for the admin UI built in Phase G below.
- `/api/orders/manual` (bank transfer/cash/PayPal, admin-only) doesn't record a `channel`/service charge — these two pages only ever create orders through `POST /api/checkout`.

## Taurus monthly commission report (Phase E)

`GET /api/reports/taurus-commission?year=2026&month=11` (admin-protected) computes the derivable "sales" half of `finance/taurus-monthly-reports.md`'s monthly report directly from order data — one row per order paid that calendar month (grouped by `paid_at`, since commission is "earned in the month payment is received", not the order date), with per-order and total commission/Taurus-share figures. `GET /api/reports/taurus-commission.csv?year=2026&month=11` is the same data as a CSV.

The commission math follows the agreement exactly:
- No discount, or a `polaris_discretionary` one (e.g. `EMIL15`): Taurus still gets its full 80% of list price — the discount comes entirely out of Polaris's own 20% cut (rule 2.3), never out of Taurus's share. Standard box-of-6/bulk-box list pricing was never modeled as a "discount" at all (it's just each pack size's own list price), so rule 2.4 ("box discounts don't reduce commission") falls out automatically.
- `taurus_approved` (e.g. the Exiles AED 12.61, approved during Taurus's visit): Taurus bears its proportional share too — commission is 20% of the *net* amount actually collected.
- Either way, the Taurus share is computed as the exact complement of the commission against the commission base (not independently rounded), so the two always sum correctly with no rounding gap.

Deliberately excluded from every figure here, per the agreement: the 10% pitch-side service charge (entirely Polaris's — the agreement says not to even mention it in a Taurus report, so it's left out, not just zeroed), and any order whose invoice has been voided. Delivery fees aren't part of the commission base either, but — unlike the service charge — they *are* still money owed to Polaris on top of commission, so they're broken out as their own total, matching how the real reports add them on ("Commission 586.08 + delivery 65 = 651.08 to Polaris"). `cashCollectedCents` totals what was collected by `payment_method: 'cash'` — money already in Polaris's hands rather than the bank account, which reduces what Polaris still needs to draw/transfer.

**Not done here, by design** — none of it lives in this app's data, so it still needs the same manual reconciliation as before:
- Prior-month carryover or over-draw between Polaris and Taurus.
- Taurus-approved expenses (freight, customs, excess baggage, PayPal/Shopify/SWIFT fees) — these are operational costs, not per-order data.
- Actual bank transfers already made, or bank/trust account balances.
- Training/service sales (no training product exists in this catalog, so there's nothing to exclude in code — flag it by hand if that ever changes).

## Admin UI (Phase G)

A single static dashboard at `/admin/` (`public/admin/index.html` + `admin.js` + `admin.css`) over the admin API above — no build step or framework, same plain fetch-and-DOM style as the rest of `public/*.js`. It's gated by the same `x-admin-key` header every curl command in this README already uses: the first visit prompts for it, keeps it in `sessionStorage` for that browser tab only, and re-prompts if the server ever rejects it (key rotated, typo, etc.). It's served as a plain static page with no link from the storefront and no search-engine indexing (`<meta name="robots" content="noindex, nofollow">`) — it isn't linked anywhere a customer would find it, but nothing stops someone who knows the URL from loading the page itself (they just can't do anything without the real key, same as a bare curl call).

Tabs:
- **Orders** — filter by status/channel/search, click a row for the full detail: items, totals breakdown, customer info, and every action an order can take (create invoice, mark paid, mark delivered, void the invoice, issue a credit note, create a delivery note), each as a small form in a modal rather than a separate page.
- **New manual order** — the `POST /api/orders/manual` form (bank transfer/cash/PayPal), with a catalog item picker instead of hand-typing variant IDs.
- **Quotes** — list, filter by status, view/revise a quote, walk its status through sent → accepted/declined/expired, and convert an accepted quote to an order. The "new quote" and "revise" forms share one item-row builder that supports both catalog variants and freeform (non-catalog) lines, same flexibility as the API itself.
- **Invoices** — every invoice with its void state, a link to its order, a PDF download, and the Zoho Books CSV export button.
- **Credit notes** / **Delivery notes** — read-only lists (both are created from an order's own detail view, not from these tabs) with PDF downloads and a link back to the order.
- **Taurus report** — year/month picker over `GET /api/reports/taurus-commission`, rendered as the same summary tiles + per-order table + notes the API returns, plus a CSV download.

One implementation note worth recording: every PDF/CSV route is admin-key-gated, so a plain `<a href>` can't be used for "download the PDF" (it can't send the header) — the UI fetches each as a blob client-side instead. The first version of this opened PDFs with `window.open(blobUrl)` for an in-tab preview; testing it in a real (if headless) Chromium showed that falls over unpredictably — a `blob:` URL opened in a freshly-created window after an `await` doesn't reliably navigate, with no error, just a blank tab. Every PDF and CSV in this UI is instead always a straight browser download (`<a download>`), same as the CSV export already was — one consistent, reliably-working behavior everywhere rather than a preview that sometimes silently does nothing.

**Not done here, by design:**
- No login/session beyond the single shared `ADMIN_KEY` typed into the browser once — there's no per-user admin accounts, audit log of who did what, or key expiry. Fine for Emil being the only admin today; would need real auth before anyone else gets access.
- No editing of `src/catalogue.json`, `src/channels.json`, stock pools, or discount codes from the UI — those are still the existing JSON-file-plus-`npm run update-*` workflow.
- No bulk actions (e.g. mark several orders delivered at once) — every action is one order/quote/invoice at a time, matching the granularity of the underlying endpoints.

## Order confirmation emails, legal pages, and PayPal (Phase H)

### Order confirmation emails

`src/email.ts` sends a plain-SMTP order confirmation via `nodemailer` (added as a real dependency — it ships its own TypeScript types) whenever an order becomes paid: the Stripe webhook, `POST /api/orders/manual` (already inserted paid), and `POST /api/orders/:orderId/mark-paid` (the quote-derived path) all fire it, fire-and-forget, right after their existing post-payment work. It's provider-agnostic — any SMTP server works, including a real mailbox's own SMTP or a transactional-email service's SMTP credentials:

```
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
```

Left unset (`SMTP_HOST`/`SMTP_FROM` both required), `emailConfigured()` is false and the app quietly never sends anything — no crash, no retry loop, same graceful-degradation pattern as an unset `ADMIN_KEY` or `STRIPE_SECRET_KEY`. An order with no email address on file is skipped silently the same way. `orders.confirmation_email_sent_at` (null until sent) guards against sending twice for the same order across the three call sites. The email shows the invoice number and the quote number it came from when either already exists at send time — for a cart-checkout order that's usually neither yet (the invoice isn't created until someone calls `POST /api/orders/:orderId/invoice`), which is correct, not a bug: the confirmation is about the order being placed/paid, not the invoice being issued.

Tested locally against a throwaway local SMTP catcher (not part of the shipped app) across a plain cash order, a quote-converted order with an invoice number already assigned, an order with an ad-hoc discount, and an order with no email address — all four produced the expected email (or correctly no email at all). **Not tested against a real SMTP provider** — that can only happen once real `SMTP_*` values are set on the server; if the first real send fails, check the server log (`maybeSendOrderConfirmation` logs any error that isn't the benign "not configured" case) before assuming the code itself is wrong.

### Seller/admin copy

A second, plain internal-facing notification goes to the business itself alongside the customer-facing one above — before this, nobody at Polaris Altair was told a paid order had come in at all. It's not a restyled copy of the customer email: it leads with the customer's name and email (the customer copy never states their own email back to them, so that'd be useless here) and drops the "thanks for your order" framing in favour of "New paid order #N".

```
ADMIN_NOTIFICATION_EMAIL=
```

Defaults to `INVOICE_ISSUER_EMAIL` (already set for invoicing) when left unset, so no new configuration is required on a server that already has that set — only set `ADMIN_NOTIFICATION_EMAIL` if orders should go to a different inbox than invoices do (a shared `orders@` address, say). Gated on its own `orders.admin_notification_sent_at` column rather than reusing `confirmation_email_sent_at`, because the two are genuinely independent: a walk-in/manual order with no customer email on file still gets the admin notified even though the customer copy never fires, and resending one should never be read as implying the other already went out. Same silent-on-"not configured" / logged-on-real-failure behaviour as the customer email, and the same fire-and-forget call site (`maybeSendOrderConfirmation` now does both, independently gated, in the one place already called from all four "order became paid" paths).

Tested the same way as the customer email above: a cash order with a customer email (both copies sent, admin copy correctly led with the customer's name/email), and a cash order with no customer email on file (customer copy correctly skipped, admin copy still sent with "(none on file)").

### Legal pages (Terms, Privacy, Returns & Shipping)

Three static pages under `public/legal/` — `terms.html`, `privacy.html`, `returns.html` — linked from the footer of every storefront page (main store, pitch-side, medics order form, and each other). Content is built from facts already established elsewhere in this project (legal entity, free zone, the Taurus "Authorised Agent" line, UAE-only shipping, AED pricing, delivery fees, payment methods, custom/made-to-order non-cancellation) plus reasonable, clearly-flagged defaults for anything not already decided anywhere (the returns window, who pays return shipping, the refund turnaround).

**These three pages are an unreviewed draft, not final legal text.** Each file says so in an HTML comment at the top of its source, but that's a note to whoever next edits the file, not a substitute for the real thing: **have a qualified lawyer — ideally one familiar with UAE / Ajman free-zone rules — review all three before relying on them with real customers.** Nothing about them should be treated as legally sound just because they're live on the site.

### PayPal as a second payment rail

Alongside Stripe, not instead of it — every checkout-capable page (main store, pitch-side's two baskets, medics) can offer both. Implemented as plain `fetch` calls to PayPal's own REST API (`src/paypal.ts`: OAuth2 client-credentials token, Orders v2 create + capture) rather than `@paypal/checkout-server-sdk` (which PayPal itself has been winding down) or the newer `@paypal/paypal-server-sdk` — three small JSON calls don't need an SDK dependency, and it keeps the same plain, auditable style as the rest of this codebase (no ORMs, raw SQL, no heavy abstractions elsewhere either).

```
PAYPAL_CLIENT_ID=
PAYPAL_CLIENT_SECRET=
PAYPAL_ENV=sandbox   # set to "live" only once using real (live) PayPal app credentials
```

Left unset, `paypalConfigured()` is false: `GET /api/config/paypal` reports `{enabled:false}`, the storefront's PayPal button never appears (the button container is removed from the page entirely, not just hidden), and the two checkout routes return `503`. Stripe is completely unaffected either way.

Three new routes, all reusing the exact same cart/channel/delivery/discount/service-charge validation Stripe's checkout uses — `POST /api/checkout`'s request logic was extracted into a shared `resolveCheckoutRequest()` specifically so the two payment rails can never quietly price the same cart differently:
- `GET /api/config/paypal` — public (no admin key), tells the frontend whether to render a PayPal button and what client ID / currency to use, same trust model as Stripe's publishable key.
- `POST /api/checkout/paypal/create-order` — resolves the cart, creates the PayPal order first, and only inserts the local `orders` row (status `pending`, `payment_method='paypal'`, `paypal_order_id` set) once that succeeds — same external-call-before-local-row ordering Stripe's own handler uses, so a failed/unreachable PayPal API never leaves an orphaned order behind.
- `POST /api/checkout/paypal/:paypalOrderId/capture` — called by the PayPal Buttons' `onApprove`. Captures the payment, then does exactly what the Stripe webhook does for a card payment: marks the order paid, decrements stock once, records discount-code use, and fires the order-confirmation email. Idempotent against being called twice (a flaky network can make the browser retry) — an already-paid order just confirms success rather than attempting a second capture, which PayPal itself would also reject. Also fills in the order's email from PayPal's own payer email if nothing was collected earlier in the flow (the main store doesn't ask for an email before checkout at all — Stripe's hosted page is normally what collects it there; PayPal's popup plays the same role).

Frontend: `public/paypal-checkout.js` is a small shared helper (`renderPaypalButton(containerId, getCheckoutPayload)`) used by `app.js` and both `order-form.js` baskets. It checks `/api/config/paypal` once, loads PayPal's own JS SDK only if enabled, and renders a PayPal Buttons widget next to the existing "Checkout" button — same show/hide-when-cart-is-empty behavior as the Stripe button.

#### PayPal can't actually hold or move AED — every PayPal order is charged in USD

**PayPal has no AED settlement currency at all, for any merchant account, in any country.** This isn't an account-configuration issue to fix — it's confirmed on PayPal's own currency reference (AED only appears in their FX-quote list, never in the list of currencies an order/capture can be created in) and is a well-known wall every UAE merchant integrating PayPal hits. It's the same reason the existing manual PayPal sales already settle into a separate WIO USD account rather than AED (`finance/invoice-numbering-system.md` rule 16) — PayPal simply can't hold AED. Found the hard way: the first live test had the PayPal popup open, then silently bounce back to the cart with no usable error — that's what this looks like in practice, not a crash or a clear rejection.

The fix: every PayPal order is created and charged in **USD**, converted from the order's AED total at the UAE's official fixed USD peg — `1 USD = AED 3.6725`, set by the Central Bank since 1997 (`AED_PER_USD_PEG` in `src/paypal.ts`). This is a government-set constant, not a market rate that drifts day to day, so hardcoding it is exact, not an approximation that needs refreshing. The conversion happens only at the PayPal API boundary, inside `createPaypalOrder()` — the catalogue, Stripe, invoices, the admin UI, and the Taurus report all stay entirely in AED, untouched. `GET /api/config/paypal` reports `currency: 'USD'` and `aedPerUsd: 3.6725` so the frontend both loads the PayPal SDK with the matching currency and shows the customer a plain note next to the button ("PayPal charges in USD, converted at the official fixed rate…") before they click through — PayPal's own approval screen still shows the exact amount before anything is charged.

**Tested locally**: the config endpoint's enabled/disabled branches (now also carrying `currency: 'USD'`/`aedPerUsd`), the 503s when unconfigured, the capture route's 404 (unknown PayPal order) and idempotent already-paid responses, that a failed `create-order` call leaves no orphaned row, the AED→USD conversion math directly (`aedCentsToUsdCents`), and (via Playwright) that the button container shows/hides/removes itself correctly and that the PayPal SDK script is requested with `currency=USD`. **Confirmed live by Emil**: a full real sandbox checkout on `beta.studsandstraps.com`, start to finish — PayPal popup opens, shows the USD amount, customer logs in with a sandbox buyer account (not the merchant's own sandbox account — PayPal refuses to let an account pay itself, a different error from the AED one above), and lands on the "Thank you!" page.

#### A few things that live testing then surfaced

- **Errors from a failed PayPal checkout (e.g. an item going out of stock between adding it to the cart and paying) were being swallowed by a generic "Something went wrong with PayPal" alert.** `renderPaypalButton()` now takes an optional `errorId` (shows the real message inline, same `<p class="error-text">` the Stripe button already uses, instead of a browser `alert()`) and surfaces whatever message the server actually gave (`"Only 2 of X left in stock"`, `"Cart is empty"`, etc.) rather than a hardcoded string.
- **The pitch-side and medics order forms' required-field checks (name/email, delivery address) were never actually enforced for the PayPal button** — only the Stripe "Checkout" button ran `validateBeforeCheckout()` before this. `renderPaypalButton()` now takes an optional `validateBeforeCheckout` too, run before the request ever reaches the server, so both payment rails enforce the same requirements on the same page.
- **The main store (`index.html`/`app.js`) never asked for a name, email, phone, or delivery address at all, for either payment rail** — unlike the pitch-side and medics pages, which always have. Every main-store order ships (there's no pitch-side-style collection option here), so an address is operationally required regardless of how it's paid for. Added the same "Your details" fields the other two pages already have, with the same validation (name-or-email, plus a delivery address, before checkout starts) — this is what Emil meant by "we have no idea who or where they are" showing up on a real PayPal order.
- **Even where PayPal does supply a name and shipping address** (from the buyer's own PayPal profile, shown as "Ship to: …" in its popup, on by default with no extra request parameters needed), the capture handler was only ever reading the payer's email out of that response and discarding the rest. It now also fills `customer_name`/`customer_address`/`customer_phone` from PayPal's capture response the same way it already filled `email` — COALESCE, so it only fills a gap, never overwrites what the order form itself already collected.
- Added a plain "── or ──" divider between the Stripe "Checkout" button and the PayPal button (Emil asked what distinguished the two) — lives inside the same container PayPal's button does, so it only ever appears together with a working PayPal button, never floating above empty space when PayPal isn't configured.

## Deploying (shares the Sport101 server)

This app runs as its own Docker container on the same EC2 box as Sport101, behind the Caddy instance Sport101 already runs — it does **not** run its own Caddy. See `deploy/CADDY-SNIPPET.txt` for the one-time steps to wire that up.

**Shared-server rules (learned the hard way on 14–15 Dec 2026):** `app.sport101.ae` briefly served this app's own site instead of Sport101's, because both projects' Compose services were named the generic `app` on the shared `edge-net` network, and Compose registers a service's name as a network alias there — whichever container most recently claimed that alias is what a bare `app:<port>` proxy target resolves to. Fixed by giving every container on this shared network an unambiguous name (this app's Compose service is `studsandstraps-app`, matching its `container_name`, not the generic `app`) — never go back to a generic service name here. The other half of the fix lives in Sport101's own Caddyfile/repo, not this one: their Caddy (not ours) is what actually routes `studsandstraps.com`/`www.studsandstraps.com` to `studsandstraps-app:3000`, using a copy of `deploy/CADDY-SNIPPET.txt` pasted into their repo. **Whenever that snippet changes (a new domain, a changed proxy target, anything), tell Sport101/send them the updated block so they can mirror it** — their own automated deploy checks the server's Caddyfile against their repo and will otherwise flag or lose a change made only on the server.

```bash
sudo bash deploy/install.sh   # first time only: installs Docker if needed, creates the shared network, starts the app
```

### Routine deploys are automatic — don't also run `update.sh` by hand

`.github/workflows/deploy.yml` deploys on every push to `main`: it rsyncs the repo to the server as the `claude-deploy` user and runs `deploy/update.sh` over SSH, with no action needed beyond `git push`. Check the GitHub Actions tab on the repo for its status if you want confirmation it ran.

**Do not also run `sudo bash deploy/update.sh` manually after a push.** Both paths rebuild and recreate the exact same Docker container (`studsandstraps-app`); running them within a few seconds of each other races to create a container with that name and one side fails with `Error response from daemon: Conflict. The container name "/studsandstraps-app" is already in use...` — confirmed as the actual cause of a failed deploy on 14 Dec 2026, after it had already been mistaken once for a bug in `update.sh`'s own stale-container cleanup. `deploy/update.sh` is still there for manually recovering a broken deploy or redeploying without a new commit (e.g. after changing something only on the server, like `.env`) — just not as a second, parallel path for an ordinary push.

### Database backups (Phase I)

`npm run backup-db` (`src/backup-db.ts`) takes a safe snapshot of the live SQLite database with better-sqlite3's own online backup API — not a plain file copy, which can miss not-yet-checkpointed writes since the app runs in WAL mode — gzips it to `backups/store-<timestamp>.db.gz`, and prunes anything older than `BACKUP_RETENTION_DAYS` (default 14) so the directory doesn't grow forever. `./backups` is already bind-mounted into the container (`docker-compose.yml`), so a backup taken inside the container lands on the host too.

`deploy/backup.sh` wraps this for cron: it runs `docker compose exec -T app npm run backup-db` and appends output to `backups/backup.log`. Add it to the server's crontab once, e.g. for a nightly 2am run:

```bash
sudo crontab -e
# add:
0 2 * * * /path/to/studs-and-straps-store/deploy/backup.sh
```

**Not done here, by design:** this only runs where the crontab line above has actually been added — `deploy/install.sh`/`update.sh` don't add it automatically, so it needs that one manual step on the server; and restoring from a backup is a manual `gunzip` + `better-sqlite3`/`sqlite3` file-swap, not a scripted restore command (deliberately — restoring is rare and risky enough that an explicit, visible manual step beats a one-liner that could be run by accident).

### Monitoring (Phase I)

`GET /health` is a public, cheap (one `SELECT 1`) endpoint for an external uptime monitor to poll — it checks that the DB connection itself is alive, not just that the Express process answers. Point a free uptime service (UptimeRobot, Better Stack, etc.) at `https://beta.studsandstraps.com/health` every few minutes with email/SMS alerting on failure; the container's own `restart: unless-stopped` already recovers from most crashes on its own, so this is about *you* finding out fast, not recovery.

`deploy/backup.sh` pings `BACKUP_HEALTHCHECK_URL` (set in `.env` — see `.env.example`) after every run, if set: the plain URL on success, `$URL/fail` if the backup itself failed. A check URL from `healthchecks.io`'s free tier works well here — it alerts you if the expected daily ping doesn't arrive at all (cron silently disabled, box rebooted without it, etc.), which `backups/backup.log` can't do on its own since nothing's watching it. Left unset, nothing changes — backups still run and log exactly as before.

Instance-level health (is the EC2 box itself up, not just the app) is a CloudWatch alarm on the instance's own `StatusCheckFailed` metric, set up directly in the AWS console/EC2 service — nothing in this repo to wire up for that one.

## What's not here yet (by design — see the build roadmap)

- The separate First Aid / medics product range (still draft/unpublished, not in the catalog) — see "Pitch-side and medics order forms (Phase D)" above for what that phase did and didn't cover. First Aid items will need sourcing from a different supplier before this can move forward; pricing is TBC until that sourcing agreement is in place.
- A real Zoho Books API integration *in this codebase* (automated invoice push via Zoho's own REST API, not the CSV export) — Zoho Books itself (the "Polaris Altair FZE LLC" org, chart of accounts, live Wio bank feeds) is now set up and in active use, but this store's own OAuth client credentials for calling Zoho's API directly from `src/` haven't been created yet, so invoices still move over via the CSV export above until that's built.
- A lawyer's review of the legal pages added in Phase H (see "Legal pages" above) — they're live, but still an unreviewed draft.
- The DNS cutover itself (Phase I) — pointing `studsandstraps.com` at this server and retiring Shopify.

**Confirmed live, 14 Dec 2026:** both payment rails are now genuinely live, not test/sandbox. Stripe's restricted secret key was recreated scoped to just `Checkout Sessions: Write` and `Coupons: Write` (least-privilege — this app never calls any other Stripe endpoint), its live webhook endpoint points at `https://beta.studsandstraps.com/webhooks/stripe` listening for `checkout.session.completed`, and PayPal has its own Live app (separate Live Client ID/Secret from the sandbox one, `PAYPAL_ENV=live`). Emil confirmed both with a real small transaction on each rail. The nightly backup cron job (above) is installed and has produced its first real backup.
