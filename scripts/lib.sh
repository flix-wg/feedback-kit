# Shared by the test scripts. Everything runs in containers named fbk-*, each with a memory limit.
# FBK_KEEP=1 keeps the images and the cache volume fbk-cache, for a machine that runs this often.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NET=fbk-net
PY_IMAGE=python:3.12-bookworm
NODE_IMAGE=node:22-bookworm-slim
PW_IMAGE=mcr.microsoft.com/playwright:v1.61.0-noble
PG_IMAGE=postgres:19.0-alpine

CACHE=(-v fbk-cache:/cache -e XDG_CACHE_HOME=/cache/xdg -e npm_config_cache=/cache/npm -e UV_CACHE_DIR=/cache/uv -e PIP_CACHE_DIR=/cache/pip)

# The packages take the licence from their own folders.
licence() {
  cp "$ROOT/LICENSE" "$ROOT/server/LICENSE"
  cp "$ROOT/LICENSE" "$ROOT/browser/LICENSE"
}

cleanup() {
  docker ps -a --format '{{.Names}}' | grep '^fbk-' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --format '{{.Name}}' | grep '^fbk-' | xargs -r docker network rm >/dev/null 2>&1 || true
  local keep='^$'
  [ "${FBK_KEEP:-}" = 1 ] && keep='^fbk-cache$'
  docker volume ls -q | grep '^fbk-' | grep -v "$keep" | xargs -r docker volume rm >/dev/null 2>&1 || true
  if [ "${FBK_KEEP:-}" != 1 ]; then
    docker images --format '{{.Repository}}' | grep '^fbk-' | xargs -r docker rmi >/dev/null 2>&1 || true
  fi
}

start_postgres() {
  docker network create "$NET" >/dev/null
  PG_PASSWORD="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
  docker run -d --name fbk-pg --network "$NET" --memory 512m -e POSTGRES_PASSWORD="$PG_PASSWORD" \
    -e POSTGRES_DB=feedback "$PG_IMAGE" >/dev/null
  until docker exec fbk-pg pg_isready -h 127.0.0.1 -U postgres -d feedback >/dev/null 2>&1; do sleep 0.5; done
  sleep 1
  ADMIN_URL="postgresql://postgres:$PG_PASSWORD@fbk-pg/feedback"
}

node_run() {
  docker run --rm --network "$NET" --memory 1500m "${CACHE[@]}" -v "$ROOT":/repo -w "/repo/$1" "$NODE_IMAGE" sh -c "$2"
}

py_run() {
  docker run --rm --network "$NET" --memory 1500m "${CACHE[@]}" -v "$ROOT":/repo -w /repo/server \
    -e DATABASE_URL="$ADMIN_URL" -e UV_PROJECT_ENVIRONMENT=/tmp/venv "$PY_IMAGE" sh -c "pip install -q --root-user-action=ignore uv >/dev/null && $1"
}
