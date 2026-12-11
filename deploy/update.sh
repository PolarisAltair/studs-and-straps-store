#!/usr/bin/env bash
# After pulling a new version of the project onto the server:
#   sudo bash deploy/update.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# `docker compose up -d` recreates the container by renaming the old one to
# a temporary "<hash>_studsandstraps-app" name, starting the new one under
# the real name, then removing the old one. If that gets interrupted partway
# (a previous update killed/failed mid-deploy), the renamed container is
# left behind and every later deploy fails with "container name already in
# use" -- even though `docker ps` only ever shows the one you'd expect,
# since the stuck one is usually stopped/exited. This has now happened on
# three separate deploys, each needing a manual `docker rm -f <id>` --
# so instead of relying on spotting and removing it by hand each time,
# force-remove anything matching the container's name (exact or
# temp-renamed) before trying to (re)create it. `--filter name=` does a
# substring match, so this catches both forms; `|| true` keeps this a no-op
# when there's nothing to clean up.
docker ps -aq --filter "name=studsandstraps-app" | xargs -r docker rm -f || true

docker compose up -d --build
docker compose ps
