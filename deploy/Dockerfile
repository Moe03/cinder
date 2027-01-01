# Cinder server image: every role (gateway + REST, auth, storage, functions, ttl, console) in one process.
#
# UNTESTED: this image has never been built with Docker. See docs/ops.md.
#
#   docker build -f deploy/Dockerfile -t cinder .            # from the repository root
#   docker run -e CINDER_DATABASE_URL=... -p 7101:7101 cinder db migrate    # once per upgrade
#   docker run -e CINDER_DATABASE_URL=... -p 7101:7101 cinder               # serve
#   docker run -e CINDER_DATABASE_URL=... -e CINDER_WIRE_PORT=7102 -e CINDER_WIRE_ADMIN_TOKEN=... \
#     -p 7101:7101 -p 7102:7102 cinder                                         # serve, plus the wire role
#
# Port 7101 serves every HTTP role (gateway WebSocket, REST, auth, storage, functions, console, /healthz, /metrics).
# Port 7102 is the wire role (Google's protocols: Firestore gRPC and REST v1, Identity Toolkit, Firebase Storage REST,
# for the unmodified official SDKs; docs/wire.md). It is off until CINDER_WIRE_PORT is set, which also adds wire to
# CINDER_ROLES=all; the default config below gives it the gateway's rules.
#
# CINDER_ROLES picks the roles (default here: all); see packages/server/src/roles.ts and docs/ops.md.
# The default config (deploy/cinder.config.ts) reads rules from CINDER_RULES_MODULE; mount your own config and
# point CINDER_CONFIG at it for anything more.

ARG BUN_VERSION=1.4.4

# ---------------------------------------------------------------- build: full install, console UI bundle
FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun packages/console/scripts/build-ui.ts

# ---------------------------------------------------------------- runtime deps: production install only
FROM oven/bun:${BUN_VERSION} AS deps
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production --ignore-scripts

# ---------------------------------------------------------------- runtime
FROM oven/bun:${BUN_VERSION}-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    CINDER_ROLES=all \
    CINDER_CONFIG=/app/deploy/cinder.config.ts \
    CINDER_STORAGE_DIR=/data/storage \
    HOST=0.0.0.0 \
    PORT=7101
# Set CINDER_WIRE_PORT=7102 (and CINDER_WIRE_ADMIN_TOKEN for trusted servers, CINDER_WIRE_ADMIN_FROM for
# firebase-admin Auth and Storage clients) to turn the wire role on.
COPY --from=deps --chown=bun:bun /app /app
COPY --from=build --chown=bun:bun /app/packages/console/ui-dist /app/packages/console/ui-dist
RUN mkdir -p /data/storage && chown -R bun:bun /data
USER bun
VOLUME ["/data"]
EXPOSE 7101 7102
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 7101) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The `cinder` command of @cinderdb/cli: serve, db migrate, backup, restore (and migrate, off Firebase).
ENTRYPOINT ["bun", "/app/packages/cli/src/bin.ts"]
CMD ["serve"]
