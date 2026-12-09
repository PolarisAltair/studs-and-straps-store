import 'dotenv/config';
import { db } from './db.js';

const insertProduct = db.prepare(
  `INSERT OR IGNORE INTO products (slug, name, description, image_url) VALUES (?, ?, ?, ?)`
);
const getProductId = db.prepare(`SELECT id FROM products WHERE slug = ?`);
const insertVariant = db.prepare(
  `INSERT INTO variants (product_id, name, price_cents, stock) VALUES (?, ?, ?, ?)`
);
const countVariants = db.prepare(`SELECT COUNT(*) as n FROM variants WHERE product_id = ?`);

function seedProduct(
  slug: string,
  name: string,
  description: string,
  variants: [name: string, priceCents: number, stock: number][]
) {
  insertProduct.run(slug, name, description, null);
  const product = getProductId.get(slug) as { id: number };
  const existing = (countVariants.get(product.id) as { n: number }).n;
  if (existing === 0) {
    for (const [variantName, priceCents, stock] of variants) {
      insertVariant.run(product.id, variantName, priceCents, stock);
    }
  }
}

// Placeholder catalogue so there's something to click through and buy.
// Replace with the real product list before this goes live — see README.
seedProduct(
  'taurus-tape-roll',
  'Taurus Tape — Rigid Strapping Tape',
  'Placeholder product for testing checkout end to end. Replace with the real Taurus Tape catalogue before launch.',
  [
    ['38mm x 10m', 2900, 50],
    ['50mm x 10m', 3500, 50],
  ]
);

console.log('Seeded sample products — replace these before going live (see README).');
