# KnowledgeWave API. Build:  docker build -t knowledgewave-api .
# Run:    see "Docker" in README.md (needs DATABASE_URL, CORS_ORIGIN, FRONTEND_URL, API_PUBLIC_URL, SMTP_*, ...).
# There is no compile step: the app runs TypeScript with tsx, exactly like `npm start`.
FROM node:24-slim

# Prisma's tooling needs openssl; ca-certificates for TLS to managed Postgres / SMTP
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# dependencies first (cached until package*.json changes). Dev dependencies are needed at runtime on purpose:
# `tsx` runs the app and `prisma` applies migrations on start. The install scripts argon2/prisma need are allowed in package.json.
COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
RUN npx prisma generate

COPY src ./src
COPY seed ./seed

ENV NODE_ENV=production \
    PORT=4000 \
    STORAGE_DIR=/app/storage

# uploaded videos live here: mount a volume or they disappear with the container
RUN mkdir -p /app/storage && chown -R node:node /app/storage
VOLUME ["/app/storage"]

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# apply pending migrations, then run the API (exec: it becomes PID 1 and receives SIGTERM for a graceful stop)
CMD ["sh", "-c", "npx prisma migrate deploy && exec node_modules/.bin/tsx src/server.ts"]
