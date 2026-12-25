# Build from the repository root: docker build -f server/Dockerfile -t feedback-kit .
FROM node:22-bookworm-slim AS widget
WORKDIR /browser
COPY browser/package.json browser/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY browser/ ./
RUN npm run build

FROM python:3.12-slim AS wheel
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uv /usr/local/bin/uv
WORKDIR /server
COPY server/pyproject.toml server/uv.lock server/schema.sql LICENSE ./
COPY server/feedback_kit/ feedback_kit/
COPY --from=widget /browser/dist/widget.js feedback_kit/widget.js
# The versions and hashes of uv.lock, so the image runs what the tests ran.
RUN mkdir /wheels && uv export --locked --extra serve --no-dev --no-emit-project -q -o /wheels/requirements.txt \
    && pip wheel --no-cache-dir --no-deps --wheel-dir /wheels .

FROM python:3.12-slim
COPY --from=wheel /wheels /wheels
RUN pip install --no-cache-dir --root-user-action=ignore --require-hashes -r /wheels/requirements.txt \
    && pip install --no-cache-dir --root-user-action=ignore --no-deps /wheels/*.whl \
    && rm -rf /wheels \
    && useradd --system --no-create-home feedback
USER feedback
ENV PYTHONUNBUFFERED=1
EXPOSE 8000
# No access log: it would hold visitors' addresses. Proxy headers count only from
# FORWARDED_ALLOW_IPS, which trusts no proxy by default.
CMD ["uvicorn", "feedback_kit.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", \
     "--no-access-log", "--proxy-headers"]
