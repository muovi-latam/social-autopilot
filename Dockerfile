# One build for every service; docker-compose.yml picks the target.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/sources/package.json packages/sources/
COPY packages/llm/package.json packages/llm/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY packages packages
COPY apps apps
RUN npm run build

FROM node:22-alpine AS server
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/sources/package.json packages/sources/
COPY packages/llm/package.json packages/llm/
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev --workspace apps/server --include-workspace-root=false
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/sources/dist packages/sources/dist
COPY --from=build /app/packages/llm/dist packages/llm/dist
COPY --from=build /app/apps/server/dist apps/server/dist
COPY apps/server/prompts apps/server/prompts
# Platform limits: the drafter reads the same file as the skills' linter.
COPY skills/_lib/platforms.json skills/_lib/platforms.json
WORKDIR /app/apps/server
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]

FROM nginx:1.27-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
