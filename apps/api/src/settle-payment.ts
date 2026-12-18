import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { bookings, bookingsAreOpen, db, payments, users } from "@lemmido/db";
import { BUSINESS_TIMEZONE } from "@lemmido/shared";
import { sendBookingEmail } from "./email.ts";
import { findAvailableHelpers, fullDays } from "./helper-availability.ts";
import { capturePayment, fetchOrder, type OrderKind, type RazorpayPayment } from "./razorpay.ts";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Booking = typeof bookings.$inferSelect;

const PAYABLE: Booking["approvalStatus"][] = ["awaiting_payment", "accepted"];

const TOO_LATE = "It's too late to book this time. Please pick a later one.";
const NO_HELPER = "No helper is free for this time any more. Please pick another one.";
const DAY_FULL = "That day is fully booked now. Please pick another day.";

// Time to pay for a booking made right at the end of the notice period
const CHECKOUT_MS = 30 * 60 * 1000;

// The free helper with the fewest booked hours in the booking's week (Monday to Sunday,
// India time), ties to the lower id. Locks the helpers first, so two payments at the
// same moment can't get the same one (slot_check.md R8).
async function pickHelper(tx: Tx, booking: Booking) {
  await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "employee"), isNull(users.deactivatedAt)))
    .orderBy(asc(users.id))
    .for("no key update");
  const free = await findAvailableHelpers(
    { bookingId: booking.bookingId, start: booking.jobStartsAt, end: booking.endsAt },
    tx,
  );
  if (free.length === 0) return null;

  const weekOf = (time: unknown) => sql`date_trunc('week', ${time} AT TIME ZONE ${BUSINESS_TIMEZONE})`;
  const rows = await tx
    .select({ helperId: bookings.helperId, hours: sql<string>`sum(${bookings.effortHrs})` })
    .from(bookings)
    .where(
      and(
        inArray(bookings.helperId, free.map((helper) => helper.id)),
        inArray(bookings.approvalStatus, [...bookingsAreOpen]),
        ne(bookings.bookingId, booking.bookingId),
        sql`${weekOf(bookings.dateTime)} = ${weekOf(sql`${booking.dateTime.toISOString()}::timestamptz`)}`,
      ),
    )
    .groupBy(bookings.helperId);
  const hours = new Map(rows.map((row) => [row.helperId, Number(row.hours)]));
  // findAvailableHelpers lists the lowest id first, and sort keeps that order for ties
  return free.sort((a, b) => (hours.get(a.id) ?? 0) - (hours.get(b.id) ?? 0))[0]!.id;
}

// Locks the booking and finds who'd do the job, which has to be known before any money
// is taken. A booking that can't go ahead any more is set to expired, so a payment
// that's being returned can't confirm it later. Details nobody has paid for (`paid`
// false) are left as they are.
async function checkPayable(tx: Tx, bookingId: string, paid: boolean) {
  const [booking] = await tx.select().from(bookings).where(eq(bookings.bookingId, bookingId)).for("update");
  if (!booking) return { error: "Booking not found" };
  if (booking.paymentStatus === "paid") return { booking, error: "This booking is already paid" };
  if (!PAYABLE.includes(booking.approvalStatus) || booking.quoteAmount === null) {
    return { booking, error: "This booking can't be paid" };
  }

  const isNew = booking.approvalStatus === "awaiting_payment";
  const expire = async (error: string) => {
    if (isNew && !paid) return { booking, error };
    await tx
      .update(bookings)
      .set({ approvalStatus: "expired", helperId: null, helperSource: null, updatedAt: new Date() })
      .where(eq(bookings.bookingId, bookingId));
    return { booking, error };
  };
  if (Date.now() > booking.confirmBy.getTime() + CHECKOUT_MS) return expire(TOO_LATE);
  // Path B: the helper the admin picked is held until pay_by
  if (booking.helperId && booking.helperSource && booking.payBy && Date.now() <= booking.payBy.getTime()) {
    return { booking, amount: booking.quoteAmount, helperId: booking.helperId, helperSource: booking.helperSource };
  }
  const helperId = await pickHelper(tx, booking);
  if (!helperId) return expire(NO_HELPER);
  // A new booking takes up its day only now. Safe from other payments: pickHelper's lock
  // makes them wait. A quoted one (path B) already has its place.
  if (isNew) {
    const day = booking.dateTime.toLocaleDateString("en-CA", { timeZone: BUSINESS_TIMEZONE });
    if ((await fullDays(day, day, tx)).length > 0) return expire(DAY_FULL);
  }
  return { booking, amount: booking.quoteAmount, helperId, helperSource: "auto" as const };
}

