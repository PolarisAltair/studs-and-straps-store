#!/usr/bin/env bash
# Nightly DB backup, meant to be run by cron on the server (not during an
# interactive update). Add a line like this to root's crontab (`sudo crontab -e`):
#
#   0 2 * * * /path/to/studs-and-straps-store/deploy/backup.sh
#
# (replace /path/to/... with wherever the repo actually lives on the server,
# e.g. /home/ubuntu/studs-and-straps-store)
#
# Runs `npm run backup-db` inside the already-running app container --
# better-sqlite3's online backup API needs the live database connection,
# not a cold copy of the .db file -- and appends output to backups/backup.log
# so failures show up without needing to watch cron's own mail.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
{
  echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  docker compose exec -T app npm run backup-db
} >> backups/backup.log 2>&1

# Keep the log itself from growing forever -- last ~500 lines is plenty.
tail -n 500 backups/backup.log > backups/backup.log.tmp && mv backups/backup.log.tmp backups/backup.log
