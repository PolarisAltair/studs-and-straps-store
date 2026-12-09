#!/usr/bin/env bash
# After pulling a new version of the project onto the server:
#   sudo bash deploy/update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose up -d --build
docker compose ps
