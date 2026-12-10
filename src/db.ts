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
  stock INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  stripe_session_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  email TEXT,
  total_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  quantity INTEGER NOT NULL,
  price_cents INTEGER NOT NULL
);
`);

export function getOrCreateOrganization(slug: string, name: string): number {
  db.prepare(`INSERT OR IGNORE INTO organizations (slug, name) VALUES (?, ?)`).run(slug, name);
  const row = db.prepare(`SELECT id FROM organizations WHERE slug = ?`).get(slug) as { id: number };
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
