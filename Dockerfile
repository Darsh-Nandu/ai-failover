FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY packages ./packages
COPY src ./src
COPY web ./web
RUN node scripts/build.ts web server

# One bundled file, the built pages, and the built-in database for when there is no DATABASE_URL
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 METRICS_HOST=0.0.0.0
COPY --from=build /app/node_modules/@electric-sql/pglite ./node_modules/@electric-sql/pglite
COPY --from=build /app/dist ./
COPY gateway.yaml ./
RUN echo '{"type":"module"}' > package.json && mkdir data && chown node:node data

USER node
EXPOSE 3000 9464
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --start-interval=1s \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3000}/health" || exit 1
CMD ["node", "--enable-source-maps", "server.js"]
