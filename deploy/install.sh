#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Checking prerequisites..."

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker not found, installing..."
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose plugin not found, installing..."
  sudo apt-get update
  sudo apt-get install -y docker-compose-plugin
fi

if ! command -v rsync >/dev/null 2>&1; then
  echo "rsync not found, installing..."
  sudo apt-get update
  sudo apt-get install -y rsync
fi

echo "==> Ensuring edge-net Docker network exists..."
if ! docker network inspect edge-net >/dev/null 2>&1; then
  docker network create edge-net
fi

echo "==> Checking environment file..."
if [ ! -f .env ]; then
  cp .env.example .env
  echo ""
  echo "Created .env from .env.example — please edit it with real values"
  echo "(STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, etc.) then re-run this script."
  exit 0
fi

echo "==> Building and starting the app..."
docker compose up -d --build
docker compose ps
