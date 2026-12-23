# One build for every service; docker-compose.yml picks the target.
FROM node:22-alpine AS build
WORKDIR /app
# ffmpeg-static, the ffmpeg the local app bundles (packages/render), skips its download when
# FFMPEG_BIN names an existing file. This stage never runs ffmpeg; the server stage below uses
# the distribution's.
ENV FFMPEG_BIN=/bin/sh
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/sources/package.json packages/sources/
COPY packages/llm/package.json packages/llm/
COPY packages/render/package.json packages/render/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY packages packages
COPY apps apps
RUN npm run build

FROM node:22-alpine AS server
ENV NODE_ENV=production
# Video rendering (packages/render) runs the ffmpeg binary: H.264 (libx264) and AAC. About 51 MB.
RUN apk add --no-cache ffmpeg
# That ffmpeg, not the bundled one: FFMPEG_PATH comes first when rendering, and FFMPEG_BIN makes
# ffmpeg-static skip its download at `npm ci`.
ENV FFMPEG_PATH=/usr/bin/ffmpeg FFMPEG_BIN=/usr/bin/ffmpeg
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/sources/package.json packages/sources/
COPY packages/llm/package.json packages/llm/
COPY packages/render/package.json packages/render/
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev --workspace apps/server --include-workspace-root=false
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/sources/dist packages/sources/dist
COPY --from=build /app/packages/llm/dist packages/llm/dist
COPY --from=build /app/packages/render/dist packages/render/dist
# The bundled fonts (SIL OFL 1.1, licences alongside): rendering reads no system font.
COPY packages/render/fonts packages/render/fonts
COPY --from=build /app/apps/server/dist apps/server/dist
COPY apps/server/prompts apps/server/prompts
# The skills/_lib files the server reads, at the same place (apps/server/src/skillsLib.ts lists
# them; a test checks every one is copied here): platform limits for the drafter, and the stock
# phrasing and hook lexicons for the quality checks. Without the lexicons the server refuses
# to start in production.
COPY skills/_lib/platforms.json skills/_lib/platforms.json
COPY skills/_lib/slop.json skills/_lib/slop.json
COPY skills/_lib/hooks.json skills/_lib/hooks.json
# The media library (MEDIA_DIR); docker-compose.yml mounts a volume here. Owned by node so a
# new named volume starts writable. sharp brings its own libvips (the linuxmusl build from the
# lockfile) and HEIC is decoded in WebAssembly, so no system packages are needed.
RUN mkdir -p /data/media && chown node:node /data/media
ENV MEDIA_DIR=/data/media
WORKDIR /app/apps/server
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]

FROM nginx:1.27-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
