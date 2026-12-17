import { and, eq, inArray, isNotNull, lte } from "drizzle-orm";
import { bookings, db } from "@lemmido/db";
import { retryDueRefunds } from "./cancellation.ts";
import { createMissedJobAlerts } from "./missed-job-alerts.ts";

// The two booking deadlines (datamodel.md, "The 48-hour payment window")

// How often the deadlines are checked
const CHECK_EVERY_MS = 60 * 1000;

// Open statuses a booking can be in before it's paid
const AWAITING_PAYMENT_STATUSES = ["awaiting_payment", "pending_approval", "quoted", "accepted"] as const;

// The database, or a transaction inside it
type Executor = Pick<typeof db, "update">;

// Applies every deadline that has passed by `now`. Safe to run repeatedly: each
// update only matches bookings that still need changing, and Postgres re-checks
// that after waiting for any row an admin has locked.
export async function applyBookingDeadlines(now = new Date(), executor: Executor = db) {
  // confirm_by: an unpaid booking can no longer be paid, so it expires and its
  // helper is released. Runs first, so a booking past both deadlines expires.
  const expired = await executor
    .update(bookings)
    .set({ approvalStatus: "expired", helperId: null, helperSource: null })
    .where(
      and(
        inArray(bookings.approvalStatus, [...AWAITING_PAYMENT_STATUSES]),
        eq(bookings.paymentStatus, "unpaid"),
        lte(bookings.confirmBy, now),
      ),
    )
    .returning({ bookingId: bookings.bookingId });

  // pay_by: the helper an admin picked (path B) stops being held. The status
  // stays, so the customer can still pay if a helper is free then.
  const released = await executor
    .update(bookings)
    .set({ helperId: null, helperSource: null })
    .where(
      and(
        eq(bookings.approvalMode, "admin"),
        inArray(bookings.approvalStatus, ["quoted", "accepted"]),
        eq(bookings.paymentStatus, "unpaid"),
        lte(bookings.payBy, now),
        isNotNull(bookings.helperId),
      ),
    )
    .returning({ bookingId: bookings.bookingId });

  return {
    expired: expired.map((row) => row.bookingId),
    released: released.map((row) => row.bookingId),
  };
}

// Checks booking deadlines and missed starts every minute while the API is running.
export function startBookingDeadlineJob() {
  const run = async () => {
    try {
      const { expired, released } = await applyBookingDeadlines();
      if (expired.length > 0) console.log(`expired unpaid bookings: ${expired.join(", ")}`);
      if (released.length > 0) console.log(`released held helpers: ${released.join(", ")}`);
      const missed = await createMissedJobAlerts();
      if (missed.length > 0) console.log(`raised missed job alerts: ${missed.map((row) => row.bookingId).join(", ")}`);
      // Refunds that failed earlier go through by themselves (cancellation.ts)
      const refunded = await retryDueRefunds();
      if (refunded.length > 0) console.log(`refunded payments on retry: ${refunded.join(", ")}`);
    } catch (error) {
      // Try again on the next check rather than taking the API down
      console.error("booking maintenance check failed:", error);
    }
  };
  void run();
  setInterval(run, CHECK_EVERY_MS);
}
