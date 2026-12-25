# Build from the repository root: docker build -f server/Dockerfile -t feedback-kit .
FROM node:22-bookworm-slim AS widget
WORKDIR /browser
COPY browser/package.json browser/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY browser/ ./
RUN npm run build

FROM python:3.12-slim AS wheel
WORKDIR /server
COPY server/pyproject.toml server/schema.sql ./
COPY server/feedback_kit/ feedback_kit/
COPY --from=widget /browser/dist/widget.js feedback_kit/widget.js
RUN pip wheel --no-cache-dir --no-deps --wheel-dir /wheels .

FROM python:3.12-slim
COPY --from=wheel /wheels /wheels
RUN pip install --no-cache-dir --root-user-action=ignore "$(ls /wheels/*.whl)[serve]" \
    && rm -rf /wheels \
    && useradd --system --no-create-home feedback
USER feedback
ENV PYTHONUNBUFFERED=1
EXPOSE 8000
# No access log: it would hold visitors' addresses. Proxy headers count only from
# FORWARDED_ALLOW_IPS, which trusts no proxy by default.
CMD ["uvicorn", "feedback_kit.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", \
     "--no-access-log", "--proxy-headers"]
