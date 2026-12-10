import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization, findActiveDiscountCode, recordDiscountCodeUse } from './db.js';
import { stripe } from './stripe.js';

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
// own `stock` column.
function decrementStockForOrder(orderId: number): void {
  const items = db
    .prepare(
      `SELECT variant_id, quantity, v.pool_id, v.pack_size
       FROM order_items oi
       JOIN variants v ON v.id = oi.variant_id
       WHERE oi.order_id = ?`
    )
    .all(orderId) as { variant_id: number; quantity: number; pool_id: number | null; pack_size: number }[];

  for (const item of items) {
    if (item.pool_id != null) {
      decrementPoolStmt.run(item.quantity * item.pack_size, item.pool_id);
    } else {
      decrementVariantStockStmt.run(item.quantity, item.variant_id);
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
      `UPDATE orders SET status = 'paid', email = COALESCE(?, email) WHERE stripe_session_id = ?`
    ).run(session.customer_details?.email ?? null, session.id);

    const order = db
      .prepare(`SELECT id, discount_code FROM orders WHERE stripe_session_id = ?`)
      .get(session.id) as { id: number; discount_code: string | null } | undefined;

    if (order) {
      decrementStockForOrder(order.id);
      if (order.discount_code) {
        const code = findActiveDiscountCode(organizationId, order.discount_code);
        // findActiveDiscountCode also checks max_uses/expiry — a code used
        // right at its limit might no longer come back "active" here, but
        // the use already happened, so look it up loosely for counting.
        if (code) recordDiscountCodeUse(code.id);
      }
    }
  }

  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/products', (_req, res) => {
  const products = db
    .prepare(`SELECT id, slug, name, description, image_url FROM products WHERE organization_id = ? AND active = 1`)
    .all(organizationId) as {
    id: number;
    slug: string;
    name: string;
    description: string | null;
    image_url: string | null;
  }[];

  const productVariantStmt = db.prepare(
    `SELECT v.id, v.name, v.price_cents,
       CASE WHEN v.pool_id IS NOT NULL THEN sp.on_hand / v.pack_size ELSE v.stock END AS stock
     FROM variants v LEFT JOIN stock_pools sp ON sp.id = v.pool_id
     WHERE v.product_id = ?`
  );

  const withVariants = products.map((product) => ({
    ...product,
    variants: productVariantStmt.all(product.id),
  }));

  res.json(withVariants);
});

app.post('/api/checkout', async (req, res) => {
  const validated = loadAndValidateItems(req.body?.items);
  if ('error' in validated) {
    return res.status(400).json({ error: validated.error });
  }
  const { lines, subtotalCents } = validated;

  const discount = resolveDiscount(
    subtotalCents,
    Number(req.body?.deliveryFeeCents) || 0,
    req.body?.discountCode
  );
  if ('error' in discount) {
    return res.status(400).json({ error: discount.error });
  }

  const totalCents = Math.max(0, subtotalCents - discount.discountCents + discount.deliveryFeeCents);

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
  if (discount.deliveryFeeCents > 0) {
    stripeLineItems.push({
      price_data: { currency: 'aed', unit_amount: discount.deliveryFeeCents, product_data: { name: 'Delivery' } },
      quantity: 1,
    });
  }

  // Stripe Checkout line items can't have a negative amount, so a discount
  // is applied as a one-off coupon rather than adjusting line prices — this
  // keeps what Stripe actually charges in exact sync with totalCents.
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
    success_url: `${PROTOCOL}://${DOMAIN}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PROTOCOL}://${DOMAIN}/cancel.html`,
  });

  const { lastInsertRowid: orderId } = db
    .prepare(
      `INSERT INTO orders
         (organization_id, stripe_session_id, status, payment_method,
          subtotal_cents, discount_cents, discount_code, discount_source,
          delivery_fee_cents, total_cents)
       VALUES (?, ?, 'pending', 'card', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      organizationId,
      session.id,
      subtotalCents,
      discount.discountCents,
      discount.discountCode,
      discount.discountSource,
      discount.deliveryFeeCents,
      totalCents
    );

  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, variant_id, quantity, price_cents) VALUES (?, ?, ?, ?)`
  );
  for (const line of lines) {
    insertItem.run(orderId, line.variantId, line.quantity, line.priceCents);
  }

  res.json({ url: session.url });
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

  const { lastInsertRowid: orderId } = db
    .prepare(
      `INSERT INTO orders
         (organization_id, status, email, payment_method, subtotal_cents,
          discount_cents, discount_code, discount_source, delivery_fee_cents,
          total_cents, notes)
       VALUES (?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      notes
    );

  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, variant_id, quantity, price_cents) VALUES (?, ?, ?, ?)`
  );
  for (const line of lines) {
    insertItem.run(orderId, line.variantId, line.quantity, line.priceCents);
  }

  decrementStockForOrder(Number(orderId));
  if (discount.codeId != null) {
    recordDiscountCodeUse(discount.codeId);
  }

  res.json({ orderId, subtotalCents, discountCents: discount.discountCents, deliveryFeeCents: discount.deliveryFeeCents, totalCents });
});

app.listen(PORT, () => {
  console.log(`Studs & Straps store listening on port ${PORT}`);
});
