import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { bookings, db } from "@lemmido/db";
import { NOT_A_CUSTOMER, signedInUserId, userIsCustomer } from "../auth.ts";
import {
  checkoutSignatureValid,
  createOrder,
  fetchPayment,
  RazorpayError,
  razorpayConfigured,
  razorpayKeyId,
  webhookSignatureValid,
} from "../razorpay.ts";
import { prepareOverrunPayment, settleOverrunPayment } from "../overrun-payment.ts";
import { orderTargetOf, preparePayment, settlePayment } from "../settle-payment.ts";
import { handleRefundEvent, isRefundEvent } from "../refund-webhook.ts";
import type { OrderKind, RazorpayPayment } from "../razorpay.ts";

export const paymentRoutes = new Hono();

async function ownsBooking(userId: string, bookingId: string) {
  const [row] = await db
    .select({ bookingId: bookings.bookingId })
    .from(bookings)
    .where(and(eq(bookings.bookingId, bookingId), eq(bookings.userId, userId)));
  return row !== undefined;
}

// Settles a payment for what its order pays: the booking, or its extra bill
function settle(bookingId: string, kind: OrderKind, payment: RazorpayPayment) {
  return kind === "overrun" ? settleOverrunPayment(bookingId, payment) : settlePayment(bookingId, payment);
}

// POST /payments/orders  { bookingId, kind? }   (signed in)
// kind: "booking" (default) pays for the booking; "overrun" pays its extra bill.
// → { keyId, orderId, amount, currency }: what the browser opens Razorpay's checkout with.
// 409 when it can't be paid (any more).
paymentRoutes.post("/orders", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to pay" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);
  if (!razorpayConfigured()) return c.json({ error: "Online payment isn't available yet. Please contact us." }, 503);

  const { bookingId, kind = "booking" } = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (kind !== "booking" && kind !== "overrun") return c.json({ error: 'kind must be "booking" or "overrun"' }, 400);
  if (typeof bookingId !== "string" || !(await ownsBooking(userId, bookingId))) {
    return c.json({ error: "Booking not found" }, 404);
  }
  const result = kind === "overrun" ? await prepareOverrunPayment(bookingId) : await preparePayment(bookingId);
  if ("error" in result) return c.json({ error: result.error }, 409);

  try {
    const order = await createOrder({ bookingId, kind, amount: result.amount, currency: result.currency });
    return c.json({ keyId: razorpayKeyId(), orderId: order.id, amount: order.amount, currency: order.currency });
  } catch (error) {
    console.error("Couldn't create the payment order:", error);
    if (error instanceof RazorpayError && error.permanent) {
      return c.json({ error: "This booking can't be paid online right now. Please contact us." }, 503);
    }
    return c.json({ error: "Couldn't start the payment. Please try again." }, 502);
  }
});

// POST /payments/confirm  { bookingId, orderId, paymentId, signature }   (signed in)
// → { confirmed: true } once the booking is confirmed (or its extra bill paid, for an
// overrun order). Called by the browser after paying.
// 409: it can't be confirmed and the money is returned. 202: not known yet, the webhook will settle it.
paymentRoutes.post("/confirm", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to pay" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);

  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const { bookingId, orderId, paymentId, signature } = body;
  if (
    typeof bookingId !== "string" ||
    typeof orderId !== "string" ||
    typeof paymentId !== "string" ||
    typeof signature !== "string"
  ) {
    return c.json({ error: "bookingId, orderId, paymentId and signature are required" }, 400);
  }
  if (!checkoutSignatureValid(orderId, paymentId, signature)) return c.json({ error: "Invalid payment" }, 400);
  if (!(await ownsBooking(userId, bookingId))) return c.json({ error: "Booking not found" }, 404);

  try {
    const payment = await fetchPayment(paymentId);
    // The payment has to be for this booking, not another (cheaper) one
    const target = payment.order_id === orderId ? await orderTargetOf(payment) : null;
    if (target?.bookingId !== bookingId) return c.json({ error: "Invalid payment" }, 400);
    const { error } = await settle(bookingId, target.kind, payment);
    if (error) return c.json({ error }, 409);
    return c.json({ confirmed: true });
  } catch (error) {
    console.error(`Couldn't confirm payment ${paymentId} yet:`, error);
    return c.json({ confirmed: false }, 202);
  }
});

// POST /payments/webhook
// (called by Razorpay: payment.authorized, payment.captured, refund.processed, refund.failed)
// Settles payments whose browser closed before /confirm, and keeps refunds in step with
// Razorpay (refund-webhook.ts). An error status makes Razorpay retry.
paymentRoutes.post("/webhook", async (c) => {
  const rawBody = await c.req.text();
  if (!webhookSignatureValid(rawBody, c.req.header("x-razorpay-signature") ?? "")) {
    return c.json({ error: "Invalid signature" }, 400);
  }
  const event = JSON.parse(rawBody) as {
    event: string;
    payload?: {
      payment?: { entity?: { id: string } };
      refund?: { entity?: { id: string; payment_id: string; error_description?: string | null } };
    };
  };

  if (isRefundEvent(event.event)) {
    const refund = event.payload?.refund?.entity;
    if (refund?.payment_id) await handleRefundEvent(event.event, refund);
    return c.json({ ok: true });
  }

  const paymentId = event.payload?.payment?.entity?.id;
  if (!paymentId || !["payment.authorized", "payment.captured"].includes(event.event)) return c.json({ ok: true });

  // Events can arrive late or out of order, so ask for the payment as it is now
  const payment = await fetchPayment(paymentId);
  const target = await orderTargetOf(payment);
  if (target) {
    const { error } = await settle(target.bookingId, target.kind, payment);
    if (error) console.warn(`${target.kind} payment ${paymentId} for ${target.bookingId} not used: ${error}`);
  }
  return c.json({ ok: true });
});
