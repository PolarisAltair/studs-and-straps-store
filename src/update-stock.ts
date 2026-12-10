import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

// src/stock-levels.json: { [productSlug]: { [variantName]: stock } }.
//
// Built from the real "Studs & Straps Stock" sheet (shelf counts, synced
// manually for now — see the note below on how this is derived). Shopify
// tracks one physical on-hand count per base variant (colour/size), shared
// across every sellable pack size for that variant — selling a box and a
// single roll both draw from the same pile of rolls. This store's schema
// doesn't yet model a shared pool: each sellable SKU (Single Roll, Box of
// 6, Box of 24, ...) has its own independent `stock` column. So each SKU's
// stock here is `floor(on_hand / pack size)` — "how many of this exact
// pack could be sold right now, if this were the only pack size being
// sold." That's an honest snapshot, but it does NOT prevent overselling
// once real orders start flowing: selling a Box of 6 won't decrement the
// Single Roll SKU's count, even though they're drawing from the same
// rolls. Treat this as a stand-in until stock tracking is properly wired
// into order fulfillment (the Phase 2 stock-system integration).
//
// Re-run `npm run update-stock` whenever the stock sheet changes — it's
// safe to re-run any time, and only touches `stock`, never price/name/
// description/image.
type StockLevels = Record<string, Record<string, number>>;

const levels: StockLevels = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'stock-levels.json'), 'utf-8')
);

const getProductId = db.prepare(`SELECT id FROM products WHERE organization_id = ? AND slug = ?`);
const updateStock = db.prepare(`UPDATE variants SET stock = ? WHERE product_id = ? AND name = ?`);

let updated = 0;
let missingProducts = 0;
let missingVariants = 0;

for (const [slug, variants] of Object.entries(levels)) {
  const product = getProductId.get(organizationId, slug) as { id: number } | undefined;
  if (!product) {
    console.warn(`Skipped ${slug}: no such product in this deployment.`);
    missingProducts++;
    continue;
  }
  for (const [variantName, stock] of Object.entries(variants)) {
    const { changes } = updateStock.run(stock, product.id, variantName);
    if (changes === 0) {
      console.warn(`  No variant named "${variantName}" on ${slug} — stock not updated.`);
      missingVariants++;
    } else {
      updated++;
    }
  }
}

console.log(
  `Updated stock for ${updated} variants.` +
    (missingProducts ? ` ${missingProducts} product(s) not found.` : '') +
    (missingVariants ? ` ${missingVariants} variant(s) not found.` : '')
);
