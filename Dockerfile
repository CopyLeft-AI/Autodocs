FROM oven/bun:1.4.0 AS compile
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --ignore-scripts --frozen-lockfile
COPY shared-types ./shared-types
COPY tsconfig.json vite.config.ts ./
COPY ui ./ui
RUN bun --bun run build

FROM oven/bun:1.4.0 AS app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv openssh-client tar gzip && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --ignore-scripts --frozen-lockfile && mkdir /workspace && chown bun:bun /workspace
COPY --from=compile /app/dist ./dist
COPY shared-types ./shared-types
COPY src ./src
COPY ml-service ./ml-service
RUN python3 -m venv ml-service/.venv && ml-service/.venv/bin/pip install --no-cache-dir -r ml-service/requirements.txt
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4178 AUTODOCS_HOME=/workspace
USER bun
EXPOSE 4178
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD bun -e 'if (!(await fetch("http://127.0.0.1:4178/api/ready")).ok) process.exit(1)'
CMD ["bun","src/api/server.ts"]
