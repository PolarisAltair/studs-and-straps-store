import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  db,
  getOrCreateOrganization,
  findActiveDiscountCode,
  recordDiscountCodeUse,
  getNextQuoteSequence,
  formatBaseQuoteNumber,
  formatQuoteNumber,
  splitQuoteNumber,
  getNextInvoiceSequence,
  formatInvoiceNumber,
  seedInvoiceSequence,
  formatCreditNoteNumber,
  getNextCreditNoteSequence,
  seedCreditNoteSequence,
  formatDeliveryNoteNumber,
  getNextDeliveryNoteSequence,
  seedDeliveryNoteSequence,
} from './db.js';
import { stripe } from './stripe.js';
import { sendOrderConfirmationEmail, sendAdminOrderNotificationEmail } from './email.js';
import { paypalConfigured, paypalClientId, createPaypalOrder, capturePaypalOrder, AED_PER_USD_PEG } from './paypal.js';
import { renderInvoicePdf } from './invoice-pdf.js';
import { renderCreditNotePdf } from './credit-note-pdf.js';
import { renderDeliveryNotePdf } from './delivery-note-pdf.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DOMAIN = process.env.DOMAIN || `localhost:${PORT}`;
const PROTOCOL = process.env.NODE_ENV === 'production' ? 'https' : 'http';
const ADMIN_KEY = process.env.ADMIN_KEY;

// Which organization this running instance serves. One deployment = one
// organization for now (today: just this brand) — resolved from env rather
// than hardcoded so a future deployment (another brand, a Sport101 club) is
// a config change, not a code change. True multi-tenant-in-one-deployment
// (resolving the organization per request, e.g. by subdomain) can replace
// this single lookup later without touching the schema.
const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

const app = express();

// --- Shared helpers (used by both the Stripe cart checkout and the manual
// bank-transfer/cash/PayPal order endpoint below) -----------------------

// Same shared-pool availability computation everywhere stock is read: a
// pooled variant's real availability is floor(on_hand / pack_size), not its
// own `stock` column (see db.ts's stock_pools comment). A variant with no
// pool (made to order) falls back to that column as-is.
const variantStmt = db.prepare(
  `SELECT v.id, v.name, v.price_cents, p.name as product_name,
     CASE WHEN v.pool_id IS NOT NULL THEN sp.on_hand / v.pack_size ELSE v.stock END AS available
   FROM variants v
   JOIN products p ON p.id = v.product_id
   LEFT JOIN stock_pools sp ON sp.id = v.pool_id
   WHERE v.id = ? AND p.organization_id = ?`
);

type CartItem = { variantId: number; quantity: number };
type ValidatedLine = {
  variantId: number;
  name: string;
  productName: string;
  priceCents: number;
  quantity: number;
};

// Validates a cart's items against real stock and returns priced line
// details, or an { error } to send straight back to the client.
function loadAndValidateItems(
  items: CartItem[] | undefined
): { lines: ValidatedLine[]; subtotalCents: number } | { error: string } {
  if (!items || items.length === 0) {
    return { error: 'Cart is empty' };
  }
  const lines: ValidatedLine[] = [];
  let subtotalCents = 0;
  for (const item of items) {
    const variant = variantStmt.get(item.variantId, organizationId) as
      | { id: number; name: string; price_cents: number; product_name: string; available: number }
      | undefined;
    if (!variant) {
      return { error: `Unknown item ${item.variantId}` };
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      return { error: 'Quantity must be at least 1' };
    }
    if (item.quantity > variant.available) {
      return {
        error: `Only ${variant.available} of ${variant.product_name} — ${variant.name} left in stock`,
      };
    }
    subtotalCents += variant.price_cents * item.quantity;
    lines.push({
      variantId: variant.id,
      name: variant.name,
      productName: variant.product_name,
      priceCents: variant.price_cents,
      quantity: item.quantity,
    });
  }
  return { lines, subtotalCents };
}

type ResolvedDiscount = {
  discountCents: number;
  deliveryFeeCents: number;
  discountCode: string | null;
  discountSource: 'taurus_approved' | 'polaris_discretionary' | null;
  codeId: number | null;
};

// Applies a discount code (if given) against a subtotal and a requested
// delivery fee. 'percent'/'fixed_cents' reduce the goods subtotal;
// 'free_delivery' zeroes the delivery fee instead and ignores the code's
// `value`. Returns an { error } for an unknown/expired/exhausted code.
function resolveDiscount(
  subtotalCents: number,
  requestedDeliveryFeeCents: number,
  discountCodeInput: string | undefined
): ResolvedDiscount | { error: string } {
  let deliveryFeeCents = Math.max(0, Math.trunc(requestedDeliveryFeeCents) || 0);

  if (!discountCodeInput) {
    return { discountCents: 0, deliveryFeeCents, discountCode: null, discountSource: null, codeId: null };
  }

  const code = findActiveDiscountCode(organizationId, discountCodeInput);
  if (!code) {
    return { error: `Unknown or expired discount code "${discountCodeInput}"` };
  }

  let discountCents = 0;
  if (code.kind === 'percent') {
    discountCents = Math.round((subtotalCents * code.value) / 100);
  } else if (code.kind === 'fixed_cents') {
    discountCents = Math.min(code.value, subtotalCents);
  } else if (code.kind === 'free_delivery') {
    deliveryFeeCents = 0;
  }

  return {
    discountCents,
    deliveryFeeCents,
    discountCode: code.code,
    discountSource: code.taurus_approved ? 'taurus_approved' : 'polaris_discretionary',
    codeId: code.id,
  };
}

const decrementPoolStmt = db.prepare(`UPDATE stock_pools SET on_hand = MAX(0, on_hand - ?) WHERE id = ?`);
const decrementVariantStockStmt = db.prepare(`UPDATE variants SET stock = MAX(0, stock - ?) WHERE id = ?`);

// Decrements real stock for every item on a paid order. Most variants share
// a stock_pools row with every other pack size of the same physical base
// variant (a box of 6 and a single roll of the same colour/size draw from
// the same on_hand rolls) — for those, decrement the pool by quantity *
// pack_size, not the variant's own `stock` column. A variant with no pool
// (made-to-order items like the custom logo-print tape) falls back to its
// own `stock` column. A freeform line (no variant_id at all — a quote-
// derived item with nothing in the catalog) has no stock to touch and is
// skipped entirely.
function decrementStockForOrder(orderId: number): void {
  const items = db
    .prepare(
      `SELECT oi.variant_id, oi.quantity, v.pool_id, v.pack_size
       FROM order_items oi
       LEFT JOIN variants v ON v.id = oi.variant_id
       WHERE oi.order_id = ?`
    )
    .all(orderId) as {
    variant_id: number | null;
    quantity: number;
    pool_id: number | null;
    pack_size: number | null;
  }[];

  for (const item of items) {
    if (item.variant_id == null) continue;
    if (item.pool_id != null) {
      decrementPoolStmt.run(item.quantity * item.pack_size!, item.pool_id);
    } else {
      decrementVariantStockStmt.run(item.quantity, item.variant_id);
    }
  }
}

// Guards decrementStockForOrder so it only ever runs once per order, no
// matter which of several call sites reaches it (Stripe webhook, manual
// order creation, or the delivered-at step for a quote-derived order whose
// stock was deliberately left untouched until now) — see
// orders.stock_decremented_at's comment in db.ts.
function decrementStockForOrderOnce(orderId: number): void {
  const already = db.prepare(`SELECT stock_decremented_at FROM orders WHERE id = ?`).get(orderId) as
    | { stock_decremented_at: string | null }
    | undefined;
  if (already?.stock_decremented_at) return;
  decrementStockForOrder(orderId);
  db.prepare(`UPDATE orders SET stock_decremented_at = datetime('now') WHERE id = ?`).run(orderId);
}

// A known discount code's kind/value gives a precise label ("Discount
// (15%)"); an ad-hoc discount (no code) just gets a generic one, noting
// when it's Taurus-approved since that's the detail that matters for
// commission reconciliation. Shared by the invoice PDF and the order
// confirmation email so the two always describe a discount the same way.
function resolveDiscountLabel(order: { discount_cents: number; discount_code: string | null; discount_source: string | null }): string | null {
  if (order.discount_cents <= 0) return null;
  const code = order.discount_code
    ? (db
        .prepare(`SELECT kind, value FROM discount_codes WHERE organization_id = ? AND UPPER(code) = UPPER(?)`)
        .get(organizationId, order.discount_code) as { kind: string; value: number } | undefined)
    : undefined;
  if (code?.kind === 'percent') return `Discount (${code.value}%)`;
  if (order.discount_source === 'taurus_approved') return 'Discount (Taurus-approved)';
  return 'Discount';
}

// Fires the Phase H order-confirmation email the moment an order first
// becomes "paid" -- called from the three places that can be that moment:
// the Stripe webhook, POST /api/orders/manual (inserted already paid), and
// POST /api/orders/:orderId/mark-paid. orders.confirmation_email_sent_at
// guards against sending it twice for the same order (nothing stops two of
// those call sites from racing in principle, and mark-paid in particular
// could be called more than once if misused). Deliberately swallows every
// failure rather than throwing -- a broken or unconfigured mail server
// must never break checkout, a manual-order entry, or an admin click, so
// every call site here is fire-and-forget (not awaited).
async function maybeSendOrderConfirmation(orderId: number): Promise<void> {
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId) as
    | {
        id: number;
        email: string | null;
        customer_name: string | null;
        payment_method: string;
        subtotal_cents: number;
        discount_cents: number;
        discount_code: string | null;
        discount_source: string | null;
        delivery_fee_cents: number;
        service_charge_cents: number;
        total_cents: number;
        notes: string | null;
        quote_number: string | null;
        confirmation_email_sent_at: string | null;
        admin_notification_sent_at: string | null;
      }
    | undefined;
  if (!order) return;

  const items = db
    .prepare(`SELECT description, quantity, price_cents FROM order_items WHERE order_id = ?`)
    .all(orderId) as { description: string; quantity: number; price_cents: number }[];
  const invoice = db.prepare(`SELECT invoice_number FROM invoices WHERE order_id = ?`).get(orderId) as
    | { invoice_number: string }
    | undefined;

  const emailData = {
    orderId: order.id,
    customerName: order.customer_name,
    email: order.email ?? '',
    items: items.map((i) => ({ description: i.description, quantity: i.quantity, priceCents: i.price_cents })),
    subtotalCents: order.subtotal_cents,
    discountCents: order.discount_cents,
    discountLabel: resolveDiscountLabel(order),
    deliveryFeeCents: order.delivery_fee_cents,
    serviceChargeCents: order.service_charge_cents,
    totalCents: order.total_cents,
    paymentMethod: order.payment_method,
    invoiceNumber: invoice?.invoice_number ?? null,
    quoteNumber: order.quote_number,
    notes: order.notes,
  };

  // Customer-facing confirmation -- unchanged behaviour, just gated on its
  // own column rather than bailing the whole function out early, since the
  // admin copy below has no need of order.email at all.
  if (order.email && !order.confirmation_email_sent_at) {
    const result = await sendOrderConfirmationEmail(emailData).catch((err) => ({ sent: false, error: (err as Error).message }));
    if (result.sent) {
      db.prepare(`UPDATE orders SET confirmation_email_sent_at = datetime('now') WHERE id = ?`).run(orderId);
    } else if (result.error && result.error !== 'SMTP not configured') {
      // Only a genuinely unset mail server stays silent -- anything else
      // (bad credentials, the SMTP host rejecting the message) is worth a
      // line in the server log, since there's no admin-UI inbox to surface
      // it otherwise.
      console.error(`Order confirmation email for order ${orderId} failed: ${result.error}`);
    }
  }

  // Seller/admin copy (Phase H follow-up) -- independent of whether the
  // customer has an email on file at all, so a manual/walk-in order still
  // gets noticed by whoever reads info@.
  if (!order.admin_notification_sent_at) {
    const adminResult = await sendAdminOrderNotificationEmail(emailData).catch((err) => ({ sent: false, error: (err as Error).message }));
    if (adminResult.sent) {
      db.prepare(`UPDATE orders SET admin_notification_sent_at = datetime('now') WHERE id = ?`).run(orderId);
    } else if (
      adminResult.error &&
      adminResult.error !== 'SMTP not configured' &&
      adminResult.error !== 'Admin notification email not configured'
    ) {
      console.error(`Admin order notification for order ${orderId} failed: ${adminResult.error}`);
    }
  }
}

