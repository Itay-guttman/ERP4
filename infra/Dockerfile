# ERP4: one image with the server and the web app. Build from the repo root:
#   docker build -f infra/Dockerfile -t erp4 .
FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN sed -i '/use-node-version/d' .npmrc && pnpm install --frozen-lockfile && pnpm --filter @erp4/web build

FROM node:24-alpine AS runtime
RUN corepack enable
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app ./
# The server also serves the web app (one address, one container).
ENV ERP4_WEB_DIR=/app/apps/web/dist
USER node
EXPOSE 3000
WORKDIR /app/apps/server
# Owner credentials are used by the migration step (and the first-run setup) only, and removed
# before the server starts. On a managed host (Railway, Render...), ERP4_SETUP_COMPANY and
# ERP4_SETUP_EMAIL create the first company and its owner once (running it again changes nothing).
CMD ["sh", "-c", "node --experimental-strip-types src/db/migrate.ts && if [ -n \"$ERP4_SETUP_EMAIL\" ]; then node --experimental-strip-types src/db/setup.ts --company \"$ERP4_SETUP_COMPANY\" --email \"$ERP4_SETUP_EMAIL\"; fi && exec env -u DATABASE_OWNER_URL -u ERP4_RUNTIME_PASSWORD -u ERP4_STUDIO_PASSWORD -u ERP4_SETUP_EMAIL -u ERP4_SETUP_COMPANY node --experimental-strip-types src/main.ts"]
