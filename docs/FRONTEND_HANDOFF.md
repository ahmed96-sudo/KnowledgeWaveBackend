# Frontend hand-off (backend finished)

The backend implements all of `BACKEND_SPEC.md` (Phases 1–11). This file is for whoever connects the Next.js frontend
(`knowledgewavev2`) to it. The frontend repo's own plan is `docs/CONNECT_BACKEND.md`; this file lists **what differs from that plan
now that the backend exists** (the backend was built to the frontend's behaviour; where they differed the frontend won, and the
differences are below).

> The complete, phase-by-phase prompt is in `docs/FRONTEND_SESSION_PROMPT.md`; the short version follows.

## 0. Short prompt for the frontend session (copy everything in the box)

```text
The KnowledgeWave backend is finished and lives in ../KnowledgeWaveBackend (read its README.md and docs/FRONTEND_HANDOFF.md first).
Connect this frontend to it following docs/CONNECT_BACKEND.md, with these corrections (the backend is the reality now):

1. The API base path is /api, NOT /api/v1. Change the Next rewrite (source /api/:path*, destination ${API_ORIGIN}/api/:path*),
   the fetch base in http/client.ts and the asset stream URL (/api/assets/:assetId/stream) everywhere docs/CONNECT_BACKEND.md says /api/v1.
2. http/client.ts: send `credentials: "include"` (same-origin is fine too) and header `X-Requested-With: fetch` on EVERY non-GET request,
   including the XHR PUT of the video upload and the upload "complete" call. Without it the API answers 403.
3. Implement the client side of idempotency keys exactly as docs/CONNECT_BACKEND.md §6a describes. The backend already enforces them:
   POST /me/orders REQUIRES the header (422 validation without it); quiz attempts, progress saves, notes, Q&A posts, course create and
   admin refunds honour it. After a DECLINED card use a NEW key (the backend replays the stored decline for the same key).
4. New /reset-password page (reads ?token=, asks for the new password twice, calls POST /auth/reset-password {token, next}; links expire
   after 10 minutes and work once) and make api.forgotPassword call POST /auth/forgot-password (always 204). Add en+ar messages.
5. Handle ZERO quiz questions: GET /courses/:slug/quiz returns {questions: []} for a course whose instructor wrote no quiz, and there is no
   quiz bank on a fresh server. components/player/quiz-page.tsx divides by questions.length: show a "this course has no quiz" state and hide the
   quiz step/link (curriculum sidebar, player, certificate gating if it depends on the quiz).
6. Check the homepage empty states for roadmaps and testimonials (no admin screens create them; they are empty on a fresh server).
7. While an admin acts as another user, show a notice on the change-password form: "You are acting as another user: this changes YOUR admin
   password" (the endpoint always changes the real admin's password).
8. Course-builder save errors are 422 validation with details [{step, key}] (steps basics|curriculum|quiz|pricing), not [{path, message}].
9. The quiz result screen reads result.correct (the right option per question, sent only after grading). Other learners on the leaderboard are
   "First L." and the response already contains the caller (me: true).
10. Instructor dashboard/students and the admin overview show REAL numbers only: remove the "demo numbers" notes and real:false handling in http mode.
11. Dates in JSON are strings: convert DayPoint.date with new Date() (or format from `day`).
12. Admin "reset password" now EMAILS a random password to the user: change the toast/text that says "reset to the demo password".
Keep the mock mode working (NEXT_PUBLIC_API_MODE), keep all tests green in both modes, and keep en/ar message parity.
```

## 1. Waiting list: what the frontend must do to connect (in order)

