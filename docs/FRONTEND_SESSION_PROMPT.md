# Prompt for the frontend session: connect KnowledgeWave to its backend and improve it

> How to use: open Claude Code in the **frontend** repo (`knowledgewavev2`) and paste the whole text below the line, or say
> "read ../KnowledgeWaveBackend/docs/FRONTEND_SESSION_PROMPT.md and do what it says". The backend repo is finished and committed.
> Work in phases, stop after each one with a summary, and wait for "go" (the owner reviews and commits each phase).

---

You are connecting the finished KnowledgeWave frontend (this repo: Next.js, bilingual en/ar, roles student/instructor/admin, currently a
browser-only mock) to its finished backend at `../KnowledgeWaveBackend`. Read these first, in this order:

1. `../KnowledgeWaveBackend/README.md` (run it, auth, admin/audit, idempotency table, known limits)
2. `../KnowledgeWaveBackend/docs/FRONTEND_HANDOFF.md` (differences from the mock, screens vs endpoints)
3. `docs/CONNECT_BACKEND.md` in this repo (the original plan) and `docs/BACKEND_SPEC.md` (the contract, Appendix C = function → endpoint map)

**Where they disagree, the list below wins over `CONNECT_BACKEND.md`** (the backend was built after that file was written).
If the backend and this frontend's behaviour disagree on anything not listed here, tell the owner instead of guessing.

## Working rules
- Phases below; at the end of each: run `npm run typecheck`, `npm run lint`, `npm test` (and e2e when the phase says so), summarise what changed,
  list anything surprising, and wait for "go". Do not push; commit locally per phase only if the owner asked in this session.
- Keep the mock working (`NEXT_PUBLIC_API_MODE=mock` default, `http` for the backend). Keep every exported name/signature of `lib/api` so hooks and
  components do not change. Keep en/ar message parity (a test enforces it) and the a11y tests green.
- Minimal changes to components; do not redesign. Explain trade-offs in plain language; ask before changing behaviour the UI defines.
- Never run destructive commands against the owner's database. The backend's dev DB reset is `npx prisma migrate reset --force && npm run seed` in the
  backend repo, only if the owner asks.

## Run the backend (owner runs it; you only need it up for http mode and e2e)
`cd ../KnowledgeWaveBackend && docker compose up -d && npm install && npx prisma migrate dev && npm run seed && npm run dev` → `http://localhost:4000/api/health`.
Demo accounts after `npm run seed` (password `demo1234`): `student@`, `instructor@`, `admin@knowledgewave.dev`. Mail UI (Mailpit): `http://localhost:8025`.
Card `4242 4242 4242 4242` succeeds, `4000 0000 0000 0002` is declined.

## Phase 1 — HTTP layer, façade, auth
1. Move current `lib/api/{index,student,instructor,admin}.ts` into `lib/api/mock/`, add the façade chosen by `NEXT_PUBLIC_API_MODE` (CONNECT_BACKEND §1).
2. `lib/api/http/client.ts`:
   - Base path is **`/api`** (NOT `/api/v1`). Next rewrite: `source: "/api/:path*"` → `${API_ORIGIN}/api/:path*` (only in http mode). Add `API_ORIGIN`
     and `NEXT_PUBLIC_API_MODE` to `.env.example`.
   - Every request `credentials: "include"` (same-origin through the rewrite also works). Every **non-GET** request sends `X-Requested-With: fetch`
     (the API answers 403 `forbidden` without it; the browser adds `Origin` itself and the backend requires it to equal its `CORS_ORIGIN`).
   - Errors: body is `{ error: { code, message, details } }`; throw the existing `ApiError` with `code`. Codes: `invalidCredentials, unauthenticated, banned, gone,
     forbidden, notFound, emailTaken, conflict, cardInvalid, cardDeclined, invalid, validation, idempotencyKeyReuse, requestInProgress, tooManyRequests, internal`.
     Keep `details` on the error (the course builder needs it). Keep the `X-Request-Id` response header on the error object (used in Phase 6).
   - 204 → `undefined`. Convert date strings that the mock represented as `Date` (`DayPoint.date`) with `new Date()`.
3. Auth: `login, register, logout, checkSession (GET /auth/me), changePassword, forgotPassword (POST /auth/forgot-password, always 204)`.
   `GET /auth/me` → `{ status: "ok", user, realUser }` (`realUser` null unless an admin is acting). The backend sets the httpOnly `kw_sid` cookie **and** the hint
   cookies `kw_session=<role>` / `kw_actor=admin` itself; the store may keep writing them too (harmless). A banned/deleted user is rejected on the **next request**
   (401/403 with code `banned`/`gone` from ANY call): handle that globally (sign out + toast), not only in `SessionGuard`.
