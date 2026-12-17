# Builds the phone. Use the "dist" stage, e.g. COPY --from=<this image> / /srv
FROM node:22.23.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM scratch AS dist
COPY --from=build /app/dist /
