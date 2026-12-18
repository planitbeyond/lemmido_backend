import { and, asc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { bookings, bookingsAreOpen, db, users } from "@lemmido/db";
import {
  BUSINESS_TIMEZONE,
  checkAssignment,
  jobWindow,
  MAX_BOOKINGS_PER_DAY,
  MIN_NOTICE_HOURS,
  nextDay,
  SLOT_TIMES,
  WEEKLY_WINDOW_MS,
  zonedTimeToUtc,
  type Task,
  type Violation,
} from "@lemmido/shared";

// The database, or a transaction inside it, so assignment can run the check
// in the same transaction that saves the helper (R8)
type Executor = Pick<typeof db, "select">;

// How far either side of the candidate a helper's tasks can matter: 7 days, as R6 asks.
// The R5 40h cap looks furthest: 7 days back from the candidate's end, and the
// 7-day windows ending at tasks up to 7 days after it. R2–R4 and the R5 24h break
// need less (1h, 24h, 20h and 6 days).
const LOOKAROUND_MS = WEEKLY_WINDOW_MS;
const DAY_MS = 24 * 60 * 60 * 1000;

// Active helpers, lowest user id first
async function loadHelpers(executor: Executor) {
  return executor
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(eq(users.role, "employee"), isNull(users.deactivatedAt)))
    .orderBy(asc(users.id));
}

// The helpers' open bookings that reach into [from, to], as tasks sorted by start, by helper
async function loadTasks(
  executor: Executor,
  helperIds: string[],
  from: Date,
  to: Date,
  excludeBookingId?: string,
) {
  const tasksByHelper = new Map<string, Task[]>(helperIds.map((id) => [id, []]));
  if (helperIds.length === 0) return tasksByHelper;

  const rows = await executor
    .select({
      helperId: bookings.helperId,
      bookingId: bookings.bookingId,
      start: bookings.jobStartsAt,
      end: bookings.endsAt,
    })
    .from(bookings)
    .where(
      and(
        inArray(bookings.helperId, helperIds),
        inArray(bookings.approvalStatus, [...bookingsAreOpen]),
        // Only bookings reaching into the range: starting before it ends, ending after it starts
        lt(bookings.jobStartsAt, to),
        gt(bookings.endsAt, from),
        // The booking being rescheduled or reassigned doesn't clash with itself
        excludeBookingId === undefined ? undefined : ne(bookings.bookingId, excludeBookingId),
      ),
    )
    .orderBy(asc(bookings.jobStartsAt));

  for (const row of rows) {
    if (row.helperId === null) continue;
    tasksByHelper.get(row.helperId)?.push({ bookingId: row.bookingId, start: row.start, end: row.end });
  }
  return tasksByHelper;
}

// Locks the helper's users row for the rest of the transaction (R8), so two
// assignments to the same helper run one after the other and each re-check
// sees the other's booking. Returns false when the id isn't an active helper.
export async function lockActiveHelper(executor: Executor, helperId: string): Promise<boolean> {
  const [helper] = await executor
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, helperId), eq(users.role, "employee"), isNull(users.deactivatedAt)))
    .for("update")
    .limit(1);
  return helper !== undefined;
}

// Why this helper can't take the candidate task. Empty = they can.
export async function checkHelperAvailability(
  helperId: string,
  candidate: Task,
  executor: Executor = db,
): Promise<Violation[]> {
  const tasksByHelper = await loadTasks(
    executor,
    [helperId],
    new Date(candidate.start.getTime() - LOOKAROUND_MS),
    new Date(candidate.end.getTime() + LOOKAROUND_MS),
    candidate.bookingId,
  );
  return checkAssignment(candidate, tasksByHelper.get(helperId) ?? []);
}

// The active helpers who can take the candidate task, lowest user id first
export async function findAvailableHelpers(candidate: Task, executor: Executor = db) {
  const helpers = await loadHelpers(executor);
  const tasksByHelper = await loadTasks(
    executor,
    helpers.map((helper) => helper.id),
    new Date(candidate.start.getTime() - LOOKAROUND_MS),
    new Date(candidate.end.getTime() + LOOKAROUND_MS),
    candidate.bookingId,
  );
  return helpers.filter(
    (helper) => checkAssignment(candidate, tasksByHelper.get(helper.id) ?? []).length === 0,
  );
}