function requireAdminKey(req: express.Request, res: express.Response): boolean {
  if (!ADMIN_KEY) {
    res.status(500).json({ error: 'ADMIN_KEY is not configured on this server' });
    return false;
  }
  if (req.get('x-admin-key') !== ADMIN_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

// --- Pitch-side / medics order-form channels (Phase D) ---------------------
//
// Tag-based, auto-updating product curation -- see src/channels.json and
// update-channels.ts, which set variants.channels. "pitch_side_order_in" is
// deliberately not a stored tag: sales/order-forms.md describes it as
// "every other active Taurus product" (minus Custom Logo Print, which is
// made to order), so it's computed here as the complement of
// pitch_side_in_stock rather than hand-maintained -- a line newly dropped
// from the in-stock tag falls straight into "order in" with nothing to edit.
const CHANNELS = ['pitch_side_in_stock', 'pitch_side_order_in', 'medics_order_form'] as const;
type Channel = (typeof CHANNELS)[number];
function isChannel(value: unknown): value is Channel {
  return typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
}

// finance/invoice-numbering-system.md: "Store shipping: UAE only; 'Standard'
// AED 25 on every order and 'Pitch-side collection (at events)' AED 0."
// Used both as the main store's always-on delivery fee and as the fixed
// "delivered to you" fee on the two forced channels below.
const STANDARD_DELIVERY_FEE_CENTS = 2500;

const CUSTOM_LOGO_PRINT_SLUG = 'taurus-tear-eab-custom-logo-print';

function hasTag(channels: string | null, tag: string): boolean {
  return (channels || '').split(',').includes(tag);
}

// Re-checked server-side at checkout time, not just when the page first
// listed products -- the same integrity rule already applied to stock (a
// client can't buy more than loadAndValidateItems says is available), now
// extended to "is this item even meant to be sold through this form".
const variantChannelStmt = db.prepare(
  `SELECT v.channels, p.slug FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ? AND p.organization_id = ?`
);
function variantAllowedForChannel(variantId: number, channel: Channel): boolean {
  const row = variantChannelStmt.get(variantId, organizationId) as { channels: string | null; slug: string } | undefined;
  if (!row) return false;
  if (channel === 'pitch_side_order_in') {
    return row.slug !== CUSTOM_LOGO_PRINT_SLUG && !hasTag(row.channels, 'pitch_side_in_stock');
  }
  return hasTag(row.channels, channel);
}

// 10% of the goods subtotal, rounded to the nearest AED -- finance/invoice-
// numbering-system.md rule 19. Computed here from the already-validated
// subtotal, never trusted from the client, same reasoning as every other
// money figure in loadAndValidateItems/resolveDiscount.
function computeServiceChargeCents(subtotalCents: number): number {
  return Math.round(subtotalCents * 0.1 / 100) * 100;
}

// Matches the real order-note conventions in sales/order-forms.md exactly.
// "fee paid" is literally true for medics_order_form (charged, not waived --
// Emil, 11 Dec 2026); it's kept as the historical phrasing on
// pitch_side_order_in too, where MEDICSDELIVERY still nets the customer to
// AED 0 -- that one is a deliberate match to the old Shopify page, not a bug.
function buildChannelNotes(channel: Channel | undefined, customerName: string | null, email: string | null): string | null {
  const who = customerName || email || 'walk-up customer';
  if (channel === 'pitch_side_in_stock') return `Pitch-side sale · ${who}`;
  if (channel === 'pitch_side_order_in') return `Pitch-side order · ITEMS TO ORDER · ${who} · DELIVERY (AED 25 fee paid)`;
  if (channel === 'medics_order_form') return `Medics order · ${who} · DELIVERY (AED 25 fee paid)`;
  return null;
}

// --- Quotes (Phase B) ------------------------------------------------------
//
// A quote's items can name a real catalog variant (its current price/name
// are looked up as a default, both overridable -- a quote is a point-in-time
// price, not a live link) or be entirely freeform: description + unitPriceCents
// with no variantId, for the non-catalog lines real quotes regularly carry
// (Arasca first-aid items, made-to-order custom logo print at a quoted rate).
// Unlike loadAndValidateItems for the cart, this never rejects on stock --
// quotes are never deducted from stock (rule 11) -- availability is only
// ever an informational tag.
const variantForQuoteStmt = db.prepare(
  `SELECT v.id, v.name, v.price_cents, p.name as product_name,
     CASE WHEN v.pool_id IS NOT NULL THEN sp.on_hand / v.pack_size ELSE v.stock END AS available
   FROM variants v
   JOIN products p ON p.id = v.product_id
   LEFT JOIN stock_pools sp ON sp.id = v.pool_id
   WHERE v.id = ? AND p.organization_id = ?`
);

type QuoteItemInput = {
  variantId?: number;
  description?: string;
  availability?: string;
  quantity: number;
  unitPriceCents?: number;
};
type ResolvedQuoteLine = {
  variantId: number | null;
  description: string;
  availability: string | null;
  quantity: number;
  unitPriceCents: number;
};

const VALID_AVAILABILITY = ['in_stock', 'on_order', 'subject_to_availability'];

function resolveQuoteItems(
  items: QuoteItemInput[] | undefined
): { lines: ResolvedQuoteLine[]; subtotalCents: number } | { error: string } {
  if (!items || items.length === 0) {
    return { error: 'A quote needs at least one item' };
  }
  const lines: ResolvedQuoteLine[] = [];
  let subtotalCents = 0;
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      return { error: 'Quantity must be at least 1' };
    }
    if (item.availability && !VALID_AVAILABILITY.includes(item.availability)) {
      return { error: `availability must be one of: ${VALID_AVAILABILITY.join(', ')}` };
    }

    let description: string;
    let unitPriceCents: number;
    let variantId: number | null = null;
    let availability = item.availability ?? null;

    if (item.variantId != null) {
      const variant = variantForQuoteStmt.get(item.variantId, organizationId) as
        | { id: number; name: string; price_cents: number; product_name: string; available: number }
        | undefined;
      if (!variant) {
        return { error: `Unknown item ${item.variantId}` };
      }
      variantId = variant.id;
      description = item.description || `${variant.product_name} — ${variant.name}`;
      unitPriceCents = item.unitPriceCents != null ? Math.round(item.unitPriceCents) : variant.price_cents;
      if (!availability) {
        availability = variant.available >= item.quantity ? 'in_stock' : 'subject_to_availability';
      }
    } else {
      if (!item.description || item.unitPriceCents == null) {
        return { error: 'An item with no variantId needs both description and unitPriceCents' };
      }
      description = item.description;
      unitPriceCents = Math.round(item.unitPriceCents);
    }

    subtotalCents += unitPriceCents * item.quantity;
    lines.push({ variantId, description, availability, quantity: item.quantity, unitPriceCents });
  }
  return { lines, subtotalCents };
}

function parseSupersedes(input: unknown): string[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.filter((x): x is string => typeof x === 'string');
  if (typeof input === 'string') return [input];
  return [];
}

const markSupersededStmt = db.prepare(
  `UPDATE quotes
   SET status = 'superseded',
       superseded_by = CASE WHEN superseded_by IS NULL THEN ? ELSE superseded_by || ', ' || ? END
   WHERE organization_id = ? AND quote_number = ?`
);

// Marks every quote_number in `supersedes` as superseded by `newQuoteNumber`.
// Silently ignores a name that doesn't match an existing quote, rather than
// failing the whole create -- a typo in an old quote number shouldn't block
// recording the new one.
function applySupersedes(supersedes: string[], newQuoteNumber: string): void {
  for (const old of supersedes) {
    markSupersededStmt.run(newQuoteNumber, newQuoteNumber, organizationId, old);
  }
}

type QuoteRow = {
  id: number;
  base_number: string;
  revision: number;
  quote_number: string;
  year: number;
  sequence: number;
  status: string;
  customer_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  customer_address: string | null;
  enquiry_ref: string | null;
  quote_date: string;
  valid_until: string;
  delivery_fee_cents: number;
  subtotal_cents: number;
  total_cents: number;
  notes: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  accepted_at: string | null;
  created_at: string;
};

function insertQuoteItems(quoteId: number, lines: ResolvedQuoteLine[]): void {
  const insert = db.prepare(
    `INSERT INTO quote_items (quote_id, variant_id, description, availability, quantity, unit_price_cents)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const line of lines) {
    insert.run(quoteId, line.variantId, line.description, line.availability, line.quantity, line.unitPriceCents);
  }
}

function getQuoteItems(quoteId: number) {
  return db
    .prepare(
      `SELECT id, variant_id, description, availability, quantity, unit_price_cents
       FROM quote_items WHERE quote_id = ?`
    )
    .all(quoteId);
}

// Shared by POST /api/quotes and the revise endpoint: validates items,
// computes totals, and inserts the quotes + quote_items rows for a brand
// new base_number/sequence/revision-0 row, or for a specific revision row
// the caller has already allocated the number for.
function createQuoteRow(params: {
  baseNumber: string;
  revision: number;
  quoteNumber: string;
  year: number;
  sequence: number;
  body: Record<string, unknown>;
}): { quoteNumber: string; id: number } | { error: string } {
  const { baseNumber, revision, quoteNumber, year, sequence, body } = params;

  const resolved = resolveQuoteItems(body.items as QuoteItemInput[] | undefined);
  if ('error' in resolved) return { error: resolved.error };
  const { lines, subtotalCents } = resolved;

  const deliveryFeeCents = Math.max(0, Math.trunc(Number(body.deliveryFeeCents)) || 0);
  const totalCents = subtotalCents + deliveryFeeCents;

  const quoteDate = typeof body.quoteDate === 'string' ? body.quoteDate : new Date().toISOString().slice(0, 10);
  const validDays = Number.isInteger(body.validDays) ? (body.validDays as number) : 30;
  const validUntil = new Date(new Date(`${quoteDate}T00:00:00Z`).getTime() + validDays * 86400000)
    .toISOString()
    .slice(0, 10);

  const { lastInsertRowid: id } = db
    .prepare(
      `INSERT INTO quotes
         (organization_id, base_number, revision, quote_number, year, sequence,
          customer_name, customer_email, customer_phone, customer_address,
          enquiry_ref, quote_date, valid_until, delivery_fee_cents,
          subtotal_cents, total_cents, notes, supersedes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      organizationId,
      baseNumber,
      revision,
      quoteNumber,
      year,
      sequence,
      typeof body.customerName === 'string' ? body.customerName : null,
      typeof body.customerEmail === 'string' ? body.customerEmail : null,
      typeof body.customerPhone === 'string' ? body.customerPhone : null,
      typeof body.customerAddress === 'string' ? body.customerAddress : null,
      typeof body.enquiryRef === 'string' ? body.enquiryRef : null,
      quoteDate,
      validUntil,
      deliveryFeeCents,
      subtotalCents,
      totalCents,
      typeof body.notes === 'string' ? body.notes : null,
      parseSupersedes(body.supersedes).join(', ') || null
    );

  insertQuoteItems(Number(id), lines);
  return { quoteNumber, id: Number(id) };
}

// --- Routes --------------------------------------------------------------

// Stripe needs the raw request body to verify webhook signatures, so this
// route is registered BEFORE the express.json() parser below.
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) => {
  const signature = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signature || !webhookSecret) {
    return res.status(400).send('Missing signature or webhook secret');
  }

  let event: ReturnType<typeof stripe.webhooks.constructEvent>;
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed', err);
    return res.status(400).send('Invalid signature');
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as {
      id: string;
      customer_details?: { email?: string | null } | null;
    };

    db.prepare(
      `UPDATE orders SET status = 'paid', paid_at = datetime('now'), email = COALESCE(?, email) WHERE stripe_session_id = ?`
    ).run(session.customer_details?.email ?? null, session.id);

    const order = db
      .prepare(`SELECT id, discount_code FROM orders WHERE stripe_session_id = ?`)
      .get(session.id) as { id: number; discount_code: string | null } | undefined;

    if (order) {
      decrementStockForOrderOnce(order.id);
      if (order.discount_code) {
        const code = findActiveDiscountCode(organizationId, order.discount_code);
        // findActiveDiscountCode also checks max_uses/expiry — a code used
        // right at its limit might no longer come back "active" here, but
        // the use already happened, so look it up loosely for counting.
        if (code) recordDiscountCodeUse(code.id);
      }
      // Fire-and-forget (Phase H) -- never let a slow/broken mail server
      // delay Stripe's webhook ack, which Stripe expects quickly and will
      // otherwise retry.
      maybeSendOrderConfirmation(order.id).catch((err) => console.error('Order confirmation email error:', err));
    }
  }

  res.json({ received: true });
});

