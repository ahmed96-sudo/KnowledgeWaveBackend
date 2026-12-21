# KnowledgeWave API. Build:  docker build -t knowledgewave-api .
# Run:    see "Docker" in README.md (needs DATABASE_URL, CORS_ORIGIN, FRONTEND_URL, API_PUBLIC_URL, SMTP_*, ...).
# There is no compile step: the app runs TypeScript with tsx, exactly like `npm start`.
# Two stages: the first installs PRODUCTION dependencies only (no typescript, vitest, supertest, @types) and generates the
# Prisma client; the second copies the result onto a clean base, so no npm cache, build leftovers or dev tools ship.
# (`tsx` runs the app and `prisma` applies migrations on start, so both are regular dependencies in package.json.)

# ---- stage 1: dependencies + generated Prisma client
FROM node:24-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# the install scripts argon2/prisma need are allowed in package.json ("allowScripts")
RUN npm ci --omit=dev && npm cache clean --force
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npx prisma generate

# ---- stage 2: runtime
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=4000 \
    STORAGE_DIR=/app/storage

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/src/generated ./src/generated
COPY --chown=node:node package.json tsconfig.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node src ./src
COPY --chown=node:node seed ./seed

# uploaded videos live here: mount a volume or they disappear with the container
RUN mkdir -p /app/storage && chown node:node /app/storage
VOLUME ["/app/storage"]

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# apply pending migrations, then run the API (exec: it becomes PID 1 and receives SIGTERM for a graceful stop)
CMD ["sh", "-c", "npx prisma migrate deploy && exec node_modules/.bin/tsx src/server.ts"]
