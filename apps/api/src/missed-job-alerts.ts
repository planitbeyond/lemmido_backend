import { and, asc, eq, inArray, isNotNull, isNull, lte, notExists } from "drizzle-orm";
import { adminAlerts, bookings, db } from "@lemmido/db";

const KIND = "job_not_started";

export async function createMissedJobAlerts(now = new Date()) {
  return db.transaction(async (tx) => {
    const existing = tx
      .select({ id: adminAlerts.alertId })
      .from(adminAlerts)
      .where(and(eq(adminAlerts.bookingId, bookings.bookingId), eq(adminAlerts.kind, KIND)));

    const candidates = await tx
      .select({ bookingId: bookings.bookingId, helperId: bookings.helperId })
      .from(bookings)
      .where(and(
        eq(bookings.approvalStatus, "confirmed"),
        eq(bookings.jobStatus, "scheduled"),
        lte(bookings.endsAt, now),
        isNotNull(bookings.helperId),
        notExists(existing),
      ))
      .orderBy(asc(bookings.endsAt), asc(bookings.bookingId))
      .limit(200)
      .for("update", { skipLocked: true });
    if (candidates.length === 0) return [];

    // Recheck in a fresh statement after taking the booking locks. This also
    // keeps a dismissed alert from being recreated on later worker runs.
    const alreadyAlerted = await tx
      .select({ bookingId: adminAlerts.bookingId })
      .from(adminAlerts)
      .where(and(eq(adminAlerts.kind, KIND), inArray(adminAlerts.bookingId, candidates.map((row) => row.bookingId))));
    const alertedIds = new Set(alreadyAlerted.map((row) => row.bookingId));
    const values = candidates.flatMap<typeof adminAlerts.$inferInsert>(({ bookingId, helperId }) => {
      if (helperId === null || alertedIds.has(bookingId)) return [];
      return [{
        bookingId,
        helperId,
        kind: KIND,
        message: "The scheduled end time passed and the helper has not marked the job as started.",
        createdAt: now,
      }];
    });
    if (values.length === 0) return [];

    return tx.insert(adminAlerts).values(values).returning({ bookingId: adminAlerts.bookingId });
  });
}

export async function resolveMissedJobAlert(
  executor: Pick<typeof db, "update">,
  bookingId: string,
  resolution: "job_started" | "cancelled",
  resolvedAt: Date,
  resolvedBy: string | null = null,
) {
  await executor.update(adminAlerts)
    .set({ resolution, resolvedAt, resolvedBy })
    .where(and(eq(adminAlerts.bookingId, bookingId), eq(adminAlerts.kind, KIND), isNull(adminAlerts.resolvedAt)));
}
