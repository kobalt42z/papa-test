# Builds the web phone (web/) and serves it with Caddy.
# Build context is the repository root (see docker-compose.yml).
ARG NODE_IMAGE=node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ARG CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM ${NODE_IMAGE} AS web
WORKDIR /web
COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build && test -f dist/index.html && grep -qi 'jssip' dist/THIRD-PARTY-LICENSES.txt

FROM ${CADDY_IMAGE}
COPY --from=web /web/dist /srv
COPY caddy/Caddyfile /etc/caddy/Caddyfile
COPY caddy/tls/ /etc/caddy/tls/
RUN mkdir -p /etc/webphone /var/log/caddy
