#!/usr/bin/env bash
# Every check, in Docker containers named fbk-*, with no fixed host ports. Removes them at the end.
# Screenshots go to $SHOTS (default: dist/shots; Playwright empties test-results when it starts).
source "$(dirname "$0")/lib.sh"
SHOTS="${SHOTS:-$ROOT/dist/shots}"
mkdir -p "$SHOTS" "$ROOT/dist"
trap cleanup EXIT
cleanup
licence
start_postgres

step() { printf '\n== %s\n' "$*"; }

step "widget: types, build, size"
node_run browser "npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null && npm pack --pack-destination ../dist >/dev/null 2>&1"
printf 'widget.js: %s bytes, %s gzip, %s brotli\n' "$(wc -c < browser/dist/widget.js | tr -d ' ')" \
  "$(gzip -9c browser/dist/widget.js | wc -c | tr -d ' ')" \
  "$(docker run --rm --memory 256m "${CACHE[@]}" -v "$ROOT/browser/dist":/d "$PY_IMAGE" sh -c 'pip install -q --root-user-action=ignore brotli 2>/dev/null; python -c "import brotli,sys;print(len(brotli.compress(open(\"/d/widget.js\",\"rb\").read())))"')"
cp browser/dist/widget.js server/feedback_kit/widget.js
echo "React example: Vite builds the packed package, and keeps the widget:"
node_run examples/react "npm ci --no-audit --no-fund >/dev/null && npm install --no-save --no-audit --no-fund ../../dist/feedback-kit-0.1.0.tgz >/dev/null && npm run build 2>&1 | grep -E 'built in|error' && grep -lq data-feedback-kit dist/assets/*.js"

step "server: lint, types, tests against Postgres, wheel"
py_run "uv sync -q --locked && uv run ruff check . ../examples/fastapi && uv run ruff format --check . ../examples/fastapi && uv run pyright && uv run pytest -q && uv build -q --wheel --out-dir ../dist" 2>&1 | grep -v 'notice\]'

echo "both packages carry the licence and the widget:"
python3 -m zipfile -l dist/feedback_kit-0.1.0-py3-none-any.whl | grep -cE 'licenses/LICENSE|feedback_kit/widget.js' | grep -qx 2
tar -tzf dist/feedback-kit-0.1.0.tgz | grep -cE '^package/(LICENSE|dist/widget.js)$' | grep -qx 2

step "end to end: the wheel in the FastAPI example, the container, a page on another origin, the npm package"
EP_PASSWORD="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
psql() { docker exec -i fbk-pg psql -q -v ON_ERROR_STOP=1 -U postgres "$@"; }
psql -d feedback -c "CREATE DATABASE e2e"
psql -d e2e -c "CREATE SCHEMA feedback"
psql -d e2e < server/schema.sql
psql -d e2e -c "CREATE ROLE endpoint LOGIN PASSWORD '$EP_PASSWORD' IN ROLE feedback_writer"
E2E_URL="postgresql://endpoint:$EP_PASSWORD@fbk-pg/e2e"

docker run -d --name fbk-host --network "$NET" --memory 512m "${CACHE[@]}" -v "$ROOT":/repo:ro -e DATABASE_URL="${E2E_URL/postgresql/postgresql+asyncpg}" \
  -w /repo/examples/fastapi "$PY_IMAGE" sh -c \
  "pip install -q --root-user-action=ignore '$(ls dist/*.whl | sed 's#^#/repo/#')[serve]' && uvicorn main:app --host 0.0.0.0 --port 8000 --no-access-log" >/dev/null
docker build -q -f server/Dockerfile -t fbk-feedback . >/dev/null
docker run -d --name fbk-svc --network "$NET" --memory 256m -e DATABASE_URL="$E2E_URL" -e FEEDBACK_APPS=demo \
  -e FEEDBACK_ORIGINS=http://fbk-page:8080 fbk-feedback >/dev/null
node_run browser "rm -rf /tmp/c && mkdir /tmp/c && cd /tmp/c && npm init -y >/dev/null && npm install --no-audit --no-fund /repo/dist/feedback-kit-0.1.0.tgz esbuild@0.28.2 >/dev/null && npx esbuild /repo/browser/test/pages/npm-entry.ts --bundle --minify --outfile=/repo/browser/test/pages/npm.js --log-level=warning"
docker run -d --name fbk-page --network "$NET" --memory 256m -v "$ROOT/browser/test/pages":/pages:ro "$PY_IMAGE" \
  python -m http.server 8080 -d /pages >/dev/null

wait_for() {
  docker exec fbk-page python -c "
import time, urllib.request
for _ in range(240):
    try:
        urllib.request.urlopen('$1', timeout=2); break
    except Exception:
        time.sleep(0.5)
else:
    raise SystemExit('$1 did not answer')"
}
wait_for http://fbk-host:8000/api/feedback/widget.js
wait_for http://fbk-svc:8000/api/feedback/widget.js
wait_for http://fbk-page:8080/npm.html

echo "container ignores a forged X-Forwarded-For:"
docker exec fbk-page python -c "
import json, urllib.request, urllib.error
codes = []
for n in range(6):
    request = urllib.request.Request('http://fbk-svc:8000/api/feedback', method='POST',
        data=json.dumps({'app': 'demo', 'kind': 'general', 'message': 'forged %d' % n}).encode(),
        headers={'Content-Type': 'application/json', 'Origin': 'http://fbk-page:8080',
                 'X-Forwarded-For': '198.51.100.%d' % n})
    try:
        codes.append(urllib.request.urlopen(request).status)
    except urllib.error.HTTPError as error:
        codes.append(error.code)
print(codes)
assert codes == [201] * 5 + [429], codes"

docker run --rm --network "$NET" --memory 2g --ipc=host -v "$ROOT":/repo -v "$SHOTS":/shots -w /repo/browser \
  -e SAME=http://fbk-host:8000 -e PAGE=http://fbk-page:8080 -e SHOTS=/shots "$PW_IMAGE" npx playwright test

stored="$(psql -d e2e -tAc "SELECT count(*) FROM feedback.entries")"
leaked="$(psql -d e2e -tAc "SELECT count(*) FROM feedback.entries WHERE entries::text LIKE '%private%'")"
echo "stored in Postgres: $stored entries, $leaked with the page's query or cookie"
[ "$stored" = 13 ] && [ "$leaked" = 0 ]
docker logs fbk-svc 2>&1 | grep -c "feedback stored" | sed 's/^/container log lines for stored entries: /'
if docker logs fbk-svc 2>&1 | grep -qiE "forged|198\.51\.100|private"; then echo "content in the log"; exit 1; fi

step "README: docker compose example behind nginx"
export PORT=127.0.0.1:
docker compose -p fbk-compose -f examples/html/compose.yaml -f scripts/compose.test.yaml up -d --build --wait --quiet-pull 2>&1 | tail -1
docker run --rm --network fbk-compose_default --memory 2g --ipc=host -v "$ROOT":/repo -v "$SHOTS":/shots -w /repo/browser \
  -e COMPOSE=http://web -e SHOTS=/shots "$PW_IMAGE" npx playwright test --grep compose
counts="$(docker compose -p fbk-compose -f examples/html/compose.yaml exec -T db psql -U postgres -d feedback -tAc \
  "SELECT count(*), count(*) FILTER (WHERE message = 'Lost answer') FROM feedback.entries")"
echo "stored: $counts (all, the lost answer that was sent twice)"
[ "$counts" = "3|1" ]
docker compose -p fbk-compose -f examples/html/compose.yaml down -v >/dev/null 2>&1
step "all checks passed"
