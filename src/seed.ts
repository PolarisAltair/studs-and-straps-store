import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

const insertProduct = db.prepare(
  `INSERT OR IGNORE INTO products (organization_id, slug, name, description, image_url) VALUES (?, ?, ?, ?, ?)`
);
const updateProduct = db.prepare(
  `UPDATE products SET name = ?, description = ?, image_url = ? WHERE organization_id = ? AND slug = ?`
);
const getProductId = db.prepare(`SELECT id FROM products WHERE organization_id = ? AND slug = ?`);
const insertVariant = db.prepare(
  `INSERT INTO variants (product_id, name, price_cents, stock) VALUES (?, ?, ?, ?)`
);
const countVariants = db.prepare(`SELECT COUNT(*) as n FROM variants WHERE product_id = ?`);

type SeedVariant = { name: string; price_cents: number; stock: number };
type SeedProduct = {
  slug: string;
  name: string;
  description: string;
  image_url: string | null;
  variants: SeedVariant[];
};

function seedProduct(p: SeedProduct) {
  insertProduct.run(organizationId, p.slug, p.name, p.description, p.image_url);
  // Keep name/description/image in sync on re-seed (e.g. after a catalogue refresh),
  // without touching variants/stock for products that already have them.
  updateProduct.run(p.name, p.description, p.image_url, organizationId, p.slug);

  const product = getProductId.get(organizationId, p.slug) as { id: number };
  const existing = (countVariants.get(product.id) as { n: number }).n;
  if (existing === 0) {
    for (const variant of p.variants) {
      insertVariant.run(product.id, variant.name, variant.price_cents, variant.stock);
    }
  }
}

// Real catalogue, built from the Shopify product export (Dec 2026). Excludes:
//  - draft/unpublished Shopify products (the First Aid / medics-order-form
//    range, which isn't live yet — see the Shopify export for that range
//    when the medics order form (Phase 3) is built)
//  - the two "Hidden" pseudo-products (pitch-side service charge, medics
//    delivery fee) — these are Shopify line-item add-ons with no checkout
//    flow to attach to yet, also Phase 3
//
// Stock note: Shopify's own inventory tracking was switched off for every
// product in the export (Variant Inventory Tracker was blank throughout),
// so there were no real stock quantities to import. Every variant below
// seeds with a placeholder stock of 100 — checkout doesn't check stock
// today, so this doesn't block anything, but real levels still need to
// come from the external stock-tracking system (see README/Architecture
// notes on wiring order events into that system).
const catalogue: SeedProduct[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'catalogue.json'), 'utf-8')
);

for (const product of catalogue) {
  seedProduct(product);
}

// One-time cleanup: the very first placeholder product used to test
// checkout end to end before the real catalogue existed. Deactivate
// rather than delete it, so it still resolves correctly for any order
// placed against it during early testing.
const deactivatePlaceholder = db.prepare(
  `UPDATE products SET active = 0 WHERE organization_id = ? AND slug = 'taurus-tape-roll'`
);
const { changes } = deactivatePlaceholder.run(organizationId);
if (changes > 0) {
  console.log('Deactivated the old taurus-tape-roll placeholder product.');
}

console.log(`Seeded ${catalogue.length} products from catalogue.json.`);
