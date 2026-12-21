import { sha256 } from "../lib/hash.js";
import { prisma } from "../lib/prisma.js";

export const TOP_N = 10;

/** Monday 00:00 UTC of the week containing `d` (the learner's timezone is unknown, so the week is in UTC). */
export function weekStartUtc(d: Date) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x;
}

/** "Layla Mansour" -> "Layla M." so other learners' full names are not shown to everybody. */
export function abbreviate(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] ?? "";
  return `${parts[0]} ${[...parts[parts.length - 1]!][0]}.`;
}

/** Learners who may appear in the ranking: active accounts, not admins. */
const visibleUser = { bannedAt: null, deletedAt: null, role: { not: "admin" } } as const;

export type LeaderboardEntry = { id: string; name: { en: string; ar: string }; xp: number; me: boolean; rank: number };

/** Weekly XP of the top learners plus the caller (who keeps their true rank even outside the top). */
export async function leaderboard(userId: string, now = new Date()): Promise<LeaderboardEntry[]> {
  const where = { at: { gte: weekStartUtc(now) }, user: visibleUser };
  const top = await prisma.xpEvent.groupBy({
    by: ["userId"],
    where,
    _sum: { amount: true },
    having: { amount: { _sum: { gt: 0 } } },
    orderBy: [{ _sum: { amount: "desc" } }, { userId: "asc" }],
    take: TOP_N,
  });
  const names = new Map((await prisma.user.findMany({ where: { id: { in: top.map((t) => t.userId) } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const me = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });

  const entries: LeaderboardEntry[] = top.map((t, i) => {
    const mine = t.userId === userId;
    const name = mine ? me.name : abbreviate(names.get(t.userId) ?? "");
    // other learners get a hashed id: their account ids are not for other learners to see
    return { id: mine ? "me" : sha256(t.userId).slice(0, 12), name: { en: name, ar: name }, xp: t._sum.amount ?? 0, me: mine, rank: i + 1 };
  });
  if (!entries.some((e) => e.me)) {
    const myXp = (await prisma.xpEvent.aggregate({ where: { userId, at: where.at }, _sum: { amount: true } }))._sum.amount ?? 0;
    // ponytail: counts everyone above the caller by loading their ids; fine until thousands of learners earn XP in one week
    const above = await prisma.xpEvent.groupBy({ by: ["userId"], where, having: { amount: { _sum: { gt: myXp } } } });
    entries.push({ id: "me", name: { en: me.name, ar: me.name }, xp: myXp, me: true, rank: above.length + 1 });
  }
  return entries;
}