app.use(express.json());

// Health check for external uptime monitoring (Phase I). Deliberately public
// (no x-admin-key) -- an uptime monitor can't send custom headers on most
// free plans -- and deliberately cheap: one trivial SELECT, not a real query
// against orders/products, so it can be polled every minute or two without
// adding load. Checks that the DB connection itself is alive (the thing most
// likely to actually fail under this app, e.g. a corrupt/locked SQLite file)
// rather than just "the Express process is running", which a dead container
// wouldn't even be able to answer anyway.
app.get('/health', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ status: 'ok', time: new Date().toISOString() });
  } catch (err) {
    console.error('[health] DB check failed:', err);
    res.status(503).json({ status: 'error', time: new Date().toISOString() });
  }
});

// Legacy Shopify order-form URLs (sales/order-forms.md), kept alive across
// the DNS cutover (Phase I/Phase 2 of the migration) so things already
// printed/shared against the old studsandstraps.com -- most notably the
// pitch-side QR code banner, which encodes studsandstraps.com/pages/pitch-side
// -- don't 404 once this server starts answering for the real domain. 301
// (permanent), not 302: this is a genuine one-time URL restructuring, not a
// temporary redirect, and it lets a QR scanner/browser cache the mapping.
// Only the two order-form pages are covered here -- redirecting Shopify's
// old /products/... URLs is separate, broader work (needs a slug mapping,
// not a fixed one-to-one route) and is still open on the migration roadmap.
app.get('/pages/pitch-side', (req, res) => res.redirect(301, '/pitch-side.html'));
app.get('/pages/medics-order', (req, res) => res.redirect(301, '/medics-order.html'));

app.use(express.static(path.join(__dirname, '..', 'public')));

// Optional ?channel= filters to one of the curated pitch-side/medics lists
// (see the "Pitch-side / medics order-form channels" comment above) instead
// of the full catalog -- what public/pitch-side.html and
// public/medics-order.html actually fetch. No channel (the main
// public/index.html cart) keeps today's full, unfiltered behaviour exactly.
// Storefront display grouping (src/categories.json / update-categories.ts).
// Always shown in this order -- Taurus products first, First Aid last, per
// inventory/stock-system.md's own category ordering on the stock sheet.
// "Other" catches any active product categories.json doesn't mention (never
// hidden, since an uncategorized product is worth noticing, not losing) and
// always sorts last, after First Aid.
const CATEGORY_ORDER = ['Taurus Tapes', 'Taping Accessories', 'Physio Accessories', 'First Aid', 'Other'];
function categoryRank(category: string | null): number {
  const idx = category ? CATEGORY_ORDER.indexOf(category) : -1;
  return idx === -1 ? CATEGORY_ORDER.length - 1 : idx; // unknown/null categories land on "Other"
}

