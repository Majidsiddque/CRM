# ---- build stage: compile TypeScript ----
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime stage: production dependencies + compiled code only ----
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY scripts/run-migrations.mjs ./scripts/run-migrations.mjs
COPY db/migrations ./db/migrations
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
