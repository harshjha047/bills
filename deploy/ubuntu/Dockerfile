FROM node:24-bookworm-slim AS builder

WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1
ENV MONGOMS_DISABLE_POSTINSTALL=1

COPY package.json package-lock.json ./
COPY api/package.json ./api/
COPY web/package.json ./web/

RUN npm ci

COPY api ./api
COPY web ./web

ENV API_URL=http://bills-api:4000

RUN npm run build

FROM node:24-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV API_URL=http://bills-api:4000

COPY --from=builder --chown=node:node /app /app

USER node

FROM runtime AS api

WORKDIR /app/api

EXPOSE 4000

CMD ["node", "dist/index.js"]

FROM runtime AS web

WORKDIR /app/web

EXPOSE 3000

CMD ["node", "scripts/next.mjs", "start", "-H", "0.0.0.0", "-p", "3000"]
