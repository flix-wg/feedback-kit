#!/usr/bin/env bash
# Builds the widget, the npm package and the wheel into dist/, in containers.
source "$(dirname "$0")/lib.sh"
docker network create "$NET" >/dev/null 2>&1 || true
node_run browser "npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null && npm pack --pack-destination ../dist >/dev/null"
cp browser/dist/widget.js server/feedback_kit/widget.js
ADMIN_URL="" py_run "uv build --wheel --out-dir ../dist >/dev/null"
ls "$ROOT/dist"
