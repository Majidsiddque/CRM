# ---- build stage: compile TypeScript ----
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY db ./db
RUN npm run build

# ---- runtime stage: production dependencies + compiled code only ----
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl -fsSLo /app/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/db ./db
COPY public ./public
COPY scripts/run-migrations.mjs ./scripts/run-migrations.mjs
COPY scripts/bootstrap-admin.mjs ./scripts/bootstrap-admin.mjs
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
