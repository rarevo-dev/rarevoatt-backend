#!/usr/bin/env bash
# First-time + update deploy on the VPS. Run from /opt/rarevoatt/rarevoatt-backend/deploy
set -euo pipefail
cd "$(dirname "$0")"
git -C .. pull --ff-only
git -C ../../rarevoatt-admin pull --ff-only
[ -f .env ] || { echo "Create deploy/.env from .env.example first"; exit 1; }
docker compose up -d --build
docker compose exec -T api node dist/prisma/seed.js
docker compose ps