| # | Item | Where | Notes |
|---|---|---|---|
| 1 | `/api/v1` → `/api` | `next.config`, `http/client.ts`, upload/stream URLs, e2e specs | the single biggest mismatch with `docs/CONNECT_BACKEND.md` |
| 2 | `X-Requested-With: fetch` on every non-GET + `credentials` | `http/client.ts`, upload XHR, e2e `page.request` calls | CSRF defence; missing header = 403 |
| 3 | Façade + `NEXT_PUBLIC_API_MODE`, `.env.example` (`API_ORIGIN`) | `src/lib/api/*` | per `CONNECT_BACKEND.md` §1–2 |
| 4 | Auth | `login/register/logout/me/forgot/reset/change` | backend sets `kw_sid` (httpOnly) **and** the hint cookies `kw_session` / `kw_actor`; the store may keep writing them too |
| 5 | `/reset-password` page + real `forgotPassword` | new page, `api`, messages | link is `FRONTEND_URL/reset-password?token=…` |
| 6 | Catalog (read-only) | `api.*` | reviews by **slug**; `home/stats.tsx`; `generateStaticParams` |
| 7 | Learner actions | `studentApi.*` | `PUT /me/progress` needs `day` = learner's local `YYYY-MM-DD` |
| 8 | Quiz via API | `useQuiz`, `quiz-page.tsx` | zero questions state (see prompt item 5) |
| 9 | Commerce | coupon store + `POST /coupons/validate`, checkout | key **required**; card errors `cardInvalid` (422) / `cardDeclined` (402); decline test number `4000 0000 0000 0002` |
| 10 | **Idempotency keys** | `CONNECT_BACKEND.md` §6a | not optional for checkout |
| 11 | Instructor | builder save (`Draft`), status, delete, dashboard, students, questions, analytics | `{step,key}` validation details; 10 MB body limit on course saves |
| 12 | Uploads/playback | `video-field.tsx`, player | 3 steps: `POST /uploads/videos` → XHR `PUT <uploadUrl>` (raw bytes, `Content-Type`, `X-Requested-With`) → `POST …/complete {durationSec, thumbnail?}`; play `<video src="/api/assets/:id/stream">` |
| 13 | Admin | all pages, act-as, audit | see §3 |
| 14 | Remove/hide demo-only UI in production | login demo buttons, "Reset demo data" | demo accounts exist only after `npm run seed` (dev) |
| 15 | Tests in http mode | Playwright, unit | start the backend; reset the dev DB between runs (`npx prisma migrate reset --force && npm run seed`); there is **no** `/dev/reset` endpoint |

## 2. Behaviour the frontend must know (differences from the mock)

- **Errors**: `{ error: { code, message, details } }`. Codes: `invalidCredentials, unauthenticated, banned, gone, forbidden, notFound, emailTaken, conflict, cardInvalid, cardDeclined, invalid, validation, idempotencyKeyReuse, requestInProgress, tooManyRequests (429), internal (500)`. Add a toast for `tooManyRequests`. Every response carries `X-Request-Id`: show it in the error toast of a 500 ("reference …") so support can find the log line.
- **Sessions**: a banned/deleted user is rejected on the *next request* (not only the next page load); handle 401/403 `banned`/`gone` from any call, not just `checkSession`.
- **Acting as**: `POST /admin/act-as {userId}` returns the target `User`; `GET /auth/me` returns `{status, user, realUser}` (`realUser` is `null` unless acting). If the target was banned/deleted meanwhile, `/auth/me` already falls back to the real admin with `realUser: null`.
- **Money** is dollars in JSON (cents inside). **Order items** are sorted by course slug.
- **Instructor numbers** are real, so they are smaller than the mock's blended demo numbers; instructor revenue is 85% of sales, **admin overview revenue is gross** (label them differently).
- **Admin**: hiding a review does not change the course rating; unenrolling keeps the learner's progress (re-enrolling brings it back); refund removes the access the order granted unless another paid order covers it.
- **Catalog payloads** never include a course `quiz`; `GET /courses/:slug/quiz` returns questions without answers.
- **Public data is cached** 60 s server-side and cleared on every catalog write; lists can lag by a moment only in a write/commit race.
- **Leaderboard**: names of others are abbreviated, ids hashed, admins/banned excluded; top 10 + the caller's true rank.
- **Uploads**: MP4/WebM, 1 byte … 500 MB, validated by magic bytes; unfinished uploads are purged after a day; a video no course uses any more is deleted when the course is saved.

