FROM node:26-bookworm-slim

# Bounded, local stream metadata inspection during private handoff.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/* && ffprobe -version

ENV NODE_ENV=production
# Allow slow IPv4 image hosts to connect before Node tries the next address.
ENV NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY src ./src
RUN mkdir /data && chown node:node /data && chmod 0700 /data
ARG NEGEV_REVISION=unknown
RUN printf '%s' "$NEGEV_REVISION" > /app/build-revision.txt
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.NEGEV_PORT||'3000')+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/web/user-server.mjs"]
