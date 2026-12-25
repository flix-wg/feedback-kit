# Shared by the test scripts. Everything runs in OrbStack containers named fbk-*.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NET=fbk-net
PY_IMAGE=python:3.12-bookworm
NODE_IMAGE=node:22-bookworm-slim
PW_IMAGE=mcr.microsoft.com/playwright:v1.61.0-noble
PG_IMAGE=postgres:19.0-alpine

cleanup() {
  docker ps -a --format '{{.Names}}' | grep '^fbk-' | xargs docker rm -f >/dev/null 2>&1 || true
  docker network ls --format '{{.Name}}' | grep '^fbk-' | xargs docker network rm >/dev/null 2>&1 || true
  docker volume ls -q | grep '^fbk-' | xargs docker volume rm >/dev/null 2>&1 || true
  docker images --format '{{.Repository}}' | grep '^fbk-' | xargs docker rmi >/dev/null 2>&1 || true
}

start_postgres() {
  docker network create "$NET" >/dev/null
  PG_PASSWORD="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
  docker run -d --name fbk-pg --network "$NET" -e POSTGRES_PASSWORD="$PG_PASSWORD" \
    -e POSTGRES_DB=feedback "$PG_IMAGE" >/dev/null
  until docker exec fbk-pg pg_isready -U postgres -d feedback >/dev/null 2>&1; do sleep 0.5; done
  sleep 1
  ADMIN_URL="postgresql://postgres:$PG_PASSWORD@fbk-pg/feedback"
}

node_run() {
  docker run --rm --network "$NET" -v "$ROOT":/repo -w "/repo/$1" "$NODE_IMAGE" sh -c "$2"
}

py_run() {
  docker run --rm --network "$NET" -v "$ROOT":/repo -v fbk-uv:/root/.cache -w /repo/server \
    -e DATABASE_URL="$ADMIN_URL" -e UV_PROJECT_ENVIRONMENT=/root/.cache/venv "$PY_IMAGE" sh -c "pip install -q --root-user-action=ignore uv >/dev/null && $1"
}
