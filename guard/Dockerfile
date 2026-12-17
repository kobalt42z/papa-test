ARG NODE_IMAGE=node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY guard.mjs ./
RUN mkdir -p /var/log/webphone && chown node:node /var/log/webphone
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${GUARD_PORT:-8089}/health || exit 1
CMD ["node", "guard.mjs"]