## 3. Admin screens vs endpoints (nothing new to design)

All `adminApi.*` map 1:1 to `BACKEND_SPEC.md` §8 / Appendix C. Notes for the screens:
- `UserRow` has no password data. `PATCH /admin/users/:id` can answer `emailTaken` (409) and `forbidden` (changing your own role).
- Audit page: `before`/`after` are JSON; `table` ∈ `courses, categories, instructors, accounts, coupons, hiddenReviews, users`. `POST …/revert {force?}` answers `409 conflict` when the data changed since (your existing dialog) and `422 invalid` when the entry is already reverted. Entries made while acting have `actingAs`. Reverting a revert = redo. An entry can also be refused with `409 conflict` because something it refers to changed (e.g. removing an instructor profile an account still uses): show the same dialog text or the server `message`.
- Learner actions done while acting as someone appear as `update` of `users` with the summary ending ` (as <name>)`.

## 4. Improvements worth doing in the frontend (not required to connect)

1. **Zero-quiz UX**: instructors now write quizzes in the builder; consider a hint in the builder ("Add a quiz so learners can earn a certificate/XP") and hide quiz-dependent promises elsewhere.
2. **Error reference**: show `X-Request-Id` in 500 toasts (see §2). One line in `http/client.ts`.
3. **Retry UX for idempotent calls**: for `409 requestInProgress` wait ~1 s and retry with the same key (spec'd in §6a); show "Still processing…" instead of an error.
4. **Contact / newsletter forms**: handle `429`, and add a hidden honeypot field (or a CAPTCHA) — the backend's global cap can be exhausted by a bot, which then blocks real people for up to an hour.
5. **Upload UX**: real progress from XHR, cancel button, clear messages for `type` / `empty` / `size`; tell the instructor that an unfinished upload is discarded after a day.
6. **Admin audit paging/filtering** (by table, actor, entity) — the list returns all entries; filter client-side now, server paging later.
7. **Admin clarity**: label "Revenue (gross)" on the admin overview vs "Your earnings (85%)" for instructors; a tooltip that hiding a review does not change the rating.
8. **Timezone for streaks**: send the learner's IANA timezone (e.g. in `PUT /me/progress` or a profile setting) so the backend can switch XP streak days from UTC to local — needs a small backend change when you decide to do it.
9. **Empty states** everywhere real data can be empty on a fresh server: no categories, no courses, no roadmaps, no testimonials, no orders, no instructors.
10. **Course page `generateStaticParams`**: with a real API, render course/instructor/roadmap pages on demand (or fetch slugs at build time) so new courses do not need a rebuild.
11. **Security headers & cookies in production**: serve the app and API under the same site (rewrite) so `SameSite=Lax` cookies work; set `CORS_ORIGIN` to the exact origin; HTTPS only.
12. **Accessibility/e2e in http mode**: the axe + RTL (`/ar`) checks should also run against real data (long Arabic titles, empty lists).

## 5. Backend facts you need while connecting

- Run: `docker compose up -d`, `npm install`, `npx prisma migrate dev`, `npm run seed` (dev demo data, accounts `student|instructor|admin@knowledgewave.dev` / `demo1234`), `npm run dev` → `http://localhost:4000/api/health`.
- Mail (forgot password, reset by admin, newsletter): Mailpit UI `http://localhost:8025`.
- Production notes: `NODE_ENV=production`, `TRUST_PROXY` (count Next as a hop when the browser goes through the rewrite), `CORS_ORIGIN`, `FRONTEND_URL`, `API_PUBLIC_URL`, real SMTP (`SMTP_USER/PASS`), first admin via `npm run seed:base`, **never** `npm run seed`. See the README (Before deploying, Docker, Known limits).
- **To verify when connecting**: a 500 MB upload through the Next rewrite (Next's proxy layer may buffer or limit large bodies; if it does, upload straight to the API origin; that only works if the API and the app are on the same site, e.g. `api.example.com` + `app.example.com`, because the session cookie is `SameSite=Lax`).
