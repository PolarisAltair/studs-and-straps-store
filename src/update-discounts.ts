import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getOrCreateOrganization } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ORG_SLUG = process.env.ORG_SLUG || 'studsandstraps';
const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const organizationId = getOrCreateOrganization(ORG_SLUG, ORG_NAME);

// src/discount-codes.json: an array of { code, kind, value, taurus_approved }
// (plus a free-text `note`, ignored here -- it's for whoever reads the file).
// `kind` is 'percent' | 'fixed_cents' | 'free_delivery'. Upserts by code, so
// it's safe to re-run after editing the file; it never touches used_count
// (re-running doesn't reset usage tracking).
type CodeDef = {
  code: string;
  kind: 'percent' | 'fixed_cents' | 'free_delivery';
  value: number;
  taurus_approved: boolean;
  max_uses?: number | null;
  expires_at?: string | null;
};

const codes: CodeDef[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'discount-codes.json'), 'utf-8')
);

const upsert = db.prepare(
  `INSERT INTO discount_codes (organization_id, code, kind, value, taurus_approved, max_uses, expires_at, active)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1)
   ON CONFLICT(organization_id, code) DO UPDATE SET
     kind = excluded.kind,
     value = excluded.value,
     taurus_approved = excluded.taurus_approved,
     max_uses = excluded.max_uses,
     expires_at = excluded.expires_at,
     active = 1`
);

for (const c of codes) {
  upsert.run(
    organizationId,
    c.code,
    c.kind,
    c.value,
    c.taurus_approved ? 1 : 0,
    c.max_uses ?? null,
    c.expires_at ?? null
  );
}

console.log(`Upserted ${codes.length} discount code(s).`);
