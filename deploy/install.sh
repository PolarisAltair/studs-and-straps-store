#!/usr/bin/env bash
# First-time setup on the server. Run from the project folder:
#   sudo bash deploy/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker…"
  apt-get update -y
  apt-get install -y docker.io openssl
  systemctl enable --now docker
fi
if ! docker compose version >/dev/null 2>&1; then
  apt-get install -y docker-compose-v2 2>/dev/null || apt-get install -y docker-compose-plugin 2>/dev/null || {
    ARCH=$(uname -m); [ "$ARCH" = "arm64" ] && ARCH=aarch64
    mkdir -p /usr/local/lib/docker/cli-plugins
    curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$ARCH" -o /usr/local/lib/docker/cli-plugins/docker-compose
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  }
fi

# This app does not run its own Caddy — it shares the Caddy instance
# already proxying Sport101, via a Docker network both can see.
if ! docker network inspect edge-net >/dev/null 2>&1; then
  echo "Creating shared 'edge-net' network…"
  docker network create edge-net
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo
  echo "=============================================================="
  echo " Created .env from .env.example — edit it now and fill in:"
  echo "   ADMIN_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET"
  echo " before continuing."
  echo "=============================================================="
  echo
  exit 1
fi

mkdir -p data backups
docker compose up -d --build
sleep 3
docker compose ps

echo
echo "App is running on the 'edge-net' network as 'studsandstraps-app:3000'."
echo "See deploy/CADDY-SNIPPET.txt for the one-time Caddy wiring."