// Whether the customer can pay now: what to charge, or why not. Doesn't hold the helper.
export function preparePayment(bookingId: string) {
  return db.transaction(async (tx) => {
    const check = await checkPayable(tx, bookingId, false);
    if (check.error !== undefined) return { error: check.error };
    return { amount: check.amount, currency: check.booking.currency };
  });
}

// The booking a payment is for and what it pays (the booking, or its extra bill), from
// the order we created, or null when it isn't ours. Orders from before extra bills
// could be paid have no kind: they're for the booking.
export async function orderTargetOf(payment: RazorpayPayment): Promise<{ bookingId: string; kind: OrderKind } | null> {
  if (!payment.order_id) return null;
  const { notes } = await fetchOrder(payment.order_id);
  if (Array.isArray(notes) || !notes.booking_id) return null;
  return { bookingId: notes.booking_id, kind: notes.kind === "overrun" ? "overrun" : "booking" };
}

// Saves the payment, or what has become of it since
export async function recordPayment(
  tx: Tx,
  bookingId: string,
  payment: RazorpayPayment,
  outcome: typeof payments.$inferInsert.outcome,
  reason: string | null = null,
) {
  await tx
    .insert(payments)
    .values({
      paymentId: payment.id,
      bookingId,
      provider: "razorpay",
      orderId: payment.order_id,
      amount: payment.amount,
      currency: payment.currency,
      method: payment.method ?? null,
      outcome,
      reason,
    })
    .onConflictDoUpdate({ target: payments.paymentId, set: { outcome, reason, updatedAt: new Date() } });
}

// Confirms the booking, assigns its helper and takes the money, all or nothing. The
// browser and Razorpay's webhook both call it for the same payment, in any order.
// `payment` must come from Razorpay's API. If it can't go ahead, the money isn't taken
// and Razorpay refunds it. Throws when Razorpay can't be reached: safe to try again.
export async function settlePayment(
  bookingId: string,
  payment: RazorpayPayment,
): Promise<{ error?: string | undefined }> {
  let newlyConfirmed = false;
  const result = await db.transaction(async (tx): Promise<{ error?: string | undefined }> => {
    if (payment.status !== "authorized" && payment.status !== "captured") {
      return { error: "The payment didn't go through. Please try again." };
    }
    const check = await checkPayable(tx, bookingId, true);
    const { booking } = check;
    if (!booking) return { error: check.error };
    if (booking.paymentStatus === "paid" && booking.paymentRef === payment.id) return {};

    const error =
      check.error ??
      (payment.amount !== check.amount || payment.currency !== booking.currency
        ? "The amount paid doesn't match the booking's price"
        : undefined);
    if (error !== undefined || check.error !== undefined) {
      // Money already taken for a booking that can't go ahead: kept for an admin (D24)
      if (payment.status === "captured" && booking.paymentRef !== payment.id) {
        console.error(`Payment ${payment.id} for ${bookingId} needs a refund: ${error}`);
        if (booking.paymentStatus === "unpaid") {
          await tx
            .update(bookings)
            .set({ paymentStatus: "late", paymentRef: payment.id, updatedAt: new Date() })
            .where(eq(bookings.bookingId, bookingId));
        }
      }
      await recordPayment(tx, bookingId, payment, payment.status === "captured" ? "refund_due" : "returned", error);
      return { error };
    }

    await tx
      .update(bookings)
      .set({
        approvalStatus: "confirmed",
        paymentStatus: "paid",
        paymentRef: payment.id,
        helperId: check.helperId,
        helperSource: check.helperSource,
        updatedAt: new Date(),
      })
      .where(eq(bookings.bookingId, bookingId));
    await recordPayment(tx, bookingId, payment, "paid");
    // Last, so a failure before it takes no money and a failure here undoes the booking
    if (payment.status === "authorized") await capturePayment(payment);
    newlyConfirmed = true;
    return {};
  });
  // Only once the booking is saved, and without making the customer wait for it
  if (newlyConfirmed) void sendBookingEmail(bookingId, "confirmed");
  return result;
}
