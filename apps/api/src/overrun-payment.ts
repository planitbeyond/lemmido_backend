import { eq } from "drizzle-orm";
import { bookings, db } from "@lemmido/db";
import { sendOverrunEmail } from "./email.ts";
import { capturePayment, type RazorpayPayment } from "./razorpay.ts";
import { recordPayment } from "./settle-payment.ts";

// Paying the extra bill for a job that ran over (datamodel.md, "Extra bill for overruns").
// The job is done, so there's no helper to find: the customer pays overrun_amount, in
// the booking's currency, while overrun_status is due.

// Whether the customer can pay the extra bill now: what to charge, or why not
export async function prepareOverrunPayment(bookingId: string) {
  const [booking] = await db
    .select({ overrunStatus: bookings.overrunStatus, overrunAmount: bookings.overrunAmount, currency: bookings.currency })
    .from(bookings)
    .where(eq(bookings.bookingId, bookingId));
  if (!booking) return { error: "Booking not found" };
  if (booking.overrunStatus === "paid") return { error: "The extra bill is already paid" };
  if (booking.overrunStatus !== "due" || !booking.overrunAmount) return { error: "There's no extra bill to pay" };
  return { amount: booking.overrunAmount, currency: booking.currency };
}

// Marks the extra bill paid. The browser and Razorpay's webhook both call it for the
// same payment, in any order. `payment` must come from Razorpay's API. Money taken for
// a bill that's no longer due (waived, or paid twice) is refunded by the refund retry
// (cancellation.ts retryDueRefunds). Throws when Razorpay can't be reached: safe to try again.
export async function settleOverrunPayment(
  bookingId: string,
  payment: RazorpayPayment,
): Promise<{ error?: string | undefined }> {
  let newlyPaid = false;
  const result = await db.transaction(async (tx): Promise<{ error?: string | undefined }> => {
    if (payment.status !== "authorized" && payment.status !== "captured") {
      return { error: "The payment didn't go through. Please try again." };
    }
    const [booking] = await tx.select().from(bookings).where(eq(bookings.bookingId, bookingId)).for("update");
    if (!booking) return { error: "Booking not found" };
    if (booking.overrunStatus === "paid" && booking.overrunPaymentRef === payment.id) return {};

    const error =
      booking.overrunStatus === "paid"
        ? "The extra bill is already paid"
        : booking.overrunStatus !== "due" || !booking.overrunAmount
          ? "There's no extra bill to pay"
          : payment.amount !== booking.overrunAmount || payment.currency !== booking.currency
            ? "The amount paid doesn't match the extra bill"
            : undefined;
    if (error !== undefined) {
      if (payment.status === "captured") console.error(`Overrun payment ${payment.id} for ${bookingId} needs a refund: ${error}`);
      // Orders for extra bills are captured automatically, so this is usually refund_due
      await recordPayment(tx, bookingId, payment, payment.status === "captured" ? "refund_due" : "returned", error);
      return { error };
    }

    await tx
      .update(bookings)
      .set({ overrunStatus: "paid", overrunPaymentRef: payment.id, updatedAt: new Date() })
      .where(eq(bookings.bookingId, bookingId));
    await recordPayment(tx, bookingId, payment, "paid");
    // Normally captured already; last, so a failure here undoes the update
    if (payment.status === "authorized") await capturePayment(payment);
    newlyPaid = true;
    return {};
  });
  if (newlyPaid) void sendOverrunEmail(bookingId, "paid");
  return result;
}
