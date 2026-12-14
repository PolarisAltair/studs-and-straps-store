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
#
# Dead-man's-switch (Phase I): if BACKUP_HEALTHCHECK_URL is set (a check URL
# from healthchecks.io or similar), this pings it after every run -- the
# plain URL on success, "$URL/fail" if the backup itself failed. That's what
# actually catches "the cron job stopped running" or "the backup silently
# started failing every night" -- backup.log only helps if someone's looking
# at it, and nobody looks at a log on a server that's otherwise fine. Left
# unset, this is a no-op: backups still run and log exactly as before.
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups

# Pick up BACKUP_HEALTHCHECK_URL (and nothing else) from the same .env the
# app container already uses, so there's one config file, not two -- this
# script runs directly on the host, so it doesn't inherit the container's
# env_file automatically the way `docker compose` does.
if [ -f .env ]; then
  BACKUP_HEALTHCHECK_URL="$(grep -m1 '^BACKUP_HEALTHCHECK_URL=' .env | cut -d= -f2- || true)"
fi

BACKUP_OK=1
{
  echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  docker compose exec -T app npm run backup-db
} >> backups/backup.log 2>&1 || BACKUP_OK=0

# Keep the log itself from growing forever -- last ~500 lines is plenty.
tail -n 500 backups/backup.log > backups/backup.log.tmp && mv backups/backup.log.tmp backups/backup.log

if [ -n "${BACKUP_HEALTHCHECK_URL:-}" ]; then
  if [ "$BACKUP_OK" = "1" ]; then
    curl -fsS -m 10 --retry 3 -o /dev/null "$BACKUP_HEALTHCHECK_URL" || true
  else
    curl -fsS -m 10 --retry 3 -o /dev/null "$BACKUP_HEALTHCHECK_URL/fail" || true
  fi
fi

# Preserve the backup's own exit status, not the (best-effort) ping's.
[ "$BACKUP_OK" = "1" ]
