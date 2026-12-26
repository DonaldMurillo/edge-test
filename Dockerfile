# syntax=docker/dockerfile:1
FROM node:22-slim

# Install git for --changed / --since incremental dependency graph runs
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/edge-test
COPY package.json ./
COPY bin ./bin
COPY src ./src

RUN chmod +x /opt/edge-test/bin/edge-test.mjs \
  && ln -sf /opt/edge-test/bin/edge-test.mjs /usr/local/bin/edge-test \
  && mkdir -p /workspace /var/cache/edge-test \
  && chown -R node:node /opt/edge-test /workspace /var/cache/edge-test

USER node
WORKDIR /workspace

# Production daemon defaults:
#   - Requires EDGE_TEST_TOKEN env var when bound to 0.0.0.0
#   - Exposes /health (liveness), /ready (readiness), /metrics (Prometheus), /run (CoW overlay + incremental)
ENV NODE_ENV=test \
    PORT=4242 \
    EDGE_TEST_ISOLATES=4 \
    EDGE_TEST_CACHE_DIR=/var/cache/edge-test

EXPOSE 4242
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4242) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["sh", "-c", "exec edge-test daemon start --foreground --root=/workspace --daemon-host=0.0.0.0 --daemon-port=${PORT:-4242} --isolates=${EDGE_TEST_ISOLATES:-4} \"$@\"", "--"]