// Business-local pickup times (HH:MM) on each day from `fromDay` to `toDay` (YYYY-MM-DD,
// both included) when at least one helper could take the job: free from leaving base
// (`leadMs` before the pickup) for `taskMs`, over `days` days, the same window saving
// the booking checks (jobWindow). The same check for auto-approved and admin-approved
// jobs: a job over the limits (over 9h, or several days) is held to checkAssignment's
// rules for one. Times inside the notice period are left out. With `firstOnly`, stops at each day's first free time,
// which is all the calendar needs to know a day can be picked.
// Showing a time doesn't hold a helper: submit and assignment check again.
export async function freeStartTimes(
  fromDay: string,
  toDay: string,
  { taskMs, leadMs = 0, days = 1 }: { taskMs: number; leadMs?: number; days?: number },
  { firstOnly = false, executor = db }: { firstOnly?: boolean; executor?: Executor } = {},
) {
  const rangeStart = zonedTimeToUtc(fromDay, "00:00", BUSINESS_TIMEZONE).getTime();
  const rangeEnd = zonedTimeToUtc(nextDay(toDay), "00:00", BUSINESS_TIMEZONE).getTime();
  // How far past its pickup a job can end
  const spanMs = taskMs + (days - 1) * DAY_MS;
  const helpers = await loadHelpers(executor);
  // One query for the whole range, rather than one per time
  const tasksByHelper = await loadTasks(
    executor,
    helpers.map((helper) => helper.id),
    new Date(rangeStart - leadMs - LOOKAROUND_MS),
    new Date(rangeEnd + spanMs + LOOKAROUND_MS),
  );
  const earliestStart = Date.now() + MIN_NOTICE_HOURS * 60 * 60 * 1000;

  const freeTimes = new Map<string, string[]>();
  for (let day = fromDay; day <= toDay; day = nextDay(day)) {
    const dayStart = zonedTimeToUtc(day, "00:00", BUSINESS_TIMEZONE).getTime();
    // Each helper's tasks that can matter on this day, so each time checks a short list.
    // Extra tasks never change the result; missing ones would.
    const nearby = [...tasksByHelper.values()].map((tasks) =>
      tasks.filter(
        (task) =>
          task.end.getTime() > dayStart - leadMs - LOOKAROUND_MS &&
          task.start.getTime() < dayStart + DAY_MS + spanMs + LOOKAROUND_MS,
      ),
    );

    const times: string[] = [];
    for (const time of SLOT_TIMES) {
      const start = zonedTimeToUtc(day, time, BUSINESS_TIMEZONE);
      if (start.getTime() < earliestStart) continue;
      const candidate = jobWindow(start, leadMs, taskMs, days);
      if (nearby.some((tasks) => checkAssignment(candidate, tasks).length === 0)) {
        times.push(time);
        if (firstOnly) break;
      }
    }
    freeTimes.set(day, times);
  }
  return freeTimes;
}

// How many open bookings each day from `from` to `to` has (YYYY-MM-DD, India time, both
// included), in order, with 0 for a day without any. A booking counts once on every day
// from its date_time to its ends_at, so a 3-day job counts on 3 days.
export async function bookingsPerDay(from: string, to: string, executor: Pick<typeof db, "execute"> = db) {
  const { rows } = await executor.execute<{ day: string; count: number }>(sql`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, COUNT(${bookings.bookingId})::int AS count
    FROM generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') AS day
    LEFT JOIN ${bookings}
      ON ${inArray(bookings.approvalStatus, [...bookingsAreOpen])}
      AND day::date BETWEEN (${bookings.dateTime} AT TIME ZONE ${BUSINESS_TIMEZONE})::date
                        AND (${bookings.endsAt} AT TIME ZONE ${BUSINESS_TIMEZONE})::date
    GROUP BY day
    ORDER BY day
  `);
  return rows;
}

// The days in that range that can't take another booking
export async function fullDays(from: string, to: string, executor?: Pick<typeof db, "execute">) {
  const days = await bookingsPerDay(from, to, executor);
  return days.filter(({ count }) => count >= MAX_BOOKINGS_PER_DAY).map(({ day }) => day);
}
