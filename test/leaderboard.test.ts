// Needs the test database (docker compose up).
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { resetDb } from "./helpers/db.js";
import { agentFor, createUser } from "./helpers/users.js";

const app = createApp();
const DAY = 86_400_000;

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

const earn = (userId: string, amount: number, at = new Date()) => prisma.xpEvent.create({ data: { userId, type: "lesson", amount, at, refId: "x" } });
const board = async (email: string) => (await (await agentFor(app, email)).get("/api/me/leaderboard")).body as { id: string; name: { en: string }; xp: number; me: boolean; rank: number }[];

describe("GET /me/leaderboard", () => {
  it("ranks this week's XP, with other learners abbreviated and the caller by full name", async () => {
    const me = await createUser({ name: "Amira Student" });
    const a = await createUser({ name: "Layla Mansour" });
    const b = await createUser({ name: "Omar Haddad" });
    await earn(a.id, 300);
    await earn(b.id, 200);
    await earn(me.id, 250);

    const rows = await board(me.email);
    expect(rows.map((r) => [r.rank, r.name.en, r.xp, r.me])).toEqual([[1, "Layla M.", 300, false], [2, "Amira Student", 250, true], [3, "Omar H.", 200, false]]);
    expect(rows[1]!.id).toBe("me");
    expect(rows[0]!.id).not.toContain(a.id); // other learners' account ids stay private
  });

  it("only counts the current week, and ignores banned learners and admins", async () => {
    const me = await createUser({ name: "Me Myself" });
    const old = await createUser({ name: "Old Timer" });
    const banned = await createUser({ name: "Bad Actor", bannedAt: new Date() });
    const admin = await createUser({ name: "Some Admin", role: "admin" });
    await earn(old.id, 900, new Date(Date.now() - 14 * DAY));
    await earn(banned.id, 900);
    await earn(admin.id, 900);
    await earn(me.id, 10);

    const rows = await board(me.email);
    expect(rows.map((r) => r.name.en)).toEqual(["Me Myself"]);
  });

  it("the caller is always included, even with no XP, with their true rank", async () => {
    const me = await createUser({ name: "No Xp" });
    for (let i = 0; i < 12; i++) await earn((await createUser({ name: `Peer ${i}` })).id, 100 + i);
    const rows = await board(me.email);
    expect(rows).toHaveLength(11); // top 10 + the caller
    expect(rows.slice(0, 10).every((r) => !r.me)).toBe(true);
    expect(rows[10]).toMatchObject({ me: true, xp: 0, rank: 13, id: "me" });
    expect(rows.slice(0, 10).map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("needs a session", async () => {
    expect((await (await import("supertest")).default(app).get("/api/me/leaderboard")).status).toBe(401);
  });
});