app.get('/api/products', (req, res) => {
  const channelInput = req.query.channel;
  if (channelInput !== undefined && !isChannel(channelInput)) {
    return res.status(400).json({ error: `Unknown channel "${channelInput}"` });
  }
  const channel = channelInput as Channel | undefined;

  const products = db
    .prepare(
      `SELECT id, slug, name, description, image_url, category FROM products WHERE organization_id = ? AND active = 1`
    )
    .all(organizationId) as {
    id: number;
    slug: string;
    name: string;
    description: string | null;
    image_url: string | null;
    category: string | null;
  }[];

  const productVariantStmt = db.prepare(
    `SELECT v.id, v.name, v.price_cents, v.channels,
       CASE WHEN v.pool_id IS NOT NULL THEN sp.on_hand / v.pack_size ELSE v.stock END AS stock
     FROM variants v LEFT JOIN stock_pools sp ON sp.id = v.pool_id
     WHERE v.product_id = ?`
  );

  const withVariants = products
    .map((product) => {
      let variants = productVariantStmt.all(product.id) as {
        id: number;
        name: string;
        price_cents: number;
        channels: string | null;
        stock: number;
      }[];

      if (channel === 'pitch_side_order_in') {
        if (product.slug === CUSTOM_LOGO_PRINT_SLUG) return null;
        variants = variants.filter((v) => !hasTag(v.channels, 'pitch_side_in_stock'));
      } else if (channel) {
        variants = variants.filter((v) => hasTag(v.channels, channel));
      }

      return {
        ...product,
        category: product.category || 'Other',
        variants: variants.map(({ channels: _channels, ...v }) => v),
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null && (!channel || p.variants.length > 0));

  withVariants.sort((a, b) => categoryRank(a.category) - categoryRank(b.category) || a.name.localeCompare(b.name));

  res.json(withVariants);
});

// Everything a checkout request needs resolved and validated before either
// payment rail is touched: the cart itself, which channel (if any) it's on,
// the server-forced delivery fee and any discount, the pitch-side service
// charge, and the customer fields -- identical rules regardless of whether
// the customer ends up paying by card (Stripe, below) or PayPal (Phase H).
// Shared so the two rails can never quietly drift apart on what an order
// actually costs.
type ResolvedCheckout = {
  lines: ValidatedLine[];
  subtotalCents: number;
  channel: Channel | undefined;
  discount: ResolvedDiscount;
  serviceChargeCents: number;
  totalCents: number;
  email: string | null;
  customerName: string | null;
  customerAddress: string | null;
  customerPhone: string | null;
  notes: string | null;
};

function resolveCheckoutRequest(body: Record<string, unknown> | undefined): ResolvedCheckout | { error: string } {
  const validated = loadAndValidateItems(body?.items as CartItem[] | undefined);
  if ('error' in validated) return { error: validated.error };
  const { lines, subtotalCents } = validated;

  const channelInput = body?.channel;
  if (channelInput !== undefined && channelInput !== null && !isChannel(channelInput)) {
    return { error: `Unknown channel "${channelInput}"` };
  }
  const channel = (channelInput as Channel | undefined) || undefined;

  if (channel) {
    for (const line of lines) {
      if (!variantAllowedForChannel(line.variantId, channel)) {
        return { error: `${line.productName} — ${line.name} is not available on this order form` };
      }
    }
  }

  // Delivery is forced server-side, never trusted from the client, same
  // reasoning as the service charge below:
  //  - The main store (no channel) always carries the fixed AED 25 Standard
  //    delivery fee -- there's no collection option here (that's only on
  //    the pitch-side page), so every order gets it.
  //  - pitch_side_order_in always carries it too, waived via MEDICSDELIVERY
  //    so the customer pays AED 0 -- matches the old Shopify page exactly
  //    (sales/order-forms.md).
  //  - medics_order_form always carries it and it is NOT waived -- the
  //    AED 25 is compulsory and actually charged (Emil, 11 Dec 2026).
  //  - pitch_side_in_stock is the one real customer choice (collect for
  //    free, or tick "needs delivery" for Standard) -- left as whatever the
  //    page sends.
  let requestedDeliveryFeeCents = Number(body?.deliveryFeeCents) || 0;
  let discountCodeInput = body?.discountCode as string | undefined;
  if (channel === 'pitch_side_order_in') {
    requestedDeliveryFeeCents = STANDARD_DELIVERY_FEE_CENTS;
    discountCodeInput = 'MEDICSDELIVERY';
  } else if (channel === 'medics_order_form') {
    requestedDeliveryFeeCents = STANDARD_DELIVERY_FEE_CENTS;
  } else if (!channel) {
    requestedDeliveryFeeCents = STANDARD_DELIVERY_FEE_CENTS;
  }

  const discount = resolveDiscount(subtotalCents, requestedDeliveryFeeCents, discountCodeInput);
  if ('error' in discount) return { error: discount.error };

  const serviceChargeCents = channel === 'pitch_side_in_stock' ? computeServiceChargeCents(subtotalCents) : 0;
  const totalCents = Math.max(0, subtotalCents - discount.discountCents + discount.deliveryFeeCents + serviceChargeCents);

  const email = typeof body?.email === 'string' && body.email ? body.email : null;
  const customerName = typeof body?.customerName === 'string' && body.customerName ? body.customerName : null;
  const customerAddress =
    typeof body?.customerAddress === 'string' && body.customerAddress ? body.customerAddress : null;
  const customerPhone = typeof body?.customerPhone === 'string' && body.customerPhone ? body.customerPhone : null;
  const notes = buildChannelNotes(channel, customerName, email);

  return { lines, subtotalCents, channel, discount, serviceChargeCents, totalCents, email, customerName, customerAddress, customerPhone, notes };
}

app.post('/api/checkout', async (req, res) => {
  const resolved = resolveCheckoutRequest(req.body);
  if ('error' in resolved) {
    return res.status(400).json({ error: resolved.error });
  }
  const { lines, subtotalCents, channel, discount, serviceChargeCents, totalCents, email, customerName, customerAddress, customerPhone, notes } =
    resolved;

  type StripeLineItem = {
    price_data: { currency: string; unit_amount: number; product_data: { name: string } };
    quantity: number;
  };
  const stripeLineItems: StripeLineItem[] = lines.map((line) => ({
    price_data: {
      currency: 'aed',
      unit_amount: line.priceCents,
      product_data: { name: `${line.productName} — ${line.name}` },
    },
    quantity: line.quantity,
  }));
  if (serviceChargeCents > 0) {
    stripeLineItems.push({
      price_data: { currency: 'aed', unit_amount: serviceChargeCents, product_data: { name: 'Pitch-side service charge' } },
      quantity: 1,
    });
  }
  if (discount.deliveryFeeCents > 0) {
    stripeLineItems.push({
      price_data: { currency: 'aed', unit_amount: discount.deliveryFeeCents, product_data: { name: 'Delivery' } },
      quantity: 1,
    });
  }

  // Everything above only ever reads/validates; nothing is written or
  // charged yet. From here on we're talking to Stripe, which can fail for
  // reasons that have nothing to do with the request (network blip, Stripe
  // outage) — caught so one failed checkout returns a clean 500 instead of
  // an unhandled rejection that takes the whole server down for every page
  // (the main store and both new order-form pages share this one route).
  try {
    // Stripe Checkout line items can't have a negative amount, so a discount
    // is applied as a one-off coupon rather than adjusting line prices —
    // this keeps what Stripe actually charges in exact sync with totalCents.
    let discounts: { coupon: string }[] | undefined;
    if (discount.discountCents > 0) {
      const coupon = await stripe.coupons.create({
        amount_off: discount.discountCents,
        currency: 'aed',
        duration: 'once',
        name: discount.discountCode ?? 'Discount',
      });
      discounts = [{ coupon: coupon.id }];
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: stripeLineItems,
      discounts,
      customer_email: email || undefined,
      success_url: `${PROTOCOL}://${DOMAIN}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PROTOCOL}://${DOMAIN}/cancel.html`,
    });

    const { lastInsertRowid: orderId } = db
      .prepare(
        `INSERT INTO orders
           (organization_id, stripe_session_id, status, email, payment_method,
            subtotal_cents, discount_cents, discount_code, discount_source,
            delivery_fee_cents, service_charge_cents, channel,
            customer_name, customer_address, customer_phone, notes, total_cents)
         VALUES (?, ?, 'pending', ?, 'card', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        organizationId,
        session.id,
        email,
        subtotalCents,
        discount.discountCents,
        discount.discountCode,
        discount.discountSource,
        discount.deliveryFeeCents,
        serviceChargeCents,
        channel || null,
        customerName,
        customerAddress,
        customerPhone,
        notes,
        totalCents
      );

    const insertItem = db.prepare(
      `INSERT INTO order_items (order_id, variant_id, description, quantity, price_cents) VALUES (?, ?, ?, ?, ?)`
    );
    for (const line of lines) {
      insertItem.run(orderId, line.variantId, `${line.productName} — ${line.name}`, line.quantity, line.priceCents);
    }

    res.json({ url: session.url });
  } catch (err) {
    console.error('Checkout failed while talking to Stripe:', err);
    res.status(502).json({ error: 'Could not start checkout — please try again in a moment.' });
  }
});

// --- PayPal as a real payment rail (Phase H) --------------------------------
//
// Alongside Stripe, not instead of it -- every checkout-capable page
// (main store, pitch-side, medics) can offer both. Public, unlike
// everything else PayPal-related: the frontend needs to know whether to
// even render a PayPal button and what client id to render it with (a
// publishable value by PayPal's own design, same trust model as Stripe's
// publishable key -- the secret stays server-side in PAYPAL_CLIENT_SECRET).
//
// currency is 'USD', not 'AED' -- PayPal has no AED settlement currency at
// all (see AED_PER_USD_PEG in src/paypal.ts), so every PayPal order this
// app creates is actually in USD. The PayPal JS SDK itself needs to be
// loaded with that same currency, and aedPerUsd lets the frontend tell the
// customer up front what they'll actually be charged in USD, rather than
// that only showing up once they're already inside PayPal's own popup.
app.get('/api/config/paypal', (req, res) => {
  res.json({
    enabled: paypalConfigured(),
    clientId: paypalConfigured() ? paypalClientId() : null,
    currency: 'USD',
    aedPerUsd: AED_PER_USD_PEG,
  });
});

// Mirrors POST /api/checkout's Stripe flow exactly, just for the PayPal
// rail: resolves the same cart/channel/delivery/discount/service-charge
// rules via resolveCheckoutRequest (so the two rails can never quietly
// charge a different amount for the same cart), creates a PayPal order for
// that total, and -- only once that succeeds -- inserts the same kind of
// 'pending' orders row Stripe's handler does, keyed by paypal_order_id
// instead of stripe_session_id. Same ordering Stripe's handler uses
// (external call first, local row only on success) so a failed/unreachable
// PayPal API never leaves an orphaned order row behind. Nothing is charged
// yet; that only happens once the customer approves and the button's
// onApprove handler calls /capture below, same division of labour as
// Stripe's session-create-now/webhook-marks-paid-later.
app.post('/api/checkout/paypal/create-order', async (req, res) => {
  if (!paypalConfigured()) {
    return res.status(503).json({ error: 'PayPal is not configured on this server' });
  }

  const resolved = resolveCheckoutRequest(req.body);
  if ('error' in resolved) {
    return res.status(400).json({ error: resolved.error });
  }
  const { lines, subtotalCents, channel, discount, serviceChargeCents, totalCents, email, customerName, customerAddress, customerPhone, notes } =
    resolved;

  try {
    const paypalOrderId = await createPaypalOrder(totalCents, randomUUID());

    const { lastInsertRowid: orderId } = db
      .prepare(
        `INSERT INTO orders
           (organization_id, paypal_order_id, status, email, payment_method,
            subtotal_cents, discount_cents, discount_code, discount_source,
            delivery_fee_cents, service_charge_cents, channel,
            customer_name, customer_address, customer_phone, notes, total_cents)
         VALUES (?, ?, 'pending', ?, 'paypal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        organizationId,
        paypalOrderId,
        email,
        subtotalCents,
        discount.discountCents,
        discount.discountCode,
        discount.discountSource,
        discount.deliveryFeeCents,
        serviceChargeCents,
        channel || null,
        customerName,
        customerAddress,
        customerPhone,
        notes,
        totalCents
      );

    const insertItem = db.prepare(
      `INSERT INTO order_items (order_id, variant_id, description, quantity, price_cents) VALUES (?, ?, ?, ?, ?)`
    );
    for (const line of lines) {
      insertItem.run(Number(orderId), line.variantId, `${line.productName} — ${line.name}`, line.quantity, line.priceCents);
    }

    res.json({ paypalOrderId });
  } catch (err) {
    console.error('Checkout failed while talking to PayPal:', err);
    res.status(502).json({ error: 'Could not start PayPal checkout — please try again in a moment.' });
  }
});

// Called by the PayPal Buttons' onApprove handler once the customer has
// approved payment. Captures the funds, then does exactly what the Stripe
// webhook does for a card payment: marks the order paid, decrements stock
// once, records discount-code use, and fires the order-confirmation email
// -- so from here on a PayPal order is indistinguishable from a card order
// anywhere else in this app (admin UI, invoices, the Taurus report).
// Idempotent against being called twice for the same order (a flaky
// network can make the browser retry onApprove): an already-paid order
// just confirms success rather than attempting a second capture, which
// PayPal itself would also reject.
app.post('/api/checkout/paypal/:paypalOrderId/capture', async (req, res) => {
  if (!paypalConfigured()) {
    return res.status(503).json({ error: 'PayPal is not configured on this server' });
  }

  const order = db
    .prepare(`SELECT id, status, discount_code FROM orders WHERE paypal_order_id = ? AND organization_id = ?`)
    .get(req.params.paypalOrderId, organizationId) as
    | { id: number; status: string; discount_code: string | null }
    | undefined;
  if (!order) {
    return res.status(404).json({ error: 'No order found for this PayPal order' });
  }
  if (order.status === 'paid') {
    return res.json({ ok: true, orderId: order.id, alreadyPaid: true });
  }

  try {
    const capture = await capturePaypalOrder(req.params.paypalOrderId);
    if (capture.status !== 'COMPLETED') {
      return res.status(402).json({ error: `PayPal did not complete the payment (status: ${capture.status})` });
    }

    // PayPal's own checkout popup is where the customer actually types an
    // email (logging into their PayPal account) and -- by default, with no
    // extra request parameters needed -- shows and attaches a shipping
    // address and name from the buyer's own PayPal profile (that's the
    // "Ship to: <name> / <address>" block PayPal's popup already shows
    // before the customer approves). Same role Stripe's hosted page plays
    // for the card rail, just with more fields. Every COALESCE here keeps
    // whatever the order form itself already collected (medics/pitch-side
    // ask for these directly; the main store doesn't ask for any of them)
    // and only fills the gap -- this is the only place a main-store PayPal
    // order's name/address/phone come from at all.
    const raw = capture.raw as {
      payer?: { email_address?: string; phone?: { phone_number?: { national_number?: string } } };
      purchase_units?: Array<{
        shipping?: {
          name?: { full_name?: string };
          address?: {
            address_line_1?: string;
            address_line_2?: string;
            admin_area_2?: string;
            admin_area_1?: string;
            postal_code?: string;
            country_code?: string;
          };
        };
      }>;
    };
    const payerEmail = raw?.payer?.email_address || null;
    const payerPhone = raw?.payer?.phone?.phone_number?.national_number || null;
    const shipping = raw?.purchase_units?.[0]?.shipping;
    const shippingName = shipping?.name?.full_name || null;
    const shippingAddress = shipping?.address
      ? [
          shipping.address.address_line_1,
          shipping.address.address_line_2,
          shipping.address.admin_area_2,
          shipping.address.admin_area_1,
          shipping.address.postal_code,
          shipping.address.country_code,
        ]
          .filter(Boolean)
          .join(', ') || null
      : null;
    db.prepare(
      `UPDATE orders SET status = 'paid', paid_at = datetime('now'),
         email = COALESCE(email, ?), customer_name = COALESCE(customer_name, ?),
         customer_address = COALESCE(customer_address, ?), customer_phone = COALESCE(customer_phone, ?)
       WHERE id = ?`
    ).run(payerEmail, shippingName, shippingAddress, payerPhone, order.id);
    decrementStockForOrderOnce(order.id);
    if (order.discount_code) {
      const code = findActiveDiscountCode(organizationId, order.discount_code);
      if (code) recordDiscountCodeUse(code.id);
    }
    maybeSendOrderConfirmation(order.id).catch((err) => console.error('Order confirmation email error:', err));

    res.json({ ok: true, orderId: order.id });
  } catch (err) {
    console.error('PayPal capture failed:', err);
    res.status(502).json({ error: 'Could not confirm payment with PayPal — please try again in a moment.' });
  }
});

// Records a sale paid outside the cart checkout entirely — bank transfer,
// cash, or PayPal, the way most institutional/B2B orders are actually paid
// today (see finance/invoice-numbering-system.md). No Stripe session: the
// order is created already 'paid' and stock is decremented immediately.
// Admin-key protected since there's no UI in front of this yet (Phase G).
app.post('/api/orders/manual', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const paymentMethod = req.body?.paymentMethod as string | undefined;
  if (!paymentMethod || !['bank_transfer', 'cash', 'paypal'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'paymentMethod must be bank_transfer, cash, or paypal' });
  }

  const validated = loadAndValidateItems(req.body?.items);
  if ('error' in validated) {
    return res.status(400).json({ error: validated.error });
  }
  const { lines, subtotalCents } = validated;

  let discount: ResolvedDiscount;
  const rawDiscountCents = Number(req.body?.discountCents) || 0;
  if (req.body?.discountCode) {
    const resolved = resolveDiscount(subtotalCents, Number(req.body?.deliveryFeeCents) || 0, req.body.discountCode);
    if ('error' in resolved) {
      return res.status(400).json({ error: resolved.error });
    }
    discount = resolved;
  } else if (rawDiscountCents > 0) {
    // An ad-hoc discount with no code (e.g. an agreed-price reduction on an
    // invoice) still needs a commission treatment, since that's what
    // decides how Taurus's monthly reconciliation reads it.
    const source = req.body?.discountSource as string | undefined;
    if (source !== 'taurus_approved' && source !== 'polaris_discretionary') {
      return res.status(400).json({
        error: 'discountSource must be taurus_approved or polaris_discretionary when discountCents is set without a discountCode',
      });
    }
    discount = {
      discountCents: Math.min(rawDiscountCents, subtotalCents),
      deliveryFeeCents: Math.max(0, Math.trunc(Number(req.body?.deliveryFeeCents)) || 0),
      discountCode: null,
      discountSource: source,
      codeId: null,
    };
  } else {
    discount = {
      discountCents: 0,
      deliveryFeeCents: Math.max(0, Math.trunc(Number(req.body?.deliveryFeeCents)) || 0),
      discountCode: null,
      discountSource: null,
      codeId: null,
    };
  }

  const totalCents = Math.max(0, subtotalCents - discount.discountCents + discount.deliveryFeeCents);
  const email = typeof req.body?.email === 'string' ? req.body.email : null;
  const notes = typeof req.body?.notes === 'string' ? req.body.notes : null;
  const customerName = typeof req.body?.customerName === 'string' ? req.body.customerName : null;
  const customerAddress = typeof req.body?.customerAddress === 'string' ? req.body.customerAddress : null;
  const customerPhone = typeof req.body?.customerPhone === 'string' ? req.body.customerPhone : null;
  const paymentReference = typeof req.body?.paymentReference === 'string' ? req.body.paymentReference : null;

  const { lastInsertRowid: orderId } = db
    .prepare(
      `INSERT INTO orders
         (organization_id, status, email, payment_method, subtotal_cents,
          discount_cents, discount_code, discount_source, delivery_fee_cents,
          total_cents, notes, customer_name, customer_address, customer_phone,
          payment_reference, paid_at)
       VALUES (?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    )
    .run(
      organizationId,
      email,
      paymentMethod,
      subtotalCents,
      discount.discountCents,
      discount.discountCode,
      discount.discountSource,
      discount.deliveryFeeCents,
      totalCents,
      notes,
      customerName,
      customerAddress,
      customerPhone,
      paymentReference
    );

  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, variant_id, description, quantity, price_cents) VALUES (?, ?, ?, ?, ?)`
  );
  for (const line of lines) {
    insertItem.run(orderId, line.variantId, `${line.productName} — ${line.name}`, line.quantity, line.priceCents);
  }

  decrementStockForOrderOnce(Number(orderId));
  if (discount.codeId != null) {
    recordDiscountCodeUse(discount.codeId);
  }
  // Fire-and-forget (Phase H) -- a manual order is inserted already paid,
  // so this is its one and only "became paid" moment.
  maybeSendOrderConfirmation(Number(orderId)).catch((err) => console.error('Order confirmation email error:', err));

  res.json({ orderId, subtotalCents, discountCents: discount.discountCents, deliveryFeeCents: discount.deliveryFeeCents, totalCents });
});

