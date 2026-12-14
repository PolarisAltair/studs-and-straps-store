import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

// src/categories.json: { [productSlug]: categoryName } -- see that file's own
// "_comment" for the full explanation. Same pattern as update-channels.ts:
// a config file Emil edits by hand, applied here to the live
// products.category column. Safe to re-run any time the mapping changes --
// it only ever touches products.category, never price, name, description,
// image or active.
type CategoriesBySlug = Record<string, string>;

const raw: CategoriesBySlug = JSON.parse(fs.readFileSync(path.join(__dirname, 'categories.json'), 'utf-8'));

const setCategory = db.prepare(`UPDATE products SET category = ? WHERE organization_id = ? AND slug = ?`);
const activeProducts = db
  .prepare(`SELECT slug, name FROM products WHERE organization_id = ? AND active = 1`)
  .all(organizationId) as { slug: string; name: string }[];

let updated = 0;
let missingProducts = 0;

for (const [slug, category] of Object.entries(raw)) {
  if (slug.startsWith('_')) continue; // "_comment" and any future metadata keys

  const { changes } = setCategory.run(category, organizationId, slug);
  if (changes === 0) {
    console.warn(`Skipped ${slug}: no such product in this deployment.`);
    missingProducts++;
  } else {
    updated++;
  }
}

console.log(`Updated ${updated} product(s).` + (missingProducts ? ` ${missingProducts} not found.` : ''));

// Sanity check, same spirit as update-channels.ts's: an active product this
// file doesn't mention shows under "Other" on the live store rather than
// vanishing, but it's worth flagging here so it doesn't go unnoticed.
const uncategorizedSlugs = new Set(Object.keys(raw));
const uncovered = activeProducts.filter((p) => !uncategorizedSlugs.has(p.slug));
if (uncovered.length) {
  console.log(
    `\n${uncovered.length} active product(s) not in categories.json (will show under "Other"):`
  );
  for (const p of uncovered) console.log(`  ${p.slug} (${p.name})`);
}
