import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DB_FILE = process.env.DB_FILE || 'data/store.db';
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');

// Phase 1 schema: enough to list products, take a Stripe payment and record
// what was bought. PA-numbered invoicing and the real stock-tracking system
// (both already running outside Shopify today) are Phase 2 — see the
// comments in server.ts for exactly where they plug in.
//
// `organizations` is the multi-tenant seam: today there's exactly one row
// (this brand), resolved from ORG_SLUG/ORG_NAME at startup. It exists now,
// while there's still almost no real data, so that a second brand or a
// Sport101 club's kit inventory can be added later as another organization
// row rather than a schema rewrite — and so the eventual Zoho Books
// integration has a natural key to decide which Zoho organization and
// invoice-number sequence a given sale's invoice belongs to.
db.exec(`
CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  image_url TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (organization_id, slug)
);

CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  -- Stock fallback for a variant with no shared pool (e.g. made-to-order
  -- items like the custom logo-print tape). Ignored for any variant that
  -- has a pool_id — see stock_pools below.
  stock INTEGER NOT NULL DEFAULT 0,
  pool_id INTEGER REFERENCES stock_pools(id),
  pack_size INTEGER NOT NULL DEFAULT 1
);

-- Real stock is held per physical base variant (e.g. "Black / 5cm x 4.5m"),
-- shared across every pack size it's sold as (single roll, box of 6, box of
-- 24, ...) -- selling any of them draws from the same on_hand rolls. A
-- variant with pool_id set has its available stock computed as
-- floor(on_hand / pack_size), not read from its own stock column; see
-- server.ts for exactly where that's computed and decremented.
CREATE TABLE IF NOT EXISTS stock_pools (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  label TEXT NOT NULL,
  on_hand INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'each',
  UNIQUE (product_id, label)
);

-- Phase A: enough order-level detail to reconstruct the Taurus monthly
-- commission reconciliation (list price, discount treatment, delivery
-- allocation, payment method, cash handling) from real data instead of
-- rebuilding it by hand every month. subtotal_cents is the list-price sum of
-- line items (what commission is based on); total_cents is what was actually
-- collected (subtotal - discount + delivery) -- same meaning total_cents
-- always had, just now reconciled against the pieces that make it up.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  stripe_session_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  email TEXT,
  -- 'card' (Stripe), 'bank_transfer', 'cash', or 'paypal'. Only 'card' goes
  -- through Stripe; the others are recorded directly (see POST
  -- /api/orders/manual) for the institutional/B2B sales that are mostly paid
  -- outside the cart checkout today.
  payment_method TEXT NOT NULL DEFAULT 'card',
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  discount_code TEXT,
  -- 'taurus_approved' (commission = 20% of the net amount collected) or
  -- 'polaris_discretionary' (commission = 20% of list, discount deducted
  -- from Polaris's own commission) -- see finance/taurus-monthly-reports.md
  -- 2.3. NULL when discount_cents is 0.
  discount_source TEXT,
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Discount codes, organization-scoped. 'percent' and 'fixed_cents' reduce
-- the goods subtotal; 'free_delivery' zeroes the delivery fee instead (e.g.
-- MEDICSDELIVERY) and ignores the value column. taurus_approved marks a discount as
-- one Taurus has agreed to bear (commission computed on the net amount)
-- rather than one Polaris is granting at its own discretion (commission
-- unaffected, borne entirely by Polaris) -- see discount_source above.
CREATE TABLE IF NOT EXISTS discount_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  kind TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  taurus_approved INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  quantity INTEGER NOT NULL,
  price_cents INTEGER NOT NULL
);

-- Phase B: quotes, numbered PA-Q-YYYY-NNNN per
-- finance/invoice-numbering-system.md rule 11. base_number is that string
-- without a revision suffix and is shared by every revision of the same
-- quote (revision 0 = the original, 1 = -R1, 2 = -R2, ...); quote_number is
-- the full display string (base_number, or base_number plus the -R suffix)
-- and is what every row is addressed by. sequence/year are the quote's own
-- sequence, separate from the invoice sequence, and reset each year.
--
-- Quotes are never deducted from stock (rule 11) and a quote's items can
-- name a real catalog variant or be entirely freeform -- real quotes
-- regularly include non-catalog lines (Arasca first-aid items repriced per
-- rule 13, made-to-order custom logo print) that do not fit order_items'
-- NOT NULL variant_id. Turning an accepted quote into an invoiced order
-- (assigning its PA-YYYY-NNNN number, deducting stock once goods actually
-- ship) is further work, not done by accepting a quote here -- see the
-- comments in server.ts for exactly where that plugs in.
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  base_number TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  quote_number TEXT NOT NULL,
  year INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  -- draft | sent | accepted | declined | expired | superseded
  status TEXT NOT NULL DEFAULT 'draft',
  customer_name TEXT,
  customer_email TEXT,
  customer_phone TEXT,
  customer_address TEXT,
  enquiry_ref TEXT,
  quote_date TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  -- Comma-separated quote_number(s) this one replaces -- either a plain
  -- revision's predecessor, or (rule 14) every part an enquiry was split
  -- into naming the original it was split from.
  supersedes TEXT,
  -- Set on the OLD row once something above replaces it; never touched on
  -- the replacing row itself.
  superseded_by TEXT,
  accepted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, quote_number)
);

CREATE TABLE IF NOT EXISTS quote_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER NOT NULL REFERENCES quotes(id),
  variant_id INTEGER REFERENCES variants(id),
  description TEXT NOT NULL,
  -- in_stock | on_order | subject_to_availability -- informational only,
  -- per rule 12 ("each line can show availability"); never enforced against
  -- real stock, since quotes don't reserve or deduct it.
  availability TEXT,
  quantity INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL
);
`);