// Creates a brand new quote: base_number/sequence/revision 0, numbered
// PA-Q-YYYY-NNNN (rule 11). If `supersedes` names one or more existing
// quote_numbers (rule 14's "split an enquiry by availability" case, or just
// replacing an earlier one outright), those are marked superseded first.
app.post('/api/quotes', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const year = new Date().getUTCFullYear();
  const sequence = getNextQuoteSequence(organizationId, year);
  const baseNumber = formatBaseQuoteNumber(year, sequence);
  const quoteNumber = formatQuoteNumber(baseNumber, 0);

  const result = createQuoteRow({ baseNumber, revision: 0, quoteNumber, year, sequence, body: req.body ?? {} });
  if ('error' in result) {
    return res.status(400).json({ error: result.error });
  }

  applySupersedes(parseSupersedes(req.body?.supersedes), quoteNumber);
  res.json({ quoteNumber: result.quoteNumber });
});

// Creates the next revision of an existing quote (rule 12): same
// base_number, revision + 1, a fresh -R suffix. Accepts either the base
// number or a specific revision's display number -- either way it revises
// whichever revision is currently latest. The superseded row's
// superseded_by is set to the new revision; the new row's own `supersedes`
// also records it, so either direction can be read off either row.
app.post('/api/quotes/:quoteNumber/revise', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const { base } = splitQuoteNumber(req.params.quoteNumber);
  const latest = db
    .prepare(`SELECT * FROM quotes WHERE organization_id = ? AND base_number = ? ORDER BY revision DESC LIMIT 1`)
    .get(organizationId, base) as QuoteRow | undefined;
  if (!latest) {
    return res.status(404).json({ error: `No quote found for ${req.params.quoteNumber}` });
  }

  const revision = latest.revision + 1;
  const quoteNumber = formatQuoteNumber(base, revision);
  const body = { ...(req.body ?? {}), supersedes: [...parseSupersedes(req.body?.supersedes), latest.quote_number] };

  const result = createQuoteRow({ baseNumber: base, revision, quoteNumber, year: latest.year, sequence: latest.sequence, body });
  if ('error' in result) {
    return res.status(400).json({ error: result.error });
  }

  applySupersedes(parseSupersedes(body.supersedes), quoteNumber);
  res.json({ quoteNumber: result.quoteNumber });
});

// Moves a quote through draft -> sent -> accepted/declined/expired.
// Accepting records accepted_at only -- per rule 11 that's when the next PA
// invoice number gets issued and the quote references it, but assigning
// that number and generating the actual invoice (Phase C) is deliberately
// not done here: a quote's items may not even map to real catalog variants
// (see resolveQuoteItems above), and acceptance doesn't by itself mean paid
// or ready to ship.
const VALID_QUOTE_STATUSES = ['sent', 'accepted', 'declined', 'expired'];
app.post('/api/quotes/:quoteNumber/status', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const status = req.body?.status as string | undefined;
  if (!status || !VALID_QUOTE_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${VALID_QUOTE_STATUSES.join(', ')}` });
  }

  const quote = db
    .prepare(`SELECT id FROM quotes WHERE organization_id = ? AND quote_number = ?`)
    .get(organizationId, req.params.quoteNumber) as { id: number } | undefined;
  if (!quote) {
    return res.status(404).json({ error: `No quote found for ${req.params.quoteNumber}` });
  }

  if (status === 'accepted') {
    db.prepare(`UPDATE quotes SET status = ?, accepted_at = datetime('now') WHERE id = ?`).run(status, quote.id);
  } else {
    db.prepare(`UPDATE quotes SET status = ? WHERE id = ?`).run(status, quote.id);
  }

  res.json({ quoteNumber: req.params.quoteNumber, status });
});

app.get('/api/quotes', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const status = req.query.status as string | undefined;
  const rows = status
    ? db
        .prepare(`SELECT * FROM quotes WHERE organization_id = ? AND status = ? ORDER BY created_at DESC`)
        .all(organizationId, status)
    : db.prepare(`SELECT * FROM quotes WHERE organization_id = ? ORDER BY created_at DESC`).all(organizationId);

  res.json(rows);
});

app.get('/api/quotes/:quoteNumber', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const quote = db
    .prepare(`SELECT * FROM quotes WHERE organization_id = ? AND quote_number = ?`)
    .get(organizationId, req.params.quoteNumber) as QuoteRow | undefined;
  if (!quote) {
    return res.status(404).json({ error: `No quote found for ${req.params.quoteNumber}` });
  }

  res.json({ ...quote, items: getQuoteItems(quote.id) });
});

// --- Invoices and fulfilment (Phase C) -------------------------------------
//
// An invoice is just "this order was assigned PA-YYYY-NNNN on this date" --
// it has no stored status of its own. The PDF is always rendered fresh from
// the order's current status/delivered_at/paid_at, so marking an order paid
// or delivered later is immediately reflected next time the PDF is fetched,
// with nothing to keep in sync by hand.
//
// MUST-SEED WARNING: finance/invoice-numbering-system.md's register already
// has real PA invoice numbers issued by hand (up to PA-2026-0016 as of the
// doc's last update, almost certainly more by now). getNextInvoiceSequence
// refuses to allocate a number for a year with no invoice_sequence_state
// row, so POST /api/invoices/seed-sequence MUST be called once, with
// whatever the real last-issued number is, before this app issues its first
// invoice -- otherwise it would start again from PA-2026-0001 and collide
// with Mediclinic's real invoice of that number.
app.post('/api/invoices/seed-sequence', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const year = Number(req.body?.year);
  const lastIssuedSequence = Number(req.body?.lastIssuedSequence);
  if (!Number.isInteger(year) || year < 2000) {
    return res.status(400).json({ error: 'year must be a valid 4-digit year' });
  }
  if (!Number.isInteger(lastIssuedSequence) || lastIssuedSequence < 0) {
    return res.status(400).json({ error: 'lastIssuedSequence must be a non-negative integer' });
  }

  const result = seedInvoiceSequence(organizationId, year, lastIssuedSequence);
  if ('error' in result) {
    return res.status(409).json({ error: result.error });
  }
  res.json({
    year,
    lastSequence: result.lastSequence,
    nextInvoiceNumber: formatInvoiceNumber(year, result.lastSequence + 1),
  });
});

// Converts an accepted quote into an order: copies its items (catalog or
// freeform, same as the quote carried), customer details, and totals
// (quotes don't currently support a discount of their own, so
// discount_cents stays 0). Deliberately does NOT decrement stock -- a
// quote-derived sale's stock is only committed once goods actually ship,
// via POST /api/orders/:orderId/delivered -- and does NOT assign an invoice
// number by itself (a separate POST /api/orders/:orderId/invoice call).
// Idempotent: calling it again for the same quote returns the order already
// created rather than double-booking the sale.
app.post('/api/quotes/:quoteNumber/order', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const quote = db
    .prepare(`SELECT * FROM quotes WHERE organization_id = ? AND quote_number = ?`)
    .get(organizationId, req.params.quoteNumber) as QuoteRow | undefined;
  if (!quote) {
    return res.status(404).json({ error: `No quote found for ${req.params.quoteNumber}` });
  }
  if (quote.status !== 'accepted') {
    return res.status(400).json({ error: `Quote must be accepted first (currently: ${quote.status})` });
  }

  const existing = db
    .prepare(`SELECT id FROM orders WHERE organization_id = ? AND quote_number = ?`)
    .get(organizationId, quote.quote_number) as { id: number } | undefined;
  if (existing) {
    return res.json({ orderId: existing.id, alreadyExisted: true });
  }

  const paymentMethod = (req.body?.paymentMethod as string | undefined) || 'bank_transfer';
  if (!['bank_transfer', 'cash', 'paypal'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'paymentMethod must be bank_transfer, cash, or paypal' });
  }

  const quoteItems = db
    .prepare(`SELECT variant_id, description, quantity, unit_price_cents FROM quote_items WHERE quote_id = ?`)
    .all(quote.id) as { variant_id: number | null; description: string; quantity: number; unit_price_cents: number }[];

  const { lastInsertRowid: orderId } = db
    .prepare(
      `INSERT INTO orders
         (organization_id, status, email, payment_method, subtotal_cents,
          delivery_fee_cents, total_cents, notes, customer_name,
          customer_address, customer_phone, quote_number)
       VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      organizationId,
      quote.customer_email,
      paymentMethod,
      quote.subtotal_cents,
      quote.delivery_fee_cents,
      quote.total_cents,
      quote.notes,
      quote.customer_name,
      quote.customer_address,
      quote.customer_phone,
      quote.quote_number
    );

  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, variant_id, description, quantity, price_cents) VALUES (?, ?, ?, ?, ?)`
  );
  for (const item of quoteItems) {
    insertItem.run(orderId, item.variant_id, item.description, item.quantity, item.unit_price_cents);
  }

  res.json({
    orderId: Number(orderId),
    subtotalCents: quote.subtotal_cents,
    deliveryFeeCents: quote.delivery_fee_cents,
    totalCents: quote.total_cents,
  });
});

// Allocates the next PA-YYYY-NNNN for an order (idempotent -- returns the
// existing number rather than erroring if already invoiced). Works on any
// order regardless of origin: cart checkout, a manual bank/cash/PayPal
// sale, or one converted from an accepted quote -- every sale eventually
// needs an invoice number for the books, same as the real Shopify-era
// orders in the register. Sequence allocation and the invoice row are
// inserted in one transaction so a failed insert can never "burn" a
// sequence number that then never appears on any real invoice.
const assignInvoiceNumber = db.transaction((orderId: number, year: number): string => {
  const sequence = getNextInvoiceSequence(organizationId, year);
  const invoiceNumber = formatInvoiceNumber(year, sequence);
  db.prepare(
    `INSERT INTO invoices (organization_id, invoice_number, year, sequence, order_id) VALUES (?, ?, ?, ?, ?)`
  ).run(organizationId, invoiceNumber, year, sequence, orderId);
  return invoiceNumber;
});

app.post('/api/orders/:orderId/invoice', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const order = db
    .prepare(`SELECT id FROM orders WHERE id = ? AND organization_id = ?`)
    .get(orderId, organizationId) as { id: number } | undefined;
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }

  const existing = db.prepare(`SELECT invoice_number FROM invoices WHERE order_id = ?`).get(orderId) as
    | { invoice_number: string }
    | undefined;
  if (existing) {
    return res.json({ invoiceNumber: existing.invoice_number, alreadyExisted: true });
  }

  try {
    const invoiceNumber = assignInvoiceNumber(orderId, new Date().getUTCFullYear());
    res.json({ invoiceNumber });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.get('/api/orders/:orderId/invoice.pdf', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND organization_id = ?`).get(orderId, organizationId) as
    | {
        status: string;
        customer_name: string | null;
        customer_address: string | null;
        customer_phone: string | null;
        email: string | null;
        payment_method: string;
        subtotal_cents: number;
        discount_cents: number;
        discount_code: string | null;
        discount_source: string | null;
        delivery_fee_cents: number;
        service_charge_cents: number;
        total_cents: number;
        notes: string | null;
        quote_number: string | null;
        delivered_at: string | null;
        paid_at: string | null;
        payment_reference: string | null;
      }
    | undefined;
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }

  const discountLabel = resolveDiscountLabel(order);

  const invoice = db.prepare(`SELECT invoice_number, created_at, void, void_reason FROM invoices WHERE order_id = ?`).get(
    orderId
  ) as { invoice_number: string; created_at: string; void: number; void_reason: string | null } | undefined;
  if (!invoice) {
    return res
      .status(400)
      .json({ error: `Order ${req.params.orderId} has not been invoiced yet — POST /api/orders/${req.params.orderId}/invoice first` });
  }

  const items = db
    .prepare(`SELECT description, quantity, price_cents FROM order_items WHERE order_id = ?`)
    .all(orderId) as { description: string; quantity: number; price_cents: number }[];

  // Rule 15a: only offer a PAY ONLINE link for a real outstanding balance --
  // never on an already-paid or voided invoice, where there's nothing left
  // to collect (or nothing that should be).
  const payOnlineUrl =
    order.status !== 'paid' && !invoice.void ? `${PROTOCOL}://${DOMAIN}/api/orders/${orderId}/pay` : null;

  renderInvoicePdf(res, {
    invoiceNumber: invoice.invoice_number,
    issuedDate: invoice.created_at,
    void: !!invoice.void,
    voidReason: invoice.void_reason,
    payOnlineUrl,
    order: {
      status: order.status,
      customerName: order.customer_name,
      customerAddress: order.customer_address,
      customerPhone: order.customer_phone,
      email: order.email,
      paymentMethod: order.payment_method,
      subtotalCents: order.subtotal_cents,
      discountCents: order.discount_cents,
      discountSource: order.discount_source,
      discountLabel,
      deliveryFeeCents: order.delivery_fee_cents,
      serviceChargeCents: order.service_charge_cents,
      totalCents: order.total_cents,
      notes: order.notes,
      quoteNumber: order.quote_number,
      deliveredAt: order.delivered_at,
      paidAt: order.paid_at,
      paymentReference: order.payment_reference,
    },
    items,
  });
});

