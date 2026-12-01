#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
for program in docker chromium chromedriver openssl python3 tesseract node; do command -v "$program" >/dev/null; done
df -h .
free -h
uptime
docker build -t qm-linux-desktop:local local/linux-desktop
password=$(openssl rand -hex 24)
pg=$(docker run -d --rm --memory=512m --cpus=1 -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432 postgres:16-alpine)
trap 'docker stop "$pg" >/dev/null' EXIT
until docker exec "$pg" pg_isready -h 127.0.0.1 >/dev/null; do sleep 1; done
port=$(docker port "$pg" 5432/tcp | cut -d: -f2)
export QM_DESKTOP_SMOKE_OUTPUT=$(mktemp -d -t qm-linux-desktop-evidence-XXXXXXXX)
printf 'Synthetic review captures: %s\n' "$QM_DESKTOP_SMOKE_OUTPUT"
DATABASE_URL="postgres://postgres:$password@127.0.0.1:$port/postgres" node scripts/run-pg-tests.mjs --jobs 1 scripts/linux-desktop-smoke.mjs
