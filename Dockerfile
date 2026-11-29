# syntax=docker/dockerfile:1.7
# Usage: docker run --rm -v "$PWD:/work" supabase-rollback verify
#        docker run --rm -v "$PWD:/work" -e SUPABASE_DB_URL supabase-rollback down --last 1 --dry-run
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
WORKDIR /work
ENTRYPOINT ["node", "/app/dist/src/cli.js"]
CMD ["--help"]