// Records payment on an order that wasn't paid at creation time -- the
// normal path for anything converted from a quote, where payment often
// arrives days or weeks after the invoice goes out.
app.post('/api/orders/:orderId/mark-paid', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const paymentMethod = req.body?.paymentMethod as string | undefined;
  if (!paymentMethod || !['bank_transfer', 'cash', 'paypal', 'card'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'paymentMethod must be bank_transfer, cash, paypal, or card' });
  }

  const order = db
    .prepare(`SELECT id, status FROM orders WHERE id = ? AND organization_id = ?`)
    .get(orderId, organizationId) as { id: number; status: string } | undefined;
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }
  if (order.status === 'paid') {
    return res.status(400).json({ error: 'Order is already marked paid' });
  }

  const paymentReference = typeof req.body?.paymentReference === 'string' ? req.body.paymentReference : null;
  db.prepare(
    `UPDATE orders SET status = 'paid', payment_method = ?, paid_at = datetime('now'),
       payment_reference = COALESCE(?, payment_reference) WHERE id = ?`
  ).run(paymentMethod, paymentReference, orderId);
  // Fire-and-forget (Phase H) -- the normal "became paid" moment for a
  // quote-derived order, which is inserted 'pending' and paid later.
  maybeSendOrderConfirmation(orderId).catch((err) => console.error('Order confirmation email error:', err));

  res.json({ orderId, status: 'paid' });
});

// Marks an order delivered and, for a quote-derived order whose stock was
// deliberately left untouched until now, decrements it at this point
// instead (decrementStockForOrderOnce no-ops if it already ran at payment
// time, so this is safe to call on any order regardless of origin).
app.post('/api/orders/:orderId/delivered', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const order = db
    .prepare(`SELECT id, delivered_at FROM orders WHERE id = ? AND organization_id = ?`)
    .get(orderId, organizationId) as { id: number; delivered_at: string | null } | undefined;
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }
  if (order.delivered_at) {
    return res.status(400).json({ error: 'Order is already marked delivered' });
  }

  db.prepare(`UPDATE orders SET delivered_at = datetime('now') WHERE id = ?`).run(orderId);
  decrementStockForOrderOnce(orderId);

  res.json({ orderId, delivered: true });
});

// --- Order listing & detail (Admin UI, Phase G) -----------------------------
//
// Every other order route is either a narrow write (mark-paid, delivered,
// invoice) or nested under a specific orderId action -- there was no plain
// "list the orders" or "show me everything about this one" view until now.
// These two exist for the admin UI to browse and drill into orders; nothing
// else depends on them.

app.get('/api/orders', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

  const clauses = ['o.organization_id = ?'];
  const params: unknown[] = [organizationId];
  if (status) {
    clauses.push('o.status = ?');
    params.push(status);
  }
  if (channel) {
    clauses.push('o.channel = ?');
    params.push(channel);
  }
  if (q) {
    clauses.push('(o.customer_name LIKE ? OR o.email LIKE ? OR o.customer_phone LIKE ? OR o.notes LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }

  const rows = db
    .prepare(
      `SELECT o.id, o.status, o.channel, o.payment_method, o.customer_name, o.email,
         o.subtotal_cents, o.discount_cents, o.delivery_fee_cents, o.service_charge_cents,
         o.total_cents, o.quote_number, o.created_at, o.paid_at, o.delivered_at,
         i.invoice_number, i.void AS invoice_void
       FROM orders o
       LEFT JOIN invoices i ON i.order_id = o.id
       WHERE ${clauses.join(' AND ')}
       ORDER BY o.created_at DESC
       LIMIT 500`
    )
    .all(...params);

  res.json(rows);
});

app.get('/api/orders/:orderId', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND organization_id = ?`).get(orderId, organizationId);
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }

  const items = db.prepare(`SELECT description, quantity, price_cents FROM order_items WHERE order_id = ?`).all(orderId);

  const invoice = db
    .prepare(`SELECT invoice_number, void, void_reason, created_at FROM invoices WHERE order_id = ?`)
    .get(orderId) as { invoice_number: string; void: number; void_reason: string | null; created_at: string } | undefined;

  const creditNotes = invoice
    ? db
        .prepare(
          `SELECT cn.credit_note_number, cn.reason, cn.amount_cents, cn.created_at
             FROM credit_notes cn JOIN invoices i ON i.id = cn.invoice_id
             WHERE i.order_id = ? ORDER BY cn.created_at DESC`
        )
        .all(orderId)
    : [];

  const deliveryNotes = db
    .prepare(`SELECT id, dn_number, notes, created_at FROM delivery_notes WHERE order_id = ? ORDER BY created_at DESC`)
    .all(orderId) as { id: number; dn_number: string; notes: string | null; created_at: string }[];
  const dnItemsStmt = db.prepare(`SELECT description, quantity_due FROM delivery_note_items WHERE delivery_note_id = ?`);
  const deliveryNotesWithItems = deliveryNotes.map((dn) => ({ ...dn, items: dnItemsStmt.all(dn.id) }));

  res.json({
    order,
    items,
    invoice: invoice
      ? { invoiceNumber: invoice.invoice_number, void: !!invoice.void, voidReason: invoice.void_reason, createdAt: invoice.created_at }
      : null,
    creditNotes,
    deliveryNotes: deliveryNotesWithItems,
  });
});

// Voids an invoice (rule 3: it keeps its number and is marked VOID,
// never reissued or reused).
app.post('/api/invoices/:invoiceNumber/void', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const reason = typeof req.body?.reason === 'string' ? req.body.reason : null;
  if (!reason) {
    return res.status(400).json({ error: 'reason is required to void an invoice' });
  }

  const invoice = db
    .prepare(`SELECT id FROM invoices WHERE organization_id = ? AND invoice_number = ?`)
    .get(organizationId, req.params.invoiceNumber) as { id: number } | undefined;
  if (!invoice) {
    return res.status(404).json({ error: `No invoice ${req.params.invoiceNumber}` });
  }

  db.prepare(`UPDATE invoices SET void = 1, void_reason = ? WHERE id = ?`).run(reason, invoice.id);
  res.json({ invoiceNumber: req.params.invoiceNumber, void: true });
});

app.get('/api/invoices', (req, res) => {
  if (!requireAdminKey(req, res)) return;
  const rows = db.prepare(`SELECT * FROM invoices WHERE organization_id = ? ORDER BY created_at DESC`).all(organizationId);
  res.json(rows);
});

// --- Credit notes (PA-CN-YYYY-NNNN, rule 2) ---------------------------------

app.post('/api/invoices/:invoiceNumber/credit-notes', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) {
    return res.status(400).json({ error: 'reason is required for a credit note' });
  }
  const amountCents = Math.round(Number(req.body?.amountCents));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return res.status(400).json({ error: 'amountCents must be a positive integer (the amount actually being credited)' });
  }

  const invoice = db
    .prepare(`SELECT id FROM invoices WHERE organization_id = ? AND invoice_number = ?`)
    .get(organizationId, req.params.invoiceNumber) as { id: number } | undefined;
  if (!invoice) {
    return res.status(404).json({ error: `No invoice ${req.params.invoiceNumber}` });
  }

  const year = new Date().getUTCFullYear();
  const sequence = getNextCreditNoteSequence(organizationId, year);
  const creditNoteNumber = formatCreditNoteNumber(year, sequence);
  db.prepare(
    `INSERT INTO credit_notes (organization_id, credit_note_number, year, sequence, invoice_id, reason, amount_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(organizationId, creditNoteNumber, year, sequence, invoice.id, reason, amountCents);

  res.json({ creditNoteNumber, invoiceNumber: req.params.invoiceNumber, amountCents, reason });
});

app.post('/api/credit-notes/seed-sequence', (req, res) => {
  if (!requireAdminKey(req, res)) return;
  const year = Number(req.body?.year);
  const lastIssuedSequence = Number(req.body?.lastIssuedSequence);
  if (!Number.isInteger(year) || !Number.isInteger(lastIssuedSequence) || lastIssuedSequence < 0) {
    return res.status(400).json({ error: 'year and lastIssuedSequence (integer >= 0) are required' });
  }
  const result = seedCreditNoteSequence(organizationId, year, lastIssuedSequence);
  if ('error' in result) return res.status(409).json(result);
  res.json(result);
});

app.get('/api/credit-notes', (req, res) => {
  if (!requireAdminKey(req, res)) return;
  const rows = db
    .prepare(
      `SELECT cn.*, i.invoice_number, i.order_id FROM credit_notes cn
       JOIN invoices i ON i.id = cn.invoice_id
       WHERE cn.organization_id = ? ORDER BY cn.created_at DESC`
    )
    .all(organizationId);
  res.json(rows);
});

app.get('/api/credit-notes/:creditNoteNumber/pdf', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const row = db
    .prepare(
      `SELECT cn.credit_note_number, cn.created_at, cn.reason, cn.amount_cents,
              i.invoice_number, o.customer_name, o.customer_address
       FROM credit_notes cn
       JOIN invoices i ON i.id = cn.invoice_id
       JOIN orders o ON o.id = i.order_id
       WHERE cn.organization_id = ? AND cn.credit_note_number = ?`
    )
    .get(organizationId, req.params.creditNoteNumber) as
    | {
        credit_note_number: string;
        created_at: string;
        reason: string;
        amount_cents: number;
        invoice_number: string;
        customer_name: string | null;
        customer_address: string | null;
      }
    | undefined;
  if (!row) {
    return res.status(404).json({ error: `No credit note ${req.params.creditNoteNumber}` });
  }

  renderCreditNotePdf(res, {
    creditNoteNumber: row.credit_note_number,
    issuedDate: row.created_at,
    reason: row.reason,
    amountCents: row.amount_cents,
    invoice: {
      invoiceNumber: row.invoice_number,
      customerName: row.customer_name,
      customerAddress: row.customer_address,
    },
  });
});