4. New page `/[locale]/reset-password?token=…`: new password twice (min 8), `POST /auth/reset-password { token, next }` → 204, then sign-in link. Errors: `invalid`
   (expired/used token) → friendly message "link expired, request a new one". Links expire after **10 minutes** and work once. Add en+ar messages and a link from the forgot-password page.
5. Acting as: `POST /admin/act-as { userId }` (returns the target `User`) and `POST /admin/act-as/exit` (returns the real admin); make the store functions async, rebuild
   `{ user, realUser }` from `/auth/me` on page load. `/admin/*` stays reachable while acting. On the **change-password form, while acting**, show a notice:
   "You are acting as another user: this changes YOUR admin password" (the endpoint always changes the real user's password; there is no admin settings page).

## Phase 2 — catalog (read-only) and learner
1. `listCourses … search` per BACKEND_SPEC §5. Reviews are fetched **by slug** (`GET /courses/:slug/reviews`): change `useReviews(course?.id)` to pass the slug.
2. `components/home/stats.tsx` counts from the API; `generateStaticParams` on course/instructor/roadmap/learn pages: fetch slugs at build time or render on demand.
3. `studentApi.*` → `/me/*`: `getData` = `GET /me/learning`; `savePosition` = `PUT /me/progress` and **must send `day`** (learner's local `YYYY-MM-DD`, `dayKey(new Date())`);
   enroll only free courses (paid ones are bought at checkout); notes, wishlist (`PUT/DELETE /me/wishlist/:slug`), notifications, review (`PUT /me/reviews/:slug`),
   profile, settings, leaderboard (`GET /me/leaderboard`: others are shown as "First L.", the response already contains the caller with `me: true`), Q&A.
4. Keep returning the same shapes the UI consumes: `Effects`; `completeLesson` → `{…effects, certificateId, courseCompleted}`; `checkout` → `{order, effects}`; `submitQuiz` → `{effects, attempt, result}`.
5. **Remove the direct couplings** listed in CONNECT_BACKEND §5 (components that import `@/lib/db`, `@/lib/data/*`, `@/lib/mock-data`, `@/lib/storage`), otherwise http mode silently reads mock data.

## Phase 3 — quiz, commerce, **idempotency keys**
1. Quiz: `useQuiz(slug)` → `GET /courses/:slug/quiz` (questions **without** answers). Submit `POST /courses/:slug/quiz-attempts {answers, durationSec}`; the review screen
   reads `result.correct` (the right option per question, sent only after grading). **Handle ZERO questions**: a course without a quiz returns `{ questions: [] }` and a
   fresh server has no quiz bank. `components/player/quiz-page.tsx` divides by `questions.length` and has no empty state: show "this course has no quiz", hide the quiz
   step/link (curriculum sidebar, player, and any certificate/XP promise that depends on it).
2. Commerce: coupon becomes async (`POST /coupons/validate {code}` → `{code, percent}`, 404 for unknown/inactive/deleted); cart store holds `{code, percent}`; the server recomputes
   everything at checkout. Checkout `POST /me/orders {slugs, card, coupon?}`: errors `cardInvalid` (422), `cardDeclined` (402), `invalid` (empty/all-free/already-owned cart).
3. **Idempotency keys — implement exactly `CONNECT_BACKEND.md` §6a** (client option, `useIdempotencyKey`, in-flight guards, tests). The backend already enforces them:
   `POST /me/orders` **requires** the header (422 `validation` without it); quiz attempts, `PUT /me/progress`, notes, Q&A posts, `POST /instructor/courses` and admin refunds honour it.
   Same key + same request = stored answer (header `Idempotent-Replay: true`); same key + different request = 422 `idempotencyKeyReuse`; still running = 409 `requestInProgress`
   (wait ~1 s, retry with the same key). Keys are 8–128 chars `[A-Za-z0-9_.:-]`, kept 24 h. **After a declined card use a NEW key** (the decline is stored for the old one).
   Contact and newsletter have no key (guests): they are rate-limited instead.

## Phase 4 — instructor, uploads, admin
1. Instructor: `GET/POST /instructor/courses`, `GET/PUT /instructor/courses/:slug`, `PATCH …/status`, `DELETE`, dashboard, students, questions, analytics (BACKEND_SPEC §7).
   Course-builder saves can fail with 422 `validation` whose `details` are `{ step, key }` (steps `basics|curriculum|quiz|pricing`), not `{ path, message }`: map them to the builder's
   step errors. Remove the "demo numbers" notes and `real: false` handling in http mode: dashboards show **real** numbers (smaller than the mock's blended ones).
2. Uploads (BACKEND_SPEC §9), behind the same `uploadVideo(file, onProgress)` signature: `POST /uploads/videos {fileName, mimeType, sizeBytes}` → `{assetId, uploadUrl, method, headers}`;
   `XMLHttpRequest PUT uploadUrl` with the raw file, header `Content-Type` = the mime type and **`X-Requested-With: fetch`**; then `POST /uploads/videos/:assetId/complete {durationSec, thumbnail?}`.
   Use `{type:"upload", assetId}` in the lesson; playback `<video src="/api/assets/:assetId/stream">` (Range supported, session cookie decides access). MP4/WebM, 1 byte–500 MB; show
   clear messages for `type/empty/size`. Unfinished uploads are discarded after a day. **Verify a 500 MB upload through the Next rewrite**; if Next buffers/limits it, upload to the API origin
   directly (works only when app and API share a site, e.g. `app.example.com` + `api.example.com`, because the session cookie is `SameSite=Lax`).
3. Admin (`adminApi.*` ↔ BACKEND_SPEC §8, nothing new to design):
   - Replace `allCourses()` uses in `users.tsx` / `orders-reviews.tsx` with `useAdminCourses()`.
   - Audit page: `before`/`after` are JSON; `POST /admin/audit/:id/revert {force?}` → 409 `conflict` when the data changed since (your existing dialog; also used when something the entry refers to
     changed, e.g. an instructor profile an account still uses: show the server `message`), 422 `invalid` when already reverted. Reverting a revert = redo.
   - Reset password now **emails a random password** to the user (Mailpit in dev): change the toast/text "Password reset to the demo password" (en+ar).
   - `PATCH /admin/users/:id` can answer `emailTaken` (409) and `forbidden` (changing your own role / banning or deleting yourself).
   - Admin overview revenue is **gross**; instructor revenue is 85% of sales: label them differently. Hiding a review does not change the course rating; unenrolling keeps progress.
4. Hide demo-only UI when not demo: login demo buttons (`NEXT_PUBLIC_DEMO_ACCOUNTS`), "Reset demo data" (there is no `/dev/reset` endpoint).

## Phase 5 — tests and verification
- Unit: http client (request shapes, `ApiError` mapping, same key re-sent on retry), `useIdempotencyKey`, quiz zero-question state, reset-password page.
- e2e (Playwright): run the same specs in both modes (`PW_API_MODE=http`); log in through the API in `signInAs`; isolate runs by unique users or by the owner resetting the dev DB; skip demo-only specs
  in http mode; double-click Pay → exactly one order.
- Manual checklist: CONNECT_BACKEND §9 plus: banned user is signed out on their next request; reset-password email link works once and expires after 10 minutes; acting-as banner + `/admin` still
  reachable + change-password notice; revert/redo/conflict dialogs; a course with no quiz; fresh server with no roadmaps/testimonials/courses (empty states); `/ar` RTL with real data.

## Phase 6 — improvements (do after everything works; each is small)
1. Show the `X-Request-Id` of a failed request in the 500 error toast ("Reference: …") so support can find it in the server log.
2. `429 tooManyRequests` toast (en+ar). Contact and newsletter forms: add a hidden honeypot field (or a CAPTCHA) — the backend's global cap can be used up by a bot.
3. `409 requestInProgress` → "Still processing…" and an automatic retry with the same key instead of an error.
4. Upload UX: real progress, cancel, "unfinished uploads are discarded after a day".
5. Admin audit: client-side filters (table, actor, entity) and paging; the API returns the whole list today (server paging can be added later).
6. Empty states everywhere real data can be empty on a fresh server: no categories/courses/roadmaps/testimonials/orders/instructors.
7. Builder hint: "add a quiz so learners can test themselves" (quizzes are written by instructors; there is no default bank).
8. Streak accuracy (optional, needs a small backend change first): send the learner's IANA timezone so XP streak days can use the local day instead of UTC.

## Things not to change
Component structure and routes, the `{en, ar}` content model, the pure display functions in `lib/learning/*` (`computeStats, BADGES, courseProgress, levelFromXp`, card validation), the i18n parity and a11y tests,
the `ApiError` codes.

## Deployment notes to hand back to the owner at the end
`NODE_ENV=production`; `CORS_ORIGIN` = the exact browser origin; `TRUST_PROXY` must count Next as a proxy hop when the browser goes through the rewrite (otherwise all users share one rate-limit bucket);
`FRONTEND_URL`, `API_PUBLIC_URL`; real SMTP (`SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM`); first admin via `npm run seed:base` (never `npm run seed` in production); HTTPS only; the backend `Dockerfile`
has been built and health-checked, and `/app/storage` must be a volume.
