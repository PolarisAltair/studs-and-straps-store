import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { db } from './db.js';

// Nightly DB backup (Phase I). Run manually with `npm run backup-db`, or on
// a schedule via `deploy/backup.sh` + a server crontab entry (see README).
//
// Uses better-sqlite3's built-in `.backup()` — SQLite's own online backup
// API — rather than copying the .db file directly. The store runs in WAL
// mode (see src/db.ts), so a plain `cp` of data/store.db can miss
// not-yet-checkpointed writes sitting in the -wal file; `.backup()` reads a
// consistent snapshot through SQLite itself and is safe to run against the
// live database while it's serving traffic.
//
// Output: backups/store-<timestamp>.db.gz, one per run. Anything older than
// BACKUP_RETENTION_DAYS (default 14) is pruned after each successful run,
// so this is safe to leave running nightly indefinitely without the
// backups directory growing without bound.

const BACKUP_DIR = process.env.BACKUP_DIR || 'backups';
const RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS || 14);

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

async function main() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const rawPath = path.join(BACKUP_DIR, `.store-${timestamp()}.db.tmp`);
  const finalPath = path.join(BACKUP_DIR, `store-${timestamp()}.db.gz`);

  await db.backup(rawPath);

  await new Promise<void>((resolve, reject) => {
    const src = fs.createReadStream(rawPath);
    const dest = fs.createWriteStream(finalPath);
    const gzip = zlib.createGzip();
    src.pipe(gzip).pipe(dest);
    dest.on('finish', () => resolve());
    dest.on('error', reject);
    src.on('error', reject);
    gzip.on('error', reject);
  });

  fs.rmSync(rawPath, { force: true });

  const { size } = fs.statSync(finalPath);
  console.log(`[backup-db] wrote ${finalPath} (${(size / 1024).toFixed(1)} KB)`);

  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let pruned = 0;
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    if (!name.startsWith('store-') || !name.endsWith('.db.gz')) continue;
    const filePath = path.join(BACKUP_DIR, name);
    if (fs.statSync(filePath).mtimeMs < cutoff) {
      fs.rmSync(filePath);
      pruned++;
    }
  }
  const remaining = fs
    .readdirSync(BACKUP_DIR)
    .filter((n) => n.startsWith('store-') && n.endsWith('.db.gz')).length;
  console.log(
    `[backup-db] retention ${RETENTION_DAYS}d: pruned ${pruned}, ${remaining} backup(s) kept`
  );

  db.close();
}

main().catch((err) => {
  console.error('[backup-db] failed:', err);
  db.close();
  process.exit(1);
});