// --- Delivery notes (DN-YYYY-NNNN, rule 7) ----------------------------------
// The real register already has DN-2026-0001 through DN-2026-0014 issued by
// hand -- seed this with lastIssuedSequence: 14 (same idea as
// /api/invoices/seed-sequence) before issuing the first one through this app.

app.post('/api/delivery-notes/seed-sequence', (req, res) => {
  if (!requireAdminKey(req, res)) return;
  const year = Number(req.body?.year);
  const lastIssuedSequence = Number(req.body?.lastIssuedSequence);
  if (!Number.isInteger(year) || !Number.isInteger(lastIssuedSequence) || lastIssuedSequence < 0) {
    return res.status(400).json({ error: 'year and lastIssuedSequence (integer >= 0) are required' });
  }
  const result = seedDeliveryNoteSequence(organizationId, year, lastIssuedSequence);
  if ('error' in result) return res.status(409).json(result);
  res.json(result);
});

// items is optional -- omit it to snapshot the full order as it stands (the
// common case); pass it to cover only part of the order, for a partial
// delivery (PA-2026-0001/Mediclinic needed three delivery notes across
// three separate partial shipments of the same order).
app.post('/api/orders/:orderId/delivery-notes', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const orderId = Number(req.params.orderId);
  const order = db
    .prepare(`SELECT id FROM orders WHERE id = ? AND organization_id = ?`)
    .get(orderId, organizationId) as { id: number } | undefined;
  if (!order) {
    return res.status(404).json({ error: `No order ${req.params.orderId}` });
  }

  let items: { description: string; quantityDue: number }[];
  if (Array.isArray(req.body?.items) && req.body.items.length > 0) {
    items = req.body.items.map((it: { description?: unknown; quantityDue?: unknown }) => ({
      description: String(it.description ?? ''),
      quantityDue: Number(it.quantityDue) || 0,
    }));
    if (items.some((it) => !it.description || it.quantityDue <= 0)) {
      return res.status(400).json({ error: 'Each item needs a description and a positive quantityDue' });
    }
  } else {
    items = (
      db.prepare(`SELECT description, quantity FROM order_items WHERE order_id = ?`).all(orderId) as {
        description: string;
        quantity: number;
      }[]
    ).map((oi) => ({ description: oi.description, quantityDue: oi.quantity }));
  }
  if (items.length === 0) {
    return res.status(400).json({ error: 'Order has no items to put on a delivery note' });
  }

  const notes = typeof req.body?.notes === 'string' ? req.body.notes : null;
  const year = new Date().getUTCFullYear();

  let dnNumber: string;
  try {
    const sequence = getNextDeliveryNoteSequence(organizationId, year);
    dnNumber = formatDeliveryNoteNumber(year, sequence);
    const { lastInsertRowid: dnId } = db
      .prepare(
        `INSERT INTO delivery_notes (organization_id, dn_number, year, sequence, order_id, notes) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(organizationId, dnNumber, year, sequence, orderId, notes);
    const insertItem = db.prepare(
      `INSERT INTO delivery_note_items (delivery_note_id, description, quantity_due) VALUES (?, ?, ?)`
    );
    for (const item of items) insertItem.run(dnId, item.description, item.quantityDue);
  } catch (err) {
    return res.status(409).json({ error: (err as Error).message });
  }

  res.json({ dnNumber, orderId, items });
});

app.get('/api/delivery-notes', (req, res) => {
  if (!requireAdminKey(req, res)) return;
  const rows = db
    .prepare(`SELECT * FROM delivery_notes WHERE organization_id = ? ORDER BY created_at DESC`)
    .all(organizationId);
  res.json(rows);
});

app.get('/api/delivery-notes/:dnNumber/pdf', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const dn = db
    .prepare(`SELECT * FROM delivery_notes WHERE organization_id = ? AND dn_number = ?`)
    .get(organizationId, req.params.dnNumber) as
    | { id: number; dn_number: string; created_at: string; order_id: number; notes: string | null }
    | undefined;
  if (!dn) {
    return res.status(404).json({ error: `No delivery note ${req.params.dnNumber}` });
  }

  const order = db.prepare(`SELECT customer_name, customer_address FROM orders WHERE id = ?`).get(dn.order_id) as {
    customer_name: string | null;
    customer_address: string | null;
  };
  const invoice = db.prepare(`SELECT invoice_number FROM invoices WHERE order_id = ?`).get(dn.order_id) as
    | { invoice_number: string }
    | undefined;
  const items = db
    .prepare(`SELECT description, quantity_due FROM delivery_note_items WHERE delivery_note_id = ?`)
    .all(dn.id) as { description: string; quantity_due: number }[];

  renderDeliveryNotePdf(res, {
    dnNumber: dn.dn_number,
    issuedDate: dn.created_at,
    notes: dn.notes,
    order: {
      invoiceNumber: invoice?.invoice_number ?? null,
      customerName: order.customer_name,
      customerAddress: order.customer_address,
    },
    items: items.map((it) => ({ description: it.description, quantityDue: it.quantity_due })),
  });
});

// --- Pay online (rule 15a) ---------------------------------------------------
// Public -- this is the link a real customer clicks from the invoice PDF, not
// an admin tool, so it deliberately has no x-admin-key check. Creates a
// fresh Stripe Checkout session for the order's current balance (one lump
// line item, not a re-itemized cart -- total_cents is already the exact
// amount owed) and 302s straight to it. Setting the order's
// stripe_session_id to this new session means the existing
// checkout.session.completed webhook handles everything else exactly like
// a normal cart checkout -- marks the order paid, decrements stock once
// (decrementStockForOrderOnce no-ops if it already ran), records discount
// code usage -- with no webhook changes needed.
app.get('/api/orders/:orderId/pay', async (req, res) => {
  const orderId = Number(req.params.orderId);
  const order = db
    .prepare(`SELECT id, status, total_cents FROM orders WHERE id = ? AND organization_id = ?`)
    .get(orderId, organizationId) as { id: number; status: string; total_cents: number } | undefined;
  if (!order) {
    return res.status(404).send('Order not found.');
  }
  if (order.status === 'paid') {
    return res.redirect('/success.html');
  }
  if (order.total_cents <= 0) {
    return res.status(400).send('Nothing due on this order.');
  }

  const invoice = db.prepare(`SELECT invoice_number, void FROM invoices WHERE order_id = ?`).get(orderId) as
    | { invoice_number: string; void: number }
    | undefined;
  if (invoice?.void) {
    return res.status(400).send('This invoice has been voided.');
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: 'aed',
            unit_amount: order.total_cents,
            product_data: {
              name: invoice ? `Invoice ${invoice.invoice_number} — balance due` : `Order ${orderId} — balance due`,
            },
          },
          quantity: 1,
        },
      ],
      success_url: `${PROTOCOL}://${DOMAIN}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PROTOCOL}://${DOMAIN}/cancel.html`,
    });

    db.prepare(`UPDATE orders SET stripe_session_id = ? WHERE id = ?`).run(session.id, orderId);
    res.redirect(session.url!);
  } catch (err) {
    console.error('Payment link failed while talking to Stripe:', err);
    res.status(500).send('Could not start checkout — please try again in a moment.');
  }
});

