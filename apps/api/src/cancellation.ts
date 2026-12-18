import { and, asc, eq, lt } from "drizzle-orm";
import { bookings, db, payments } from "@lemmido/db";
import { resolveMissedJobAlert } from "./missed-job-alerts.ts";
import { razorpayConfigured, refundPayment } from "./razorpay.ts";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// A customer who cancels this long or more before the service time gets their money
// back in full; closer to it, nothing is refunded. An admin's cancellation is always
// refunded (it's never the customer's doing), and an admin can refund any paid,
// cancelled booking with POST /admin/bookings/:id/refund.
//
// Refunds are automatic: made through Razorpay the moment the booking is cancelled,
// and one that fails (refund_due) is tried again by the per-minute maintenance job
// (retryDueRefunds) until it goes through.
export const REFUND_CUTOFF_HOURS = 48;
const HOUR_MS = 60 * 60 * 1000;

export function refundableOnCancel(serviceTime: Date, now = new Date()) {
  return serviceTime.getTime() - now.getTime() >= REFUND_CUTOFF_HOURS * HOUR_MS;
}

// open booking ──cancel──▶ cancelled, and its helper released (helper_id = NULL).
// Any missed-job alert on it is closed. Run inside the caller's transaction, which
// has checked the booking can be cancelled.
export async function cancelBooking(
  tx: Tx,
  { bookingId, by, reason, at = new Date() }: { bookingId: string; by: string; reason: string | null; at?: Date },
) {
  await tx
    .update(bookings)
    .set({
      approvalStatus: "cancelled",
      cancelledAt: at,
      cancelledBy: by,
      cancellationReason: reason,
      helperId: null,
      helperSource: null,
      updatedAt: at,
    })
    .where(eq(bookings.bookingId, bookingId));
  await resolveMissedJobAlert(tx, bookingId, "cancelled", at, by);
}

export type RefundResult =
  // Sent back through Razorpay (now or earlier)
  | { status: "refunded"; amount: number; currency: string }
  // Owed, but Razorpay couldn't do it now (or isn't set up): an admin tries again
  | { status: "due"; amount: number; currency: string; error: string }
  // Nothing was paid through Razorpay for it
  | { status: "none" };

// How long a failed refund waits before the maintenance job tries it again
const RETRY_AFTER_MS = 10 * 60 * 1000;
// Refunds tried per run, so a Razorpay outage doesn't hold the job up
const RETRIES_PER_RUN = 10;

// Tries again every refund that's owed (payments.outcome refund_due) and hasn't been
// tried in the last RETRY_AFTER_MS: a refund that failed on cancelling, or money taken
// for a booking that couldn't go ahead. Returns the payments refunded this time.
export async function retryDueRefunds(now = new Date()): Promise<string[]> {
  if (!razorpayConfigured()) return [];
  const due = await db
    .select({ paymentId: payments.paymentId, bookingId: payments.bookingId, amount: payments.amount, reason: payments.reason })
    .from(payments)
    .where(and(eq(payments.outcome, "refund_due"), lt(payments.updatedAt, new Date(now.getTime() - RETRY_AFTER_MS))))
    .orderBy(asc(payments.updatedAt))
    .limit(RETRIES_PER_RUN);
  const refunded: string[] = [];
  for (const payment of due) {
    // The first reason given, without any "Refund failed" note added since
    const reason = (payment.reason ?? "Refund owed").split(". Refund failed:")[0]!.split(". Razorpay isn't set up")[0]!;
    try {
      await refundPayment(payment.paymentId, payment.amount, { booking_id: payment.bookingId, reason: reason.slice(0, 250) });
      await db
        .update(payments)
        .set({ outcome: "refunded", reason, updatedAt: new Date() })
        .where(eq(payments.paymentId, payment.paymentId));
      refunded.push(payment.paymentId);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`Refund retry of ${payment.paymentId} for ${payment.bookingId} failed: ${error}`);
      // Waits RETRY_AFTER_MS before the next try
      await db
        .update(payments)
        .set({ reason: `${reason}. Refund failed: ${error}`, updatedAt: new Date() })
        .where(eq(payments.paymentId, payment.paymentId));
    }
  }
  return refunded;
}

// Refunds a booking's payment in full through Razorpay and records it on the payment
// (payments.outcome refunded, or refund_due when Razorpay fails). Safe to call again.
export async function refundBooking(bookingId: string, reason: string): Promise<RefundResult> {
  const [booking] = await db
    .select({ paymentStatus: bookings.paymentStatus, paymentRef: bookings.paymentRef })
    .from(bookings)
    .where(eq(bookings.bookingId, bookingId))
    .limit(1);
  if (!booking?.paymentRef || booking.paymentStatus === "unpaid") return { status: "none" };

  const [payment] = await db
    .select({ paymentId: payments.paymentId, amount: payments.amount, currency: payments.currency, outcome: payments.outcome })
    .from(payments)
    .where(eq(payments.paymentId, booking.paymentRef))
    .limit(1);
  if (!payment) return { status: "none" };
  const money = { amount: payment.amount, currency: payment.currency };
  if (payment.outcome === "refunded") return { status: "refunded", ...money };
  // Never taken: Razorpay gives it back by itself
  if (payment.outcome === "returned") return { status: "refunded", ...money };

  const mark = (outcome: "refunded" | "refund_due", note: string) =>
    db.update(payments).set({ outcome, reason: note, updatedAt: new Date() }).where(eq(payments.paymentId, payment.paymentId));

  if (!razorpayConfigured()) {
    const error = "Razorpay isn't set up, so the refund has to be made by hand";
    await mark("refund_due", `${reason}. ${error}`);
    return { status: "due", ...money, error };
  }
  try {
    await refundPayment(payment.paymentId, payment.amount, { booking_id: bookingId, reason: reason.slice(0, 250) });
    await mark("refunded", reason);
    return { status: "refunded", ...money };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`Refund of ${payment.paymentId} for ${bookingId} failed: ${error}`);
    await mark("refund_due", `${reason}. Refund failed: ${error}`);
    return { status: "due", ...money, error: "Razorpay couldn't make the refund just now" };
  }
}
