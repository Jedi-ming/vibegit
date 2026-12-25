FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tar openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 vg \
 && useradd --uid 10001 --gid vg --create-home --shell /usr/sbin/nologin vg \
 && mkdir -p /data \
 && chown vg:vg /data

WORKDIR /app
COPY --chown=vg:vg package.json ./
COPY --chown=vg:vg bin ./bin
COPY --chown=vg:vg src ./src
COPY --chown=vg:vg public ./public
COPY --chown=vg:vg docs ./docs
COPY --chown=vg:vg scripts ./scripts
COPY --chown=vg:vg README.md LICENSE ./

ENV NODE_ENV=production \
    VIBEGIT_HOST=0.0.0.0 \
    VIBEGIT_PORT=3000 \
    VIBEGIT_DATA_DIR=/data \
    VIBEGIT_BACKUP_DIR=/data/backups

USER vg
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
