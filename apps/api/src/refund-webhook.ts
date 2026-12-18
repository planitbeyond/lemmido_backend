import { eq } from "drizzle-orm";
import { db, payments } from "@lemmido/db";
import { fetchPayment } from "./razorpay.ts";

// Razorpay's word on a refund after we asked for it (payments/webhook):
//
// refund.failed     A refund Razorpay took (payments.outcome refunded) didn't reach the
//                   customer. The payment goes back to refund_due, so the maintenance
//                   job (retryDueRefunds) sends it again and admins see it as due.
// refund.processed  The money reached the customer. A payment still refund_due (e.g. one
//                   refunded by hand in the Razorpay dashboard) becomes refunded.
//
// Events can arrive late, twice or out of order, so the payment is fetched as it is now:
// nothing changes unless Razorpay agrees.

export type RefundEvent = "refund.processed" | "refund.failed";

export function isRefundEvent(event: string): event is RefundEvent {
  return event === "refund.processed" || event === "refund.failed";
}

// Throws when Razorpay can't be reached: the webhook then fails and Razorpay sends it again
export async function handleRefundEvent(
  event: RefundEvent,
  refund: { id: string; payment_id: string; error_description?: string | null },
) {
  const [row] = await db
    .select({ outcome: payments.outcome, reason: payments.reason, bookingId: payments.bookingId })
    .from(payments)
    .where(eq(payments.paymentId, refund.payment_id))
    .limit(1);
  // Not one of ours, or not a payment we refund
  if (!row) return;

  const payment = await fetchPayment(refund.payment_id);
  const fullyRefunded = (payment.amount_refunded ?? 0) >= payment.amount;

  if (event === "refund.failed") {
    if (row.outcome !== "refunded" || fullyRefunded) return;
    // Same shape as cancellation.ts's notes, so the retry finds the first reason again
    const reason = (row.reason ?? "Refund owed").split(". Refund failed:")[0]!;
    const error = refund.error_description?.trim() || "Razorpay reported the refund as failed";
    console.warn(`Refund ${refund.id} of ${refund.payment_id} for ${row.bookingId} failed: ${error}`);
    await db
      .update(payments)
      // updatedAt now: the retry waits its usual 10 minutes before trying again
      .set({ outcome: "refund_due", reason: `${reason}. Refund failed: ${error}`, updatedAt: new Date() })
      .where(eq(payments.paymentId, refund.payment_id));
    return;
  }

  if (row.outcome !== "refund_due" || !fullyRefunded) return;
  const reason = (row.reason ?? "Refunded").split(". Refund failed:")[0]!.split(". Razorpay isn't set up")[0]!;
  await db
    .update(payments)
    .set({ outcome: "refunded", reason, updatedAt: new Date() })
    .where(eq(payments.paymentId, refund.payment_id));
  console.log(`Refund ${refund.id} of ${refund.payment_id} for ${row.bookingId} processed`);
}
