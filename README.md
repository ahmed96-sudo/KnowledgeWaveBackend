# KnowledgeWave Backend

Express 5 + TypeScript + Prisma 7 + PostgreSQL. Contract: [`BACKEND_SPEC.md`](./BACKEND_SPEC.md). All routes are under **`/api`** (no `/v1`).

## Run it

```bash
cp .env.example .env            # first time only
docker compose up -d            # Postgres :5432, Adminer :8080, Mailpit :8025 (UI) / :1025 (SMTP)
npm install
npx prisma migrate dev          # applies prisma/migrations to the dev DB
npm run seed                    # DEV ONLY: demo catalog, demo accounts, coupons, demo student history (safe to run again)
npm run dev                     # http://localhost:4000/api/health
npm test                        # Vitest + Supertest (uses the knowledgewave_test DB)
```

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

On a fresh server everything else (categories, courses, coupons...) is created from the admin screens. **There is no quiz bank on a fresh server**: courses without their own quiz have no quiz (see the frontend list below). Roadmaps and testimonials have no admin screens either, so they start empty.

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
src/uploads/         video upload flow, authorised streaming with Range support, cleanup of unused videos
src/auth/            sessions, passwords, register/login/logout/me, change + reset password   (routes → controller → service)
src/site/            contact form + newsletter                                                  (routes → controller → service)
src/lib/             errors (ApiError + codes), prisma client, mail (nodemailer → Mailpit), money, slug, localized, purge
src/middleware/      validate (Zod), csrf, auth guards (requireAuth / requireRole / requireRealAdmin), rate limits, errors
src/schemas/         Zod contracts copied from the frontend (BACKEND_SPEC Appendix A)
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
- Reviews and progress require enrolment. Paid courses are enrolled by checkout (Phase 7), except by a real admin.

## Auth in short

- Session cookie `kw_sid` (httpOnly, SameSite=Lax, Secure in production, 7-day rolling expiry). The DB stores only its SHA-256 hash, so deleting the row (logout, ban, password change) ends the session immediately.
- Readable hint cookies `kw_session=<role>` and `kw_actor=admin` are set/cleared with it for the Next proxy; the API never trusts them.
- CSRF: every non-GET request must send `X-Requested-With: fetch`, and if it carries an `Origin` header (browsers always do) it must equal `CORS_ORIGIN`; otherwise `403 forbidden`. Requests without `Origin` (curl, server-to-server) only need the header. No frontend change beyond the header: browsers add `Origin` themselves.
- `POST /auth/change-password` always changes the **real** signed-in user's password (an admin acting as a student changes their own).
- Password reset: `POST /auth/forgot-password` always answers 204 and emails a link (valid 10 minutes, single use, newest link wins) to `FRONTEND_URL/reset-password?token=…`; `POST /auth/reset-password { token, next }` sets the password and ends all sessions.
- Rate limits (per IP, in-memory): login 10 / 15 min, register 10 / h, forgot-password 5 / h, reset-password 10 / h, contact 5 / h, newsletter 10 / h.

## Before deploying

- Behind a reverse proxy (nginx, a load balancer), set `TRUST_PROXY=1` (number of proxies). Without it every user looks like the proxy's IP and shares one rate-limit bucket. Leave it empty locally.
- Set `NODE_ENV=production` (Secure cookies), `API_PUBLIC_URL` and `FRONTEND_URL`.

## Languages

Bilingual content is stored as JSONB `{ "en": "...", "ar": "..." }` (the exact API shape). The supported/required locales live in one place: `src/lib/localized.ts`. Adding a language = append it to `LOCALES` (stays optional, falls back to `en`), add its text to the backend-generated notification templates, and do the frontend side; no DB migration.

## Idempotency keys (for the frontend session)

Send `Idempotency-Key: <uuid>` (one per user intention, the same key on a retry). A repeat returns the stored response with `Idempotent-Replay: true` and does nothing twice. Same key + different request: `422 idempotencyKeyReuse`; still running: `409 requestInProgress`. Keys are per user and kept 24 h; a decline or other 4xx outcome is stored too, so after a declined card use a NEW key.

| Endpoint | Key |
|---|---|
| `POST /api/me/orders` (checkout) | **required** (`422 validation` without it) |
| `POST /api/courses/:slug/quiz-attempts` | optional |
| `PUT /api/me/progress` | optional (watch time is additive, so a retried save would double-count) |
| `POST /api/me/notes` | optional |
| `POST /api/courses/:slug/lessons/:lessonId/qa`, `POST /api/qa/:threadId/replies` | optional |
| `POST /api/instructor/courses` | optional |
| `POST /api/admin/orders/:orderId/refund` | optional (arrives with the admin phase) |

`POST /contact` and `POST /newsletter` have no key: guests have no account to scope it to. They are protected by per-IP, per-email and global rate limits, duplicate-message suppression (same sender + message within 10 minutes is sent once), and length caps. A CAPTCHA or a hidden honeypot field in the form would be the next step and is frontend work.

## Videos

`POST /api/uploads/videos` (`{ fileName, mimeType, sizeBytes }`) -> `PUT <uploadUrl>` with the raw bytes (header `Content-Type` = the mime type, `X-Requested-With: fetch`, `Content-Length` = the size) -> `POST /api/uploads/videos/:assetId/complete` (`{ durationSec, thumbnail? }`). Then use `{ type: "upload", assetId }` in a lesson. Playback: `<video src="/api/assets/:assetId/stream">` (Range supported; the session cookie decides who may play). Videos a course no longer uses are deleted when it is saved; unfinished uploads older than a day are purged hourly. Files live in `storage/` (git-ignored); the PUT step is the part that becomes a presigned S3/R2 URL later.

## Frontend work still to do (when the backend is finished)

1. Switch the frontend's `/api/v1` to `/api` (Next rewrite, fetch base, asset stream URL in `docs/CONNECT_BACKEND.md`).
2. Send `X-Requested-With: fetch` on every non-GET request, and `credentials: "include"` on every request.
3. Add a `/reset-password` page + `api.resetPassword`, and make `api.forgotPassword` call the real endpoint (links in the email expire after 10 minutes).
4. While acting as another user, show a notice on the change-password form: "You are acting as another user: this changes your admin password" (the endpoint changes the real admin's password). There is no admin settings page today.
5. Client side of `Idempotency-Key` headers (`docs/CONNECT_BACKEND.md` §6a).
6. **Handle zero quiz questions.** On a fresh server there is no quiz bank, so a course without its own quiz returns `{ questions: [] }` from `GET /courses/:slug/quiz`. `components/player/quiz-page.tsx` divides by `questions.length` (progress bar, time limit) and has no empty state: hide the quiz step / show "this course has no quiz" when the list is empty (also the quiz link in `curriculum-sidebar.tsx` and the player). Instructors write quizzes in the course builder.
7. Course-builder saves can fail with `422 validation` whose `details` are `{ step, key }` pairs (the builder's steps `basics`, `curriculum`, `quiz`, `pricing`), not `{ path, message }`.
8. The quiz result screen reads `result.correct` (the right option of each question, sent only after grading); the leaderboard shows other learners as "First L."; the instructor dashboard and students list now show real numbers only (smaller than the mock's blended demo data).
9. The video upload helper must send `X-Requested-With: fetch` on the `PUT` and the `complete` call.
10. Check the homepage empty states for **roadmaps and testimonials** (no admin screens exist for them, so they start empty on a fresh server).