// --- Zoho Books export -------------------------------------------------------
// A CSV, not a live API integration (that needs Emil's own Zoho OAuth app
// and credentials, which don't exist yet -- see README "What's not here
// yet"). One row per invoice line item (delivery/service-charge/discount
// each get their own synthetic line, matching exactly how they're already
// itemized on the invoice PDF and at Stripe checkout), since Zoho's importer
// expects a multi-line invoice as repeated rows sharing one Invoice Number.
// Column names here are sensible labels, not guaranteed to be Zoho's own --
// its import flow has its own "Map Fields" step where any column gets
// remapped by hand regardless, and this hasn't been tested against a real
// Zoho Books account. Check it against Zoho's sample template before relying
// on it for a real import.
app.get('/api/invoices/export.csv', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const invoices = db
    .prepare(
      `SELECT i.invoice_number, i.created_at, i.void, o.id AS order_id, o.customer_name, o.customer_address,
              o.customer_phone, o.email, o.status, o.delivery_fee_cents, o.service_charge_cents,
              o.discount_cents, o.discount_code, o.quote_number
       FROM invoices i JOIN orders o ON o.id = i.order_id
       WHERE i.organization_id = ? ORDER BY i.created_at ASC`
    )
    .all(organizationId) as {
    invoice_number: string;
    created_at: string;
    void: number;
    order_id: number;
    customer_name: string | null;
    customer_address: string | null;
    customer_phone: string | null;
    email: string | null;
    status: string;
    delivery_fee_cents: number;
    service_charge_cents: number;
    discount_cents: number;
    discount_code: string | null;
    quote_number: string | null;
  }[];

  const header = [
    'Invoice Number', 'Invoice Date', 'Customer Name', 'Customer Address', 'Customer Phone', 'Customer Email',
    'Status', 'PO/Reference Number', 'Item Name', 'Quantity', 'Item Price', 'Item Total', 'Currency', 'Notes',
  ];
  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csvRows: string[] = [header.join(',')];

  for (const inv of invoices) {
    if (inv.void) continue; // nothing to book for a voided invoice
    const items = db
      .prepare(`SELECT description, quantity, price_cents FROM order_items WHERE order_id = ?`)
      .all(inv.order_id) as { description: string; quantity: number; price_cents: number }[];

    const lines: { name: string; qty: number; priceCents: number }[] = items.map((it) => ({
      name: it.description,
      qty: it.quantity,
      priceCents: it.price_cents,
    }));
    if (inv.service_charge_cents > 0) {
      lines.push({ name: 'Pitch-side service charge', qty: 1, priceCents: inv.service_charge_cents });
    }
    if (inv.delivery_fee_cents > 0) {
      lines.push({ name: 'Delivery', qty: 1, priceCents: inv.delivery_fee_cents });
    }
    if (inv.discount_cents > 0) {
      lines.push({
        name: inv.discount_code ? `Discount (${inv.discount_code})` : 'Discount',
        qty: 1,
        priceCents: -inv.discount_cents,
      });
    }

    const statusLabel = inv.status === 'paid' ? 'Paid' : 'Due';
    for (const line of lines) {
      csvRows.push(
        [
          esc(inv.invoice_number),
          esc(inv.created_at.slice(0, 10)),
          esc(inv.customer_name || ''),
          esc(inv.customer_address || ''),
          esc(inv.customer_phone || ''),
          esc(inv.email || ''),
          esc(statusLabel),
          esc(inv.quote_number || ''),
          esc(line.name),
          esc(line.qty),
          esc((line.priceCents / 100).toFixed(2)),
          esc(((line.qty * line.priceCents) / 100).toFixed(2)),
          esc('AED'),
          esc(''),
        ].join(',')
      );
    }
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="invoices-export-${new Date().toISOString().slice(0, 10)}.csv"`
  );
  res.send(csvRows.join('\n'));
});

// --- Taurus monthly commission report (Phase E) -----------------------------
// finance/taurus-monthly-reports.md: commission = 20% of completed product
// sales at list price (2.2), "earned in the month payment is received" --
// so this groups by paid_at, not order/created date, and only ever counts
// status='paid' orders whose invoice (if any) isn't voided.
//
// Two commission treatments (2.3/2.4, and the Exiles exception in 2.3):
//  - No discount, or a polaris_discretionary one (e.g. EMIL15): Taurus still
//    gets its full 80% of list price -- the discount comes entirely out of
//    Polaris's own 20% cut, never out of Taurus's share. Standard box-of-6/
//    bulk-box list pricing was never a "discount" in this app's data at all
//    (it's just the per-pack list price), so rule 2.4 ("box discounts don't
//    reduce commission") falls out automatically rather than needing
//    special-casing.
//  - taurus_approved (e.g. the Exiles AED 12.61, approved during Taurus's
//    visit): Taurus bears its proportional share too -- commission is 20% of
//    the NET amount actually collected (list minus the discount).
// Either way, taurusShareCents is the complement of commissionCents against
// the commission base, not independently rounded, so the two always sum
// exactly with no rounding gap.
//
// Deliberately excluded from every figure here, per the agreement:
//  - service_charge_cents (the 10% pitch-side charge) -- entirely Polaris's,
//    and the agreement says not to even mention it in a Taurus report, so
//    it's left out of every total below, not just zeroed.
//  - delivery_fee_cents is not part of the commission base (it's not product
//    sales) but IS still money owed to Polaris on top of commission (the
//    agreement: delivery charges are "allocated to Polaris... to cover
//    deliveries"), broken out as its own total -- matches how the real
//    reports add it on ("Commission 586.08 + delivery 65 = 651.08 to
//    Polaris").
//
// What this does NOT compute, because none of it lives in this app's data:
// prior-month carryover/over-draw, Taurus-approved expenses (freight,
// customs, PayPal/Shopify/SWIFT fees), actual bank transfers already made,
// or training/service sales (no training product exists in this catalog).
// Those still need the same manual reconciliation as before -- this is the
// derivable "sales" half of the report, ready to paste into the rest of it.
function computeCommission(
  subtotalCents: number,
  discountCents: number,
  discountSource: string | null
): { commissionCents: number; taurusShareCents: number } {
  if (discountCents > 0 && discountSource === 'taurus_approved') {
    const netCents = subtotalCents - discountCents;
    const commissionCents = Math.round(netCents * 0.2);
    return { commissionCents, taurusShareCents: netCents - commissionCents };
  }
  const taurusShareCents = Math.round(subtotalCents * 0.8);
  const commissionCents = subtotalCents - taurusShareCents - discountCents;
  return { commissionCents, taurusShareCents };
}

function monthBounds(year: number, month: number): { start: string; end: string } | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  // `month` is 1-indexed (Jan=1); JS Date's month argument is 0-indexed, so
  // passing it directly (unadjusted) lands on the 1st of the *next* month --
  // exactly the exclusive upper bound this needs.
  const end = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  return { start, end };
}

type CommissionOrderRow = {
  id: number;
  invoice_number: string | null;
  paid_at: string;
  customer_name: string | null;
  payment_method: string;
  channel: string | null;
  quote_number: string | null;
  subtotal_cents: number;
  discount_cents: number;
  discount_code: string | null;
  discount_source: string | null;
  delivery_fee_cents: number;
  total_cents: number;
};

function loadCommissionOrders(year: number, month: number): CommissionOrderRow[] | { error: string } {
  const bounds = monthBounds(year, month);
  if (!bounds) return { error: 'year and month (1-12) query params are required' };
  return db
    .prepare(
      `SELECT o.id, i.invoice_number, o.paid_at, o.customer_name, o.payment_method, o.channel,
              o.quote_number, o.subtotal_cents, o.discount_cents, o.discount_code, o.discount_source,
              o.delivery_fee_cents, o.total_cents
       FROM orders o
       LEFT JOIN invoices i ON i.order_id = o.id
       WHERE o.organization_id = ? AND o.status = 'paid'
         AND o.paid_at >= ? AND o.paid_at < ?
         AND (i.void IS NULL OR i.void = 0)
       ORDER BY o.paid_at ASC`
    )
    .all(organizationId, bounds.start, bounds.end) as CommissionOrderRow[];
}

app.get('/api/reports/taurus-commission', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const year = Number(req.query.year);
  const month = Number(req.query.month);
  const orders = loadCommissionOrders(year, month);
  if ('error' in orders) return res.status(400).json(orders);

  let subtotalCents = 0;
  let discountTaurusApprovedCents = 0;
  let discountPolarisDiscretionaryCents = 0;
  let commissionCents = 0;
  let taurusShareCents = 0;
  let deliveryFeeCents = 0;
  let cashCollectedCents = 0;

  const orderRows = orders.map((o) => {
    const { commissionCents: oc, taurusShareCents: ts } = computeCommission(
      o.subtotal_cents,
      o.discount_cents,
      o.discount_source
    );
    subtotalCents += o.subtotal_cents;
    if (o.discount_cents > 0) {
      if (o.discount_source === 'taurus_approved') discountTaurusApprovedCents += o.discount_cents;
      else discountPolarisDiscretionaryCents += o.discount_cents;
    }
    commissionCents += oc;
    taurusShareCents += ts;
    deliveryFeeCents += o.delivery_fee_cents;
    if (o.payment_method === 'cash') cashCollectedCents += o.total_cents;

    return {
      orderId: o.id,
      invoiceNumber: o.invoice_number,
      paidAt: o.paid_at,
      customerName: o.customer_name,
      paymentMethod: o.payment_method,
      channel: o.channel,
      quoteNumber: o.quote_number,
      subtotalCents: o.subtotal_cents,
      discountCents: o.discount_cents,
      discountCode: o.discount_code,
      discountSource: o.discount_source,
      deliveryFeeCents: o.delivery_fee_cents,
      commissionCents: oc,
      taurusShareCents: ts,
    };
  });

  res.json({
    period: `${year}-${String(month).padStart(2, '0')}`,
    orders: orderRows,
    totals: {
      orderCount: orderRows.length,
      subtotalCents,
      discountTaurusApprovedCents,
      discountPolarisDiscretionaryCents,
      commissionCents,
      taurusShareCents,
      deliveryFeeCents,
      cashCollectedCents,
      dueToPolarisCents: commissionCents + deliveryFeeCents - cashCollectedCents,
      dueToTaurusCents: taurusShareCents,
    },
    notes: [
      "dueToPolarisCents/dueToTaurusCents are this month's sales only -- they do NOT include prior-month carryover, Taurus-approved expenses (freight/customs/PayPal/Shopify/SWIFT fees), or bank transfers already made. Reconcile those by hand as before.",
      "The 10% pitch-side service charge is entirely Polaris's and is excluded from every figure here, per the agreement.",
      "cashCollectedCents is money already in Polaris's hands (not the bank account) -- it reduces what Polaris still needs to draw/transfer, same as the real reports.",
    ],
  });
});

app.get('/api/reports/taurus-commission.csv', (req, res) => {
  if (!requireAdminKey(req, res)) return;

  const year = Number(req.query.year);
  const month = Number(req.query.month);
  const orders = loadCommissionOrders(year, month);
  if ('error' in orders) return res.status(400).json(orders);

  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const money = (cents: number) => (cents / 100).toFixed(2);

  const header = [
    'Order ID', 'Invoice Number', 'Paid Date', 'Customer Name', 'Payment Method', 'Channel', 'Quote Number',
    'Subtotal (List Price)', 'Discount', 'Discount Source', 'Delivery Fee', 'Commission (Polaris)', 'Taurus Share',
  ];
  const rows = [header.join(',')];
  for (const o of orders) {
    const { commissionCents, taurusShareCents } = computeCommission(o.subtotal_cents, o.discount_cents, o.discount_source);
    rows.push(
      [
        esc(o.id),
        esc(o.invoice_number || ''),
        esc(o.paid_at.slice(0, 10)),
        esc(o.customer_name || ''),
        esc(o.payment_method),
        esc(o.channel || ''),
        esc(o.quote_number || ''),
        esc(money(o.subtotal_cents)),
        esc(money(o.discount_cents)),
        esc(o.discount_source || ''),
        esc(money(o.delivery_fee_cents)),
        esc(money(commissionCents)),
        esc(money(taurusShareCents)),
      ].join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="taurus-commission-${year}-${String(month).padStart(2, '0')}.csv"`
  );
  res.send(rows.join('\n'));
});

app.listen(PORT, () => {
  console.log(`Studs & Straps store listening on port ${PORT}`);
});
