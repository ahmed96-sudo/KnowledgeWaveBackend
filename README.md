# KnowledgeWave Backend

[![CI](https://github.com/ahmed96-sudo/KnowledgeWaveBackend/actions/workflows/ci.yml/badge.svg)](https://github.com/ahmed96-sudo/KnowledgeWaveBackend/actions/workflows/ci.yml)

REST API of the KnowledgeWave e-learning platform: Express 5 + TypeScript + Prisma 7 + PostgreSQL (optional Redis). The front end lives in [ahmed96-sudo/KnowledgeWave](https://github.com/ahmed96-sudo/KnowledgeWave); the API contract both sides follow is its [`docs/API_CONTRACT.md`](https://github.com/ahmed96-sudo/KnowledgeWave/blob/main/docs/API_CONTRACT.md) (endpoints, shapes, error codes, rules). All routes are under **`/api`** (no `/v1`). See [Front end](#front-end) to run both together.

## Run it

```bash
cp .env.example .env            # first time only
docker compose up -d            # Postgres :5432, Adminer :8080, Mailpit :8025 (UI) / :1025 (SMTP)
npm install
npx prisma migrate dev          # applies prisma/migrations to the dev DB
npm run seed                    # DEV ONLY: demo catalog, demo accounts, coupons, demo student history (safe to run again)
npm run dev                     # http://localhost:4000/api/health
npm test                        # Vitest + Supertest (uses the knowledgewave_test DB)
npm run typecheck               # tsc --noEmit
```

CI (GitHub Actions, `.github/workflows/ci.yml`) runs the type check and the whole test suite against Postgres and Redis service containers, and builds the Docker image. Nothing in the tests needs the internet, Mailpit or a real SMTP server (mail is mocked).

- Adminer: http://localhost:8080 (System: PostgreSQL, **Server: `db`**, user/password: `postgres`, DB: `knowledgewave`)
- Mailpit inbox: http://localhost:8025 (password-reset and newsletter emails land here; the contact form goes to `CONTACT_TO`)
- Prisma 7 does **not** seed after `migrate reset`: run `npm run seed` yourself.
- After pulling a migration that adds `position`/search columns, reset the dev DB (`npx prisma migrate reset --force && npm run seed`) so the display order follows the seed files.
- Reset the dev DB: `npx prisma migrate reset --force && npm run seed`
- Reset the test DB: `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/knowledgewave_test npx prisma migrate reset --force`
  (`npm test` also applies pending migrations to the test DB by itself.)
- If the Postgres volume already existed before `docker/init-test-db.sql` was added, create the test DB once:
  `docker exec knowledgewave_db psql -U postgres -c "CREATE DATABASE knowledgewave_test"`
- `src/generated/` (Prisma client) is git-ignored; `npm run db:generate` rebuilds it.

## Seeding: demo data vs a fresh server

| Command | Where | What it creates |
|---|---|---|
| `npm run seed` | development / test only (**refuses when `NODE_ENV=production`**, demo passwords are public) | catalog (categories, instructors, 26 courses, reviews, roadmaps, testimonials, quiz bank, Q&A), 3 demo accounts, coupons `WAVE10`/`STUDENT20`, the demo student's learning history |
| `ADMIN_EMAIL=… ADMIN_PASSWORD=… [ADMIN_NAME=…] npm run seed:base` | any environment, including production | only the first admin account (password 12+ characters). Create-only: re-running never resets an existing admin |

On a fresh server everything else (categories, courses, coupons...) is created from the admin screens. **There is no quiz bank on a fresh server**: courses without their own quiz have no quiz (the course builder lets instructors write one, and the front end shows a "no quiz" state). Roadmaps and testimonials have no admin screens either, so they start empty.

Demo accounts (password `demo1234`): `student@knowledgewave.dev`, `instructor@knowledgewave.dev`, `admin@knowledgewave.dev`.

## Layout

```
src/config.ts        validated env
src/app.ts           express app (exported for Supertest) · src/server.ts starts it + hourly purge
src/catalog/         public catalog: SQL filtering + facets + search, visibility rules, 60 s cache (routes → controller → service)
src/learning/        /me/*: learner record, enrol, lessons, progress, notes, wishlist, reviews, XP/badges/streaks (settle)
src/quiz/ src/qa/    server-graded quizzes; lesson Q&A threads
src/commerce/        coupons and the mocked checkout (prices in cents, payment gateway boundary in payment.ts)
src/idempotency/     the Idempotency-Key middleware
src/instructor/      course builder (Draft -> Course), dashboard, students, questions, analytics
src/admin/           /admin/*: users, orders, reviews, courses, categories, coupons, audit log + revert, act-as
src/uploads/         video upload flow, authorised streaming with Range support, cleanup of unused videos
src/auth/            sessions, passwords, register/login/logout/me, change + reset password   (routes → controller → service)
src/site/            contact form + newsletter                                                  (routes → controller → service)
src/lib/             errors (ApiError + codes), prisma client, mail (nodemailer → Mailpit), money, slug, localized, purge
src/middleware/      validate (Zod), csrf, auth guards (requireAuth / requireRole / requireRealAdmin), rate limits, errors, request id + access log
src/schemas/         Zod contracts copied from the front end (API_CONTRACT Appendix A)
src/seed.ts          loads seed/*.json (prisma/seed.ts is the runner)
storage/             uploaded files (contents git-ignored, folder kept)
prisma/              schema + migrations
```

## Catalog in short

- Lists, facets, sorting, paging and search run in SQL (`src/catalog/service.ts`). `courses.searchText` / `searchMeta` hold the normalised search text (Arabic-aware); **every code path that writes a course must store `courseSearchColumns(...)`** (a test fails if any row drifts).
- `test/helpers/reference-catalog.ts` is a copy of the frontend's in-memory catalog code; `test/catalog.test.ts` checks the SQL results equal it on the seeded data.
- Public responses are cached for 60 s (`src/catalog/cache.ts`). Any write to a course, review, enrollment, category, instructor, roadmap or testimonial clears the cache automatically (a Prisma extension in `src/lib/prisma.ts`). The cache is per process.
- Display order: `position` columns (set in seed/creation order, new rows go last) decide ties and the order of categories, instructors, roadmaps, testimonials and reviews.
- Public course payloads never include `quiz` (it holds the answers).

## Learner actions in short

- Every action runs in one transaction behind a per-learner advisory lock (no double XP, certificate or badge from two tabs). The "settle" step then awards badges and level-up notifications and returns `Effects`.
- Streak days for XP events use UTC (the server does not know the learner's timezone); watch-time days use the day the client sends.
- Reviews and progress require enrolment. Paid courses are enrolled by checkout, except by a real admin.

## Auth in short

- Session cookie `kw_sid` (httpOnly, SameSite=Lax, Secure in production, 7-day rolling expiry). The DB stores only its SHA-256 hash, so deleting the row (logout, ban, password change) ends the session immediately.
- Readable hint cookies `kw_session=<role>` and `kw_actor=admin` are set/cleared with it for the Next proxy; the API never trusts them.
- CSRF: every non-GET request must send `X-Requested-With: fetch`, and if it carries an `Origin` header (browsers always do) it must equal `CORS_ORIGIN`; otherwise `403 forbidden`. Requests without `Origin` (curl, server-to-server) only need the header. No frontend change beyond the header: browsers add `Origin` themselves.
- `POST /auth/change-password` always changes the **real** signed-in user's password (an admin acting as a student changes their own).
- Password reset: `POST /auth/forgot-password` always answers 204 and emails a link (valid 10 minutes, single use, newest link wins) to `FRONTEND_URL/reset-password?token=…`; `POST /auth/reset-password { token, next }` sets the password and ends all sessions.
- Rate limits (per IP, in-memory): login 10 / 15 min, register 10 / h, forgot-password 5 / h, reset-password 10 / h, contact 5 / h, newsletter 10 / h.

## Before deploying

- Behind a reverse proxy (nginx, a load balancer), set `TRUST_PROXY=1` (number of proxies). Without it every user looks like the proxy's IP and shares one rate-limit bucket. Leave it empty locally.
- Set `NODE_ENV=production` (Secure cookies), `API_PUBLIC_URL` and `FRONTEND_URL`, a real SMTP server (`SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM`) and `CORS_ORIGIN` = the exact origin the browser uses.
- If the browser reaches the API through the Next.js rewrite, the API sees Next's address: count Next as a proxy in `TRUST_PROXY` (1 = only Next, 2 = nginx + Next), otherwise all users share one rate-limit bucket.
- Create the first admin with `npm run seed:base`; never run `npm run seed` in production (it refuses).

## Redis (optional)

Without `REDIS_URL` nothing changes: the catalog cache and the rate limits live in memory, per process. With it, both live in Redis and are shared by every API instance (and survive a restart).

```bash
docker compose up -d redis        # only adds the redis container; db/adminer/mail and the Postgres volume are untouched
# .env:  REDIS_URL=redis://localhost:6379      (then restart `npm run dev`)
redis-cli -h localhost keys 'kw:*'  # or: docker exec knowledgewave_redis redis-cli keys 'kw:*'
```

- **Catalog cache** (`src/lib/cache.ts`): JSON under `kw:catalog:<key>` with a 60 s `PX` expiry. Every write to a catalog model clears it with `SCAN` + `UNLINK` on that prefix only (never `FLUSHDB`).
- **Rate limits** (`src/middleware/rate-limit.ts`): `rate-limit-redis`, one key prefix per limiter (`kw:rl:<name>:`), so every `createLimiter` call needs a unique `name`.
- **Redis is an accelerator, not a dependency**: commands fail fast when it is unreachable (no offline queue), the cache then loads from Postgres, the limiter lets requests through (`passOnStoreError`), the problem is logged at most once every 30 s, and the client reconnects by itself.
- Sessions stay in Postgres on purpose. In production use a managed Redis with a password/TLS: `REDIS_URL=rediss://:password@host:6379`.
- Tests: `test/redis-cache.test.ts` (fake client, always runs) and `test/redis-integration.test.ts` (real server; runs only when `TEST_REDIS_URL` is set, otherwise skipped). `npm test` never uses `REDIS_URL`.

## Admin and the audit log in short

- Every `/api/admin/*` route checks the **real** user's role (`requireRealAdmin`), so an admin who is acting as a student can still use them. Course create/edit/status/delete reuse the `/api/instructor/*` endpoints (admins pass `canManage` and may pick `draft.instructorId`).
- **Audit** (`src/admin/audit.ts`, `snapshots.ts`): every change by a real admin is stored as "table[key] before -> after" **in the same transaction as the change**, so a change can never exist without its entry. Tables: `courses, categories, instructors, accounts, coupons, hiddenReviews, users` (`users` = one learner's whole record). Instructors' own edits and learners' own actions are not audited.
- **Snapshots leave out on purpose**: the password hash (no secrets in the log) and the popularity counters of courses/instructors (`rating`, `ratingCount`, `students`, `courses`). Counters move with every enrolment, so including them would make every revert a conflict.
- **Revert** `POST /admin/audit/:id/revert { force? }`: the current value must equal the entry's `after` (canonical JSON equality), otherwise `409 conflict` unless `force`. It writes `before` back, appends a `revert` entry (before/after swapped, `revertOf`), sets `revertedBy` on the original, all in one transaction; reverting a revert is redo. Entries that point to something that no longer exists (or that something now needs, e.g. an instructor profile an account still uses) answer `409 conflict`.
- What reverting a learner record does not restore: review **ratings** on the course (hiding/restoring a review never recomputes them either) and videos deleted from storage.
- **Acting as someone**: `POST /admin/act-as { userId }` / `/act-as/exit` set `sessions.actingAsUserId` (and the hint cookies). Learner actions an admin performs while acting (enrol, complete a lesson, note, wishlist, review, quiz, order, profile) are audited as `update` of `users[<learner>]` with the whole record before/after and the summary suffix ` (as <name>)` (`withActingAudit` in `src/admin/acting-audit.ts`): the action and its audit entry run in **one transaction** behind the learner's lock, so both are saved or neither is. Progress saves, note deletes, notification reads and settings are not audited.
- **Reset password** emails a random one-time password (via the mail server), signs the person out, and never writes it anywhere else.

## Logging

One JSON line per finished request on stdout (`id`, `method`, `path` without the query, `status`, `ms`, `user`), and one per unexpected error on stderr with the same `id` and the stack. Every response carries `X-Request-Id` (a sane id from a proxy is reused): when a user reports a problem, search the logs for that id. Bodies, headers, cookies and query strings are never logged. Silent when `NODE_ENV=test`.

## Docker

The `Dockerfile` builds the API image in two stages (production dependencies + generated Prisma client, then a clean runtime image without typescript/vitest/supertest; no compile step, it runs with tsx). `tsx` and `prisma` are regular dependencies for that reason. On start it applies pending migrations (`prisma migrate deploy`) and then runs the server as the non-root `node` user; `docker stop` triggers a graceful shutdown. It has been built and run: the image builds, the container starts, applies migrations and passes its health check (`GET /api/health`).

```bash
docker build -t knowledgewave-api .
docker run -d --name kw-api -p 4000:4000 \
  -e DATABASE_URL=postgresql://USER:PASS@HOST:5432/knowledgewave \
  -e CORS_ORIGIN=https://app.example.com -e FRONTEND_URL=https://app.example.com -e API_PUBLIC_URL=https://api.example.com \
  -e TRUST_PROXY=1 -e SMTP_HOST=smtp.example.com -e SMTP_PORT=587 -e SMTP_USER=... -e SMTP_PASS=... -e MAIL_FROM="KnowledgeWave <no-reply@example.com>" -e CONTACT_TO=support@example.com \
  -v kw-storage:/app/storage \
  knowledgewave-api
# first admin (once; create-only, never touches an existing one)
docker exec -e ADMIN_EMAIL=you@example.com -e ADMIN_PASSWORD='a-long-password' -e ADMIN_NAME='Your Name' kw-api npm run seed:base
```

- `NODE_ENV=production` is already set in the image; `npm run seed` (demo data, public passwords) refuses to run in it.
- `/app/storage` **must be a volume** or uploaded videos vanish with the container. Health check: `GET /api/health`.
- Mail: with no `SMTP_USER` the transport is plain SMTP (Mailpit); with `SMTP_USER`/`SMTP_PASS` it logs in and uses TLS (port 465 implicit, otherwise STARTTLS). Not tested against a real provider.

## Known limits (deliberate, with the way out)

| Limit | Why it is fine for now | Way out |
|---|---|---|
| Rate limiter and the 60 s catalog cache are **in memory, per process** unless `REDIS_URL` is set | one API process; a restart only forgets counters | set `REDIS_URL` (see "Redis"): both become shared |
| Catalog cache can serve data up to 60 s old in a write/commit race | bounded by the TTL | shorter TTL or invalidate after commit |
| Streak days of XP events are **UTC** | the server does not know the learner's timezone (watch-time days use the client's day) | send the learner's timezone and store the local day on each XP event |
| Contact/newsletter limits include a **global** cap | an attacker can use it up for an hour (nothing is lost, real people see a 429) | the front end's hidden honeypot field already stops simple bots that fill the form; someone posting straight to the API is only stopped by these limits, so add a CAPTCHA if it matters |
| Audit log list returns **all** entries | an admin screen with a few thousand rows is fine | paging (`?before=<id>&limit=`) when it grows |
| Reverting a learner record does not recompute course ratings; deleted video files are not restored | same as hiding a review | recompute counters in `replaceLearnerData` |
| Uploads: no `ffprobe`, the browser reports the duration; files on local disk | magic-byte check protects against wrong types | S3/R2 presigned URLs (the PUT step is where it plugs in) |
| An asset file is deleted as soon as the course save that dropped it commits | rolling that save back afterwards is not possible anyway | move deletion to the hourly purge |
| `/search` matches instructors and categories in memory | tiny tables | SQL when they grow |
| Mocked payments (`authorizeCard` in `src/commerce/payment.ts`) | that is the single boundary to replace | a real gateway there; the idempotency + transaction design already fits |

## Languages

Bilingual content is stored as JSONB `{ "en": "...", "ar": "..." }` (the exact API shape). The supported/required locales live in one place: `src/lib/localized.ts`. Adding a language = append it to `LOCALES` (stays optional, falls back to `en`), add its text to the backend-generated notification templates, and do the frontend side; no DB migration.

## Idempotency keys

Send `Idempotency-Key: <uuid>` (one per user intention, the same key on a retry). A repeat returns the stored response with `Idempotent-Replay: true` and does nothing twice. Same key + different request: `422 idempotencyKeyReuse`; still running: `409 requestInProgress`. Keys are per user and kept 24 h; a decline or other 4xx outcome is stored too, so after a declined card use a NEW key.

| Endpoint | Key |
|---|---|
| `POST /api/me/orders` (checkout) | **required** (`422 validation` without it) |
| `POST /api/courses/:slug/quiz-attempts` | optional |
| `PUT /api/me/progress` | optional (watch time is additive, so a retried save would double-count) |
| `POST /api/me/notes` | optional |
| `POST /api/courses/:slug/lessons/:lessonId/qa`, `POST /api/qa/:threadId/replies` | optional |
| `POST /api/instructor/courses` | optional |
| `POST /api/admin/orders/:orderId/refund` | optional (a double click with the same key answers the stored 204 instead of `422 invalid`) |

`POST /contact` and `POST /newsletter` have no key: guests have no account to scope it to. They are protected by per-IP, per-email and global rate limits, duplicate-message suppression (same sender + message within 10 minutes is sent once), and length caps. The front end's contact and newsletter forms also carry a hidden honeypot field (a bot that fills it is never sent to the API); a CAPTCHA would be the next step.

## Videos

`POST /api/uploads/videos` (`{ fileName, mimeType, sizeBytes }`) -> `PUT <uploadUrl>` with the raw bytes (header `Content-Type` = the mime type, `X-Requested-With: fetch`, `Content-Length` = the size) -> `POST /api/uploads/videos/:assetId/complete` (`{ durationSec, thumbnail? }`). Then use `{ type: "upload", assetId }` in a lesson. Playback: `<video src="/api/assets/:assetId/stream">` (Range supported; the session cookie decides who may play). Videos a course no longer uses are deleted when it is saved; unfinished uploads older than a day are purged hourly. Files live in `storage/` (git-ignored); the PUT step is the part that becomes a presigned S3/R2 URL later.

## Front end

The web app is [ahmed96-sudo/KnowledgeWave](https://github.com/ahmed96-sudo/KnowledgeWave) (Next.js). It runs on an in-browser mock by default and talks to this API in `http` mode. To run both locally:

1. Backend (this repo): `docker compose up -d`, `npx prisma migrate dev`, `npm run seed`, `npm run dev` (http://localhost:4000).
2. Front end, in `.env`: `NEXT_PUBLIC_API_MODE=http`, `API_ORIGIN=http://localhost:4000`, `NEXT_PUBLIC_UPLOAD_ORIGIN=http://localhost:4000`; run it on **port 3000**, because the API's `CORS_ORIGIN` is `http://localhost:3000`.

Things to know when connecting:
- The browser talks to the Next origin and `/api/*` is rewritten to `API_ORIGIN`. Video uploads are the exception: they go straight to the API (`NEXT_PUBLIC_UPLOAD_ORIGIN`) because Next's rewrite refuses request bodies over 10 MB.
- The session cookie is `SameSite=Lax`, so the app and the API must be on the same site (e.g. `app.example.com` and `api.example.com`).
- Every non-GET request needs `X-Requested-With: fetch`; the front end's HTTP client sends it, and the idempotency keys listed above.
