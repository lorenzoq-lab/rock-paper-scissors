# syntax=docker/dockerfile:1
# Single image: the API server also serves the built web app (one origin).
#   docker build -t rockpaperscissors .
#   docker run --rm rockpaperscissors node dist/migrate.js     # once per deploy (needs DATABASE_URL)
#   docker run -p 3000:3000 --env-file .env.production rockpaperscissors

ARG NODE_VERSION=26
ARG PNPM_VERSION=12.26.0

# ── build ────────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS build
ARG PNPM_VERSION
RUN npm install -g --allow-scripts=pnpm pnpm@${PNPM_VERSION}
WORKDIR /app

# Manifests first so dependency installs are cached between code changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/game-core/package.json packages/game-core/
COPY packages/client-core/package.json packages/client-core/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter @rps/web build && pnpm --filter @rps/server build

# Production-only dependencies for the server (native argon2 for musl, pg, fastify, …).
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
 && pnpm install --frozen-lockfile --prod --filter @rps/server...

# ── runtime ──────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=build --chown=node:node /app/apps/server/package.json ./apps/server/
COPY --from=build --chown=node:node /app/apps/server/dist ./apps/server/dist
COPY --from=build --chown=node:node /app/apps/server/drizzle ./apps/server/drizzle
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist

WORKDIR /app/apps/server
USER node
EXPOSE 3000
# Liveness. Point your load balancer's readiness check at /api/ready.
HEALTHCHECK --interval=15s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
# Exec form so SIGTERM reaches Node directly (graceful drain).
CMD ["node", "--enable-source-maps", "dist/index.js"]
