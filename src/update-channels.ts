import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

// src/channels.json: { [productSlug]: { [variantName]: channelTag[] } } --
// see that file's own "_comment" field for the full explanation. This is the
// Phase D equivalent of update-stock.ts: a config file Emil edits by hand
// (or regenerates) whenever stock/the curated lists change, applied here to
// the live variants.channels column.
//
// Every variant NOT named in here for a given tag is simply untagged for it
// -- that's what makes the pitch-side/medics pages "auto-updating": a line
// that sells out or gets dropped from this file disappears from the page on
// the next run of this script, with no HTML to edit (inventory/stock-
// system.md rule 10). "pitch_side_order_in" is never set here at all -- it's
// computed at request time in server.ts as every active product except
// Custom Logo Print, minus whatever carries pitch_side_in_stock.
//
// Safe to re-run any time the curated lists change: it only ever replaces
// the full channels value for variants named here, and clears channels for
// every other variant on the same product (so removing a line from this
// file is enough to un-tag it) -- it never touches price, stock, name,
// description or pooling.
type ChannelsBySlug = Record<string, Record<string, string[]>>;

const raw: ChannelsBySlug = JSON.parse(fs.readFileSync(path.join(__dirname, 'channels.json'), 'utf-8'));

const getProductId = db.prepare(`SELECT id FROM products WHERE organization_id = ? AND slug = ?`);
const clearChannels = db.prepare(`UPDATE variants SET channels = NULL WHERE product_id = ?`);
const setChannels = db.prepare(`UPDATE variants SET channels = ? WHERE product_id = ? AND name = ?`);

let productsUpdated = 0;
let variantsTagged = 0;
let missingProducts = 0;
let missingVariants = 0;

for (const [slug, variantTags] of Object.entries(raw)) {
  if (slug.startsWith('_')) continue; // "_comment" and any future metadata keys

  const product = getProductId.get(organizationId, slug) as { id: number } | undefined;
  if (!product) {
    console.warn(`Skipped ${slug}: no such product in this deployment.`);
    missingProducts++;
    continue;
  }

  // Start clean: a variant dropped from this file (sold out, discontinued
  // from a form) loses every tag it previously had, not just the ones still
  // listed for other variants of the same product.
  clearChannels.run(product.id);
  productsUpdated++;

  for (const [variantName, tags] of Object.entries(variantTags)) {
    const { changes } = setChannels.run(tags.join(','), product.id, variantName);
    if (changes === 0) {
      console.warn(`  No variant named "${variantName}" on ${slug} -- not tagged.`);
      missingVariants++;
    } else {
      variantsTagged++;
    }
  }
}

console.log(
  `Updated ${productsUpdated} product(s), tagged ${variantsTagged} variant(s).` +
    (missingProducts ? ` ${missingProducts} product(s) not found.` : '') +
    (missingVariants ? ` ${missingVariants} variant(s) not found.` : '')
);

// Sanity check: list every variant that ended up with no channels at all --
// not an error (most variants aren't curated for either form), just useful
// to eyeball after an edit.
const untagged = db
  .prepare(
    `SELECT p.slug, v.name FROM variants v
     JOIN products p ON p.id = v.product_id
     WHERE p.organization_id = ? AND v.channels IS NULL
     ORDER BY p.slug, v.name`
  )
  .all(organizationId) as { slug: string; name: string }[];
console.log(`${untagged.length} variant(s) currently have no channel tag (will show on "Order in" unless excluded by product slug).`);
