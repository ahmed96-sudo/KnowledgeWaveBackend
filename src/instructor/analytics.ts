/** The platform keeps 15% of every sale; instructors see 85% (BACKEND_SPEC §7.2). */
export const INSTRUCTOR_SHARE = 0.85;

export const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** `{ day, date, enrollments, revenue }` for each of the last `days` UTC days, oldest first, today last. Revenue in dollars (`share` = the part of each sale that counts: 85% for instructors, 1 for the platform total). */
export function dailySeries(days: number, now: Date, enrolledAt: Date[], sales: { at: Date; cents: number }[], share = INSTRUCTOR_SHARE) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const buckets = Array.from({ length: days }, (_, i) => {
    const date = new Date(today - (days - 1 - i) * 86_400_000);
    return { day: utcDay(date), date: date.toISOString(), enrollments: 0, cents: 0 };
  });
  const byDay = new Map(buckets.map((b) => [b.day, b]));
  for (const at of enrolledAt) {
    const b = byDay.get(utcDay(at));
    if (b) b.enrollments++;
  }
  for (const s of sales) {
    const b = byDay.get(utcDay(s.at));
    if (b) b.cents += s.cents;
  }
  return buckets.map(({ day, date, enrollments, cents }) => ({ day, date, enrollments, revenue: Math.round(cents * share) / 100 }));
}

export const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
export const round2 = (n: number) => Math.round(n * 100) / 100;