export function getOrCreateOrganization(slug: string, name: string): number {
  db.prepare(`INSERT OR IGNORE INTO organizations (slug, name) VALUES (?, ?)`).run(slug, name);
  const row = db.prepare(`SELECT id FROM organizations WHERE slug = ?`).get(slug) as { id: number };
  return row.id;
}

export function getOrCreateStockPool(productId: number, label: string, unit: string): number {
  db.prepare(
    `INSERT INTO stock_pools (product_id, label, unit) VALUES (?, ?, ?)
     ON CONFLICT(product_id, label) DO UPDATE SET unit = excluded.unit`
  ).run(productId, label, unit);
  const row = db
    .prepare(`SELECT id FROM stock_pools WHERE product_id = ? AND label = ?`)
    .get(productId, label) as { id: number };
  return row.id;
}

// --- One-time migration for databases created before `organizations` existed ---
// `CREATE TABLE IF NOT EXISTS` above is a no-op on a database that already has
// `products`/`orders` from before this change, so those tables won't have
// `organization_id` yet. Back it onto them here, defaulting every existing row
// to the first organization (created by the getOrCreateOrganization call that
// runs at startup, before this), which on a pre-existing single-brand database
// is exactly this brand. Safe to run on every boot: it only acts if the column
// is actually missing.
//
// Note: the UNIQUE constraint on products.slug from the original schema is a
// column-level constraint already baked into any pre-existing table and SQLite
// can't alter that in place — so on a database migrated this way, slugs stay
// globally unique rather than per-organization until a fuller table rebuild is
// done. Not a problem while there's only one organization in practice.
function columnExists(table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

function migrateOrganizationColumn(table: string) {
  if (!columnExists(table, 'organization_id')) {
    // SQLite refuses to ADD COLUMN with both a non-null DEFAULT and a
    // REFERENCES clause in one step, so the migrated column skips the inline
    // REFERENCES (foreign keys aren't enforced at runtime here anyway unless
    // `PRAGMA foreign_keys = ON`, which this app doesn't set).
    db.exec(`ALTER TABLE ${table} ADD COLUMN organization_id INTEGER NOT NULL DEFAULT 1`);
  }
}

migrateOrganizationColumn('products');
migrateOrganizationColumn('orders');

// --- One-time migration for databases created before stock_pools existed ---
// Same idea as above: `variants` already exists on the live database without
// `pool_id`/`pack_size`, so back them on. Both are safe as plain ALTER TABLE
// ADD COLUMNs here (pool_id has no DEFAULT, so it's not subject to the
// REFERENCES + non-null DEFAULT restriction noted above).
if (!columnExists('variants', 'pool_id')) {
  db.exec(`ALTER TABLE variants ADD COLUMN pool_id INTEGER REFERENCES stock_pools(id)`);
}
if (!columnExists('variants', 'pack_size')) {
  db.exec(`ALTER TABLE variants ADD COLUMN pack_size INTEGER NOT NULL DEFAULT 1`);
}

// --- Phase D: tag-based, auto-updating product curation for the pitch-side
// and medics order-form pages (inventory/stock-system.md rule 10). A nullable,
// comma-separated list of channel tags (e.g. "pitch_side_in_stock",
// "medics_order_form") -- see src/channels.json and update-channels.ts, which
// is what actually sets this. A variant with no tag here is simply absent
// from every curated channel; "pitch_side_order_in" is computed from the
// absence of "pitch_side_in_stock" rather than its own tag -- see server.ts.
if (!columnExists('variants', 'channels')) {
  db.exec(`ALTER TABLE variants ADD COLUMN channels TEXT`);
}

// --- Storefront display grouping: a nullable category on the PRODUCT (not
// variant -- unlike `channels` above, this is about how the main store page
// lays itself out, not which curated form a variant appears on). One of
// "Taurus Tapes" / "Taping Accessories" / "Physio Accessories" / "First Aid"
// -- see src/categories.json and update-categories.ts, which is what
// actually sets this. A product with no category here still shows on the
// store (grouped under "Other", at the very end) rather than disappearing,
// since an uncategorized product is a thing to notice and fix, not hide.
if (!columnExists('products', 'category')) {
  db.exec(`ALTER TABLE products ADD COLUMN category TEXT`);
}

// --- One-time migration for databases created before Phase A's order detail ---
// Same idea again: `orders` already exists on the live database without these
// columns. Every pre-existing order predates discounts/delivery fees/payment
// methods entirely (the feature didn't exist yet), so subtotal_cents is
// backfilled from the existing total_cents -- a correct reconstruction, not
// an approximation, since there was nothing to discount or add delivery to.
if (!columnExists('orders', 'payment_method')) {
  db.exec(`ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'card'`);
}
if (!columnExists('orders', 'subtotal_cents')) {
  db.exec(`ALTER TABLE orders ADD COLUMN subtotal_cents INTEGER NOT NULL DEFAULT 0`);
  db.exec(`UPDATE orders SET subtotal_cents = total_cents WHERE subtotal_cents = 0`);
}
if (!columnExists('orders', 'discount_cents')) {
  db.exec(`ALTER TABLE orders ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0`);
}
if (!columnExists('orders', 'discount_code')) {
  db.exec(`ALTER TABLE orders ADD COLUMN discount_code TEXT`);
}
if (!columnExists('orders', 'discount_source')) {
  db.exec(`ALTER TABLE orders ADD COLUMN discount_source TEXT`);
}
if (!columnExists('orders', 'delivery_fee_cents')) {
  db.exec(`ALTER TABLE orders ADD COLUMN delivery_fee_cents INTEGER NOT NULL DEFAULT 0`);
}
if (!columnExists('orders', 'notes')) {
  db.exec(`ALTER TABLE orders ADD COLUMN notes TEXT`);
}

// --- Phase C columns on the pre-existing `orders` table ---
// All nullable, so a plain ALTER TABLE ADD COLUMN is safe with no backfill
// needed -- every pre-existing order simply has these unset.
if (!columnExists('orders', 'customer_name')) {
  db.exec(`ALTER TABLE orders ADD COLUMN customer_name TEXT`);
}
if (!columnExists('orders', 'customer_address')) {
  db.exec(`ALTER TABLE orders ADD COLUMN customer_address TEXT`);
}
if (!columnExists('orders', 'customer_phone')) {
  db.exec(`ALTER TABLE orders ADD COLUMN customer_phone TEXT`);
}
if (!columnExists('orders', 'quote_number')) {
  db.exec(`ALTER TABLE orders ADD COLUMN quote_number TEXT`);
}
if (!columnExists('orders', 'delivered_at')) {
  db.exec(`ALTER TABLE orders ADD COLUMN delivered_at TEXT`);
}
if (!columnExists('orders', 'paid_at')) {
  db.exec(`ALTER TABLE orders ADD COLUMN paid_at TEXT`);
}
if (!columnExists('orders', 'payment_reference')) {
  db.exec(`ALTER TABLE orders ADD COLUMN payment_reference TEXT`);
}
// Guards against decrementing stock twice for the same order: set the first
// (and only) time decrementStockForOrder actually runs for it, whether at
// Stripe-webhook payment, at manual-order creation, or at the delivered-at
// step for an order that came from a quote (where stock is deliberately
// NOT touched until goods actually ship -- see "Invoices and fulfilment
// (Phase C)" in server.ts).
if (!columnExists('orders', 'stock_decremented_at')) {
  db.exec(`ALTER TABLE orders ADD COLUMN stock_decremented_at TEXT`);
}

// --- Phase D columns: which curated order-form channel (if any) an order
// came through, and the 10% pitch-side service charge amount collected on
// it. Both nullable/zero-default, so existing orders are simply unaffected.
// service_charge_cents is deliberately its own column, never folded into
// subtotal_cents -- it belongs entirely to Polaris and must stay out of the
// Taurus commission base (finance/invoice-numbering-system.md rule 19 /
// finance/taurus-monthly-reports.md), exactly like delivery_fee_cents already
// is.
if (!columnExists('orders', 'channel')) {
  db.exec(`ALTER TABLE orders ADD COLUMN channel TEXT`);
}
if (!columnExists('orders', 'service_charge_cents')) {
  db.exec(`ALTER TABLE orders ADD COLUMN service_charge_cents INTEGER NOT NULL DEFAULT 0`);
}

// --- Phase H: guards against sending the order-confirmation email twice for
// the same order (Stripe webhook, manual-order creation, and mark-paid can
// all be the moment an order first becomes "paid" -- see sendOrderConfirmationEmail
// in server.ts). Null means "not sent yet", same convention as paid_at/
// delivered_at/stock_decremented_at above.
if (!columnExists('orders', 'confirmation_email_sent_at')) {
  db.exec(`ALTER TABLE orders ADD COLUMN confirmation_email_sent_at TEXT`);
}

// --- Seller/admin copy of the order notification, independent of the
// customer-facing one above: gated on its own column rather than reusing
// confirmation_email_sent_at, because an order can have no customer email
// on file (so the customer copy never sends) while the admin still needs
// to be notified, and because a resend of one shouldn't imply the other
// already went out.
if (!columnExists('orders', 'admin_notification_sent_at')) {
  db.exec(`ALTER TABLE orders ADD COLUMN admin_notification_sent_at TEXT`);
}

// --- Phase H: PayPal as a real payment rail alongside Stripe.
// paypal_order_id plays the same role stripe_session_id already does --
// set when a PayPal order is created (POST /api/checkout/paypal/create-order),
// looked up again at capture time to find the matching `orders` row. Not
// declared UNIQUE here: SQLite's ALTER TABLE ADD COLUMN can't add a UNIQUE
// constraint to an existing table outside a full rebuild, and nothing in
// this app ever inserts more than one order per PayPal order id anyway, so
// a plain nullable TEXT column is enough in practice.
if (!columnExists('orders', 'paypal_order_id')) {
  db.exec(`ALTER TABLE orders ADD COLUMN paypal_order_id TEXT`);
}

// --- One-time rebuild for order_items: variant_id was NOT NULL (every item
// had to be a real catalog variant). Phase C's quote-to-order conversion
// needs to carry over a quote's freeform (non-catalog) lines too, so
// variant_id must become nullable, and a `description` column is added so
// every line (catalog or freeform) has a human-readable label frozen at
// order time rather than depending on a join that could change later.
// SQLite can't relax a NOT NULL constraint with ALTER TABLE, so this does
// the standard rebuild: new table under a temp name, copy existing rows
// across (synthesizing description from today's variant+product name),
// drop the old table, rename. Only runs once, guarded by the presence of
// the `description` column.
if (!columnExists('order_items', 'description')) {
  db.exec(`
    CREATE TABLE order_items_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      variant_id INTEGER REFERENCES variants(id),
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      price_cents INTEGER NOT NULL
    );

    INSERT INTO order_items_new (id, order_id, variant_id, description, quantity, price_cents)
    SELECT oi.id, oi.order_id, oi.variant_id,
           COALESCE(p.name || ' — ' || v.name, 'Item ' || oi.variant_id),
           oi.quantity, oi.price_cents
    FROM order_items oi
    LEFT JOIN variants v ON v.id = oi.variant_id
    LEFT JOIN products p ON p.id = v.product_id;

    DROP TABLE order_items;
    ALTER TABLE order_items_new RENAME TO order_items;
  `);
}

// Invoices, numbered PA-YYYY-NNNN per finance/invoice-numbering-system.md
// rule 1 ("one master invoice sequence for the entity, regardless of
// platform... every invoice from any platform takes the next number").
// One invoice per order (UNIQUE(order_id)) -- an order is only ever
// invoiced once; a correction is a void (rule 3: voided invoices keep
// their number, never reissued), not a second invoice row.
db.exec(`
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    invoice_number TEXT NOT NULL,
    year INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
    void INTEGER NOT NULL DEFAULT 0,
    void_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (organization_id, invoice_number)
  );

  -- Tracks the last PA-YYYY-NNNN sequence number actually used, per
  -- organization and year. MUST be seeded (see seedInvoiceSequence below)
  -- with whatever real invoice number is already in use in
  -- finance/invoice-numbering-system.md's register before this app issues
  -- its first invoice -- otherwise it would start again from 0001 and
  -- collide with a number already issued by hand. getNextInvoiceSequence
  -- deliberately refuses to allocate a number for a year that has no row
  -- here yet, rather than defaulting to 0, so this can't be forgotten
  -- silently.
  CREATE TABLE IF NOT EXISTS invoice_sequence_state (
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    year INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0,
    UNIQUE (organization_id, year)
  );
`);

// Credit notes, numbered PA-CN-YYYY-NNNN per
// finance/invoice-numbering-system.md rule 2 ("Credit notes use
// PA-CN-YYYY-NNNN with their own sequence, and reference the original
// invoice number"). Unlike invoices/delivery notes, the real register in
// that doc has no credit notes issued yet at all -- there's nothing to
// collide with -- so credit_note_sequence_state is allowed to start from 0
// unseeded (getNextCreditNoteSequence below does NOT throw the way
// getNextInvoiceSequence does); seedCreditNoteSequence still exists for
// parity/safety if Emil issues one by hand before using this.
// A credit note can be partial (e.g. the AED 25 duplicate-delivery refund
// noted against PA-2026-0010) or for the full invoice amount -- amount_cents
// is whatever was actually agreed, not derived from the invoice.
db.exec(`
  CREATE TABLE IF NOT EXISTS credit_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    credit_note_number TEXT NOT NULL,
    year INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id),
    reason TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (organization_id, credit_note_number)
  );

  CREATE TABLE IF NOT EXISTS credit_note_sequence_state (
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    year INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0,
    UNIQUE (organization_id, year)
  );
`);

// Delivery notes, numbered DN-YYYY-NNNN per rule 7 ("tick box + item + qty
// due + blank qty delivered + notes, spare blank rows, and signature
// blocks... No prices"). Unlike credit notes, the real register already has
// DN-2026-0001 through DN-2026-0014 issued by hand, so this sequence MUST be
// seeded (same reasoning, and same refuse-if-unseeded behaviour, as
// invoice_sequence_state) before this app issues its first one.
//
// One order can get more than one delivery note (PA-2026-0001/Mediclinic
// had three, for three partial deliveries), so there's deliberately no
// UNIQUE(order_id) here, and each note snapshots its own item list/quantities
// at creation time (delivery_note_items) rather than always mirroring the
// full order -- a partial delivery covers only some items or quantities.
db.exec(`
  CREATE TABLE IF NOT EXISTS delivery_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    dn_number TEXT NOT NULL,
    year INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (organization_id, dn_number)
  );

  CREATE TABLE IF NOT EXISTS delivery_note_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_note_id INTEGER NOT NULL REFERENCES delivery_notes(id),
    description TEXT NOT NULL,
    quantity_due INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS delivery_note_sequence_state (
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    year INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0,
    UNIQUE (organization_id, year)
  );
`);

export type DiscountCode = {
  id: number;
  code: string;
  kind: 'percent' | 'fixed_cents' | 'free_delivery';
  value: number;
  taurus_approved: number;
  max_uses: number | null;
  used_count: number;
  expires_at: string | null;
};

// Looks up an active, not-expired, not-exhausted discount code, case-
// insensitive (codes are conventionally shouted, but typing shouldn't matter).
export function findActiveDiscountCode(organizationId: number, code: string): DiscountCode | undefined {
  return db
    .prepare(
      `SELECT id, code, kind, value, taurus_approved, max_uses, used_count, expires_at
       FROM discount_codes
       WHERE organization_id = ? AND UPPER(code) = UPPER(?) AND active = 1
         AND (expires_at IS NULL OR expires_at > datetime('now'))
         AND (max_uses IS NULL OR used_count < max_uses)`
    )
    .get(organizationId, code) as DiscountCode | undefined;
}

export function recordDiscountCodeUse(id: number): void {
  db.prepare(`UPDATE discount_codes SET used_count = used_count + 1 WHERE id = ?`).run(id);
}

// Quote numbers reset each year, counted separately from the invoice
// sequence. Single Node process + synchronous better-sqlite3, so no extra
// locking needed to avoid a race on the next number.
export function getNextQuoteSequence(organizationId: number, year: number): number {
  const row = db
    .prepare(`SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM quotes WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { maxSeq: number };
  return row.maxSeq + 1;
}

export function formatBaseQuoteNumber(year: number, sequence: number): string {
  return `PA-Q-${year}-${String(sequence).padStart(4, '0')}`;
}

export function formatQuoteNumber(baseNumber: string, revision: number): string {
  return revision > 0 ? `${baseNumber}-R${revision}` : baseNumber;
}

// Accepts either a base number ("PA-Q-2026-0001") or a specific revision's
// display number ("PA-Q-2026-0001-R2") and returns the base plus the
// revision it named (0 if none).
export function splitQuoteNumber(input: string): { base: string; revision: number } {
  const match = input.match(/^(.*)-R(\d+)$/);
  if (match) return { base: match[1], revision: Number(match[2]) };
  return { base: input, revision: 0 };
}

export function formatInvoiceNumber(year: number, sequence: number): string {
  return `PA-${year}-${String(sequence).padStart(4, '0')}`;
}

// Allocates the next PA invoice sequence number for a year. Deliberately
// throws rather than defaulting to 0+1 for a year that hasn't been seeded
// yet (see invoice_sequence_state's comment in the schema above) -- this
// app's own numbers must continue on from whatever's already in
// finance/invoice-numbering-system.md's register, never restart from 0001
// underneath it.
export function getNextInvoiceSequence(organizationId: number, year: number): number {
  const row = db
    .prepare(`SELECT last_sequence FROM invoice_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  if (!row) {
    throw new Error(
      `Invoice sequence for ${year} has not been seeded yet. Call POST /api/invoices/seed-sequence first ` +
        `with the last PA invoice number already issued for ${year} (see finance/invoice-numbering-system.md).`
    );
  }
  db.prepare(`UPDATE invoice_sequence_state SET last_sequence = last_sequence + 1 WHERE organization_id = ? AND year = ?`)
    .run(organizationId, year);
  return row.last_sequence + 1;
}

// Sets (or raises) the last-used sequence for a year. Refuses to move it
// backward -- once this app has issued PA-YYYY-0012, seeding a lower number
// would make its next allocation collide with one already given out.
export function seedInvoiceSequence(
  organizationId: number,
  year: number,
  lastIssuedSequence: number
): { ok: true; lastSequence: number } | { error: string } {
  const row = db
    .prepare(`SELECT last_sequence FROM invoice_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  if (row && lastIssuedSequence < row.last_sequence) {
    return {
      error: `Refusing to lower the ${year} sequence from ${row.last_sequence} to ${lastIssuedSequence} -- ` +
        `this app may already have issued a number past that point.`,
    };
  }
  db.prepare(
    `INSERT INTO invoice_sequence_state (organization_id, year, last_sequence) VALUES (?, ?, ?)
     ON CONFLICT(organization_id, year) DO UPDATE SET last_sequence = excluded.last_sequence`
  ).run(organizationId, year, lastIssuedSequence);
  return { ok: true, lastSequence: lastIssuedSequence };
}

// --- Credit notes (PA-CN-YYYY-NNNN) -----------------------------------------

export function formatCreditNoteNumber(year: number, sequence: number): string {
  return `PA-CN-${year}-${String(sequence).padStart(4, '0')}`;
}

// Unlike getNextInvoiceSequence, this does NOT throw for an unseeded year --
// see credit_notes' schema comment above: there are no real historical
// credit note numbers to collide with, so starting a fresh year at 0+1 is
// safe by default. seedCreditNoteSequence (below) still lets Emil raise the
// floor if one is ever issued by hand before using this.
export function getNextCreditNoteSequence(organizationId: number, year: number): number {
  const row = db
    .prepare(`SELECT last_sequence FROM credit_note_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  const next = (row?.last_sequence ?? 0) + 1;
  db.prepare(
    `INSERT INTO credit_note_sequence_state (organization_id, year, last_sequence) VALUES (?, ?, ?)
     ON CONFLICT(organization_id, year) DO UPDATE SET last_sequence = excluded.last_sequence`
  ).run(organizationId, year, next);
  return next;
}

export function seedCreditNoteSequence(
  organizationId: number,
  year: number,
  lastIssuedSequence: number
): { ok: true; lastSequence: number } | { error: string } {
  const row = db
    .prepare(`SELECT last_sequence FROM credit_note_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  if (row && lastIssuedSequence < row.last_sequence) {
    return {
      error: `Refusing to lower the ${year} credit note sequence from ${row.last_sequence} to ${lastIssuedSequence}.`,
    };
  }
  db.prepare(
    `INSERT INTO credit_note_sequence_state (organization_id, year, last_sequence) VALUES (?, ?, ?)
     ON CONFLICT(organization_id, year) DO UPDATE SET last_sequence = excluded.last_sequence`
  ).run(organizationId, year, lastIssuedSequence);
  return { ok: true, lastSequence: lastIssuedSequence };
}

// --- Delivery notes (DN-YYYY-NNNN) ------------------------------------------

export function formatDeliveryNoteNumber(year: number, sequence: number): string {
  return `DN-${year}-${String(sequence).padStart(4, '0')}`;
}

// Mirrors getNextInvoiceSequence exactly (throws if unseeded): the real
// register already has DN-2026-0001 through DN-2026-0014 issued by hand, so
// this MUST be seeded via POST /api/delivery-notes/seed-sequence before this
// app issues its first delivery note, same reasoning as invoices.
export function getNextDeliveryNoteSequence(organizationId: number, year: number): number {
  const row = db
    .prepare(`SELECT last_sequence FROM delivery_note_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  if (!row) {
    throw new Error(
      `Delivery note sequence for ${year} has not been seeded yet. Call POST /api/delivery-notes/seed-sequence first ` +
        `with the last DN number already issued for ${year} (see finance/invoice-numbering-system.md).`
    );
  }
  db.prepare(`UPDATE delivery_note_sequence_state SET last_sequence = last_sequence + 1 WHERE organization_id = ? AND year = ?`)
    .run(organizationId, year);
  return row.last_sequence + 1;
}

export function seedDeliveryNoteSequence(
  organizationId: number,
  year: number,
  lastIssuedSequence: number
): { ok: true; lastSequence: number } | { error: string } {
  const row = db
    .prepare(`SELECT last_sequence FROM delivery_note_sequence_state WHERE organization_id = ? AND year = ?`)
    .get(organizationId, year) as { last_sequence: number } | undefined;
  if (row && lastIssuedSequence < row.last_sequence) {
    return {
      error: `Refusing to lower the ${year} delivery note sequence from ${row.last_sequence} to ${lastIssuedSequence} -- ` +
        `this app may already have issued a number past that point.`,
    };
  }
  db.prepare(
    `INSERT INTO delivery_note_sequence_state (organization_id, year, last_sequence) VALUES (?, ?, ?)
     ON CONFLICT(organization_id, year) DO UPDATE SET last_sequence = excluded.last_sequence`
  ).run(organizationId, year, lastIssuedSequence);
  return { ok: true, lastSequence: lastIssuedSequence };
}
