import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization, getOrCreateStockPool } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

// src/stock-pools.json: { [productSlug]: Pool[] }, where each Pool is
//   { label, on_hand, unit, packs: { [variantName]: packSize } }
//
// Built from the real "Studs & Straps Stock" sheet. Shopify/the shelf
// tracks one physical on-hand count per base variant (colour/size) —
// `on_hand` here — shared across every pack size sold from it (selling a
// box of 6 and a single roll both draw from the same pile of rolls).
// `packs` lists every sellable SKU drawn from that pool, and how many
// physical units (rolls/pairs/each) each one consumes.
//
// This upserts one stock_pools row per pool and links each matching
// variant to it with the right pack_size. Available stock for a pooled
// variant is then always computed as floor(on_hand / pack_size) — see
// server.ts — not stored redundantly, so there's nothing here that can
// drift out of sync with on_hand.
//
// Safe to re-run any time the stock sheet changes: it only touches
// stock_pools.on_hand and variants.pool_id/pack_size, never price, name,
// description or image. A product/variant with no pool (e.g. the custom
// logo-print tape, made to order rather than held in stock) is untouched
// and keeps using its plain `stock` column as a fallback.
type Pool = { label: string; on_hand: number; unit: string; packs: Record<string, number> };
type PoolsBySlug = Record<string, Pool[]>;

const poolsBySlug: PoolsBySlug = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'stock-pools.json'), 'utf-8')
);

const getProductId = db.prepare(`SELECT id FROM products WHERE organization_id = ? AND slug = ?`);
const setPoolOnHand = db.prepare(`UPDATE stock_pools SET on_hand = ? WHERE id = ?`);
const linkVariant = db.prepare(
  `UPDATE variants SET pool_id = ?, pack_size = ? WHERE product_id = ? AND name = ?`
);

let poolsUpdated = 0;
let variantsLinked = 0;
let missingProducts = 0;
let missingVariants = 0;

for (const [slug, pools] of Object.entries(poolsBySlug)) {
  const product = getProductId.get(organizationId, slug) as { id: number } | undefined;
  if (!product) {
    console.warn(`Skipped ${slug}: no such product in this deployment.`);
    missingProducts++;
    continue;
  }
  for (const pool of pools) {
    const poolId = getOrCreateStockPool(product.id, pool.label, pool.unit);
    setPoolOnHand.run(pool.on_hand, poolId);
    poolsUpdated++;
    for (const [variantName, packSize] of Object.entries(pool.packs)) {
      const { changes } = linkVariant.run(poolId, packSize, product.id, variantName);
      if (changes === 0) {
        console.warn(`  No variant named "${variantName}" on ${slug} — not linked to a pool.`);
        missingVariants++;
      } else {
        variantsLinked++;
      }
    }
  }
}

console.log(
  `Updated ${poolsUpdated} stock pools, linked ${variantsLinked} variants.` +
    (missingProducts ? ` ${missingProducts} product(s) not found.` : '') +
    (missingVariants ? ` ${missingVariants} variant(s) not found.` : '')
);
