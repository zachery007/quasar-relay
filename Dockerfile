# syntax=docker/dockerfile:1
# The Quasar relay (DES-0027, SEC-0028). Built from this folder alone: docker compose build.

FROM node:24.24-alpine3.25 AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM node:24.24-alpine3.25
# The relay is one bundled file: the package managers aren't needed at run time.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && mkdir -p /data && chown node:node /data
ENV NODE_ENV=production RELAY_DATA=/data RELAY_PORT=8080
WORKDIR /app
COPY --from=build /build/dist/relay.cjs ./relay.cjs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1
ENTRYPOINT ["node", "/app/relay.cjs"]
CMD ["serve"]
