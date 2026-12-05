# Atomic Search — production image (single container, zero external services).
# Multi-stage: deps stage uses full toolchain only if a native build is ever
# needed; runtime is lean alpine with prebuilt SQLite binaries.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json ./
# better-sqlite3 ships prebuilt binaries for node 22 — no compiler needed.
RUN npm install --omit=dev --no-audit --no-fund

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

# Run as non-root; /data is the only writable path (index + WAL).
RUN addgroup -S atomic && adduser -S atomic -G atomic \
    && mkdir -p /data && chown -R atomic:atomic /data

COPY --from=deps /app/node_modules ./node_modules
COPY . .

USER atomic
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
