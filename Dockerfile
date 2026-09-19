# syntax=docker/dockerfile:1

# ── Build stage ──────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS build

WORKDIR /app

# Dependencies first so a source-only change does not reinstall them.
COPY package*.json ./
RUN npm ci

# The Prisma client is generated code; it must exist before tsc runs.
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npx prisma generate

COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build

# Drop dev dependencies from the tree we will copy forward.
RUN npm prune --omit=dev


# ── Runtime stage ────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime

# Fonts are a hard runtime dependency: the SVG renderer resolves font-family
# through the OS, and without these every rendered headline falls back to a
# default or fails to shape.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    fonts-dejavu-core \
    fonts-liberation2 \
    fontconfig \
    ca-certificates \
  && fc-cache -f \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma.config.ts ./
COPY --from=build /app/package.json ./

# Run unprivileged; the node image ships a `node` user for exactly this.
USER node

EXPOSE 3000

# No shell-form CMD: exec form makes node PID 1 so SIGTERM reaches it and
# Nest's shutdown hooks can drain in-flight jobs.
CMD ["node", "dist/main.js"]
