# syntax=docker/dockerfile:1

# ---- build: compiles TypeScript with devDependencies present ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- deps: production node_modules only, resolved from the same lockfile ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime ----
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production \
    LIBREDESK_TRANSPORT=http \
    LIBREDESK_HTTP_PORT=9100

# The app defaults to 127.0.0.1, which inside a container is reachable only from
# the container itself. Publishing the port is what actually controls exposure.
ENV LIBREDESK_HTTP_HOST=0.0.0.0

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

USER node
EXPOSE 9100

# /healthz is unauthenticated and reveals nothing by design. Only meaningful in
# http mode; a stdio container will report unhealthy, which is expected.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O - "http://127.0.0.1:${LIBREDESK_HTTP_PORT:-9100}/healthz" >/dev/null || exit 1

CMD ["node", "dist/index.js"]
