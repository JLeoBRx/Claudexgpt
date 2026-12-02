# syntax=docker/dockerfile:1.7
# AI Command Center — imagem única para API e worker (comando define o papel).

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY server server
COPY web web
RUN npm run build -w server && npm run build -w web && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
# git: agentes de código trabalham em repositórios; tini: PID 1 correto para sinais (desligamento gracioso).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 --shell /usr/sbin/nologin aicc \
 && mkdir -p /data && chown aicc:aicc /data
WORKDIR /app
ENV NODE_ENV=production \
    AICC_DATA_DIR=/data \
    AICC_WEB_DIST=/app/web/dist \
    AICC_HOST=0.0.0.0 \
    AICC_PORT=8787
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/web/dist web/dist
USER aicc
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.AICC_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" || exit 1
ENTRYPOINT ["tini", "--", "node", "server/dist/cli.js"]
CMD ["all"]
