import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';
import { stripe } from './stripe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DOMAIN = process.env.DOMAIN || `localhost:${PORT}`;
const PROTOCOL = process.env.NODE_ENV === 'production' ? 'https' : 'http';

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

    // Phase 2: this is a placeholder stock decrement. The real stock system
    // (sealed boxes vs. loose units, movement types) already runs outside
    // Shopify today — see the Architecture doc for how order events should
    // feed into it instead of this table.
    const items = db
      .prepare(
        `SELECT oi.variant_id, oi.quantity FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.stripe_session_id = ?`
      )
      .all(session.id) as { variant_id: number; quantity: number }[];

    const decrementStock = db.prepare(`UPDATE variants SET stock = MAX(0, stock - ?) WHERE id = ?`);
    for (const item of items) {
      decrementStock.run(item.quantity, item.variant_id);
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

  const variantStmt = db.prepare(`SELECT id, name, price_cents, stock FROM variants WHERE product_id = ?`);

  const withVariants = products.map((product) => ({
    ...product,
    variants: variantStmt.all(product.id),
  }));

  res.json(withVariants);
});

app.post('/api/checkout', async (req, res) => {
  const items = req.body?.items as { variantId: number; quantity: number }[] | undefined;
  if (!items || items.length === 0) {
    return res.status(400).json({ error: 'Cart is empty' });
  }

  const variantStmt = db.prepare(
    `SELECT v.id, v.name, v.price_cents, v.stock, p.name as product_name
     FROM variants v JOIN products p ON p.id = v.product_id
     WHERE v.id = ? AND p.organization_id = ?`
  );

  type LineItem = {
    price_data: {
      currency: string;
      unit_amount: number;
      product_data: { name: string };
    };
    quantity: number;
  };

  const lineItems: LineItem[] = [];
  let total = 0;

  for (const item of items) {
    const variant = variantStmt.get(item.variantId, organizationId) as
      | { id: number; name: string; price_cents: number; stock: number; product_name: string }
      | undefined;
    if (!variant) {
      return res.status(400).json({ error: `Unknown item ${item.variantId}` });
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      return res.status(400).json({ error: 'Quantity must be at least 1' });
    }
    total += variant.price_cents * item.quantity;
    lineItems.push({
      price_data: {
        currency: 'aed',
        unit_amount: variant.price_cents,
        product_data: { name: `${variant.product_name} — ${variant.name}` },
      },
      quantity: item.quantity,
    });
  }

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: lineItems,
    success_url: `${PROTOCOL}://${DOMAIN}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PROTOCOL}://${DOMAIN}/cancel.html`,
  });

  const { lastInsertRowid: orderId } = db
    .prepare(`INSERT INTO orders (organization_id, stripe_session_id, status, total_cents) VALUES (?, ?, 'pending', ?)`)
    .run(organizationId, session.id, total);

  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, variant_id, quantity, price_cents) VALUES (?, ?, ?, ?)`
  );
  for (const item of items) {
    const variant = variantStmt.get(item.variantId, organizationId) as { price_cents: number };
    insertItem.run(orderId, item.variantId, item.quantity, variant.price_cents);
  }

  res.json({ url: session.url });
});

app.listen(PORT, () => {
  console.log(`Studs & Straps store listening on port ${PORT}`);
});
