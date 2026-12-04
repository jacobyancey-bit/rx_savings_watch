# Production image for Railway: builds the Flutter web app AND the Node server from the repo root,
# so a GitHub-triggered deploy ships a complete site. (server/public is gitignored, so building
# from server/ alone would serve no web app.)
#
# Local/dev builds of the server alone can still use server/Dockerfile (docker-compose.yml).

# ---------- Stage 1: Flutter web build ----------
FROM debian:bookworm-slim AS web

# Keep in sync with .github/workflows/ci.yml (subosito/flutter-action flutter-version).
ARG FLUTTER_VERSION=3.44.6

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl unzip xz-utils ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch "${FLUTTER_VERSION}" https://github.com/flutter/flutter.git /opt/flutter
ENV PATH="/opt/flutter/bin:${PATH}" \
    FLUTTER_SUPPRESS_ANALYTICS=true \
    PUB_CACHE=/opt/pub-cache
RUN git config --global --add safe.directory /opt/flutter \
 && flutter config --no-analytics --no-cli-animations \
 && flutter precache --web

WORKDIR /src/app
# Resolve packages first so this layer is cached when only source files change.
COPY app/pubspec.yaml app/pubspec.lock ./
RUN flutter pub get
COPY app/ ./
RUN flutter build web --release

# ---------- Stage 2: server dependencies ----------
FROM node:22-alpine AS builder
WORKDIR /app
COPY server/package*.json ./
RUN npm ci

# ---------- Stage 3: runtime ----------
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

RUN apk add --no-cache curl

COPY --from=builder /app/node_modules ./node_modules
COPY server/package*.json ./
COPY server/src/ ./src/
COPY server/scripts/ ./scripts/
COPY server/data/fixtures/ ./data/fixtures/
COPY server/data/live_seed_drugs.json ./seed/live_seed_drugs.json
COPY --from=web /src/app/build/web/ ./public/

# Ensure data directory exists for the volume mount (DB_PATH=/app/data/rx_savings.db)
RUN mkdir -p /app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1

CMD ["node", "src/server.js"]
