import { createHmac, timingSafeEqual } from "node:crypto";

// Razorpay takes the customers' payments. Its checkout runs in the browser; everything
// that decides whether a booking is paid happens here, with the secret key.
// Amounts are integer minor units (paise for INR), like ours.

const TIMEOUT_MS = 10_000;
// A payment we don't capture (no helper free any more) is refunded by Razorpay after this long
const REFUND_UNCAPTURED_AFTER_MINUTES = 120;

// What an order pays for: the booking itself, or its extra bill for an overrun
export type OrderKind = "booking" | "overrun";

export type RazorpayOrder = {
  id: string;
  amount: number;
  currency: string;
  notes: { booking_id?: string; kind?: OrderKind } | [];
};

export type RazorpayPayment = {
  id: string;
  order_id: string | null;
  amount: number;
  currency: string;
  // card, upi, netbanking…
  method?: string;
  // authorized = the customer has paid but we haven't taken the money yet
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  // How much has gone back to the customer so far (a failed refund is taken off again)
  amount_refunded?: number;
};

export function razorpayKeyId() {
  return process.env.RAZORPAY_KEY_ID ?? "";
}

export function razorpayConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

// Razorpay answered, but not with what we asked for
export class RazorpayError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RazorpayError";
    this.status = status;
  }

  // Wrong keys, a currency or amount the account can't take…: the same request would fail again
  get permanent() {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const base = process.env.RAZORPAY_API_URL || "https://api.razorpay.com/v1";
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => null)) as { error?: { description?: string } } | null;
  if (!res.ok || !data) {
    throw new RazorpayError(
      `Razorpay ${method} ${path}: HTTP ${res.status} ${data?.error?.description ?? "(no details)"}`,
      res.status,
    );
  }
  return data as T;
}

export function createOrder(order: { bookingId: string; amount: number; currency: string; kind?: OrderKind }) {
  const kind = order.kind ?? "booking";
  return request<RazorpayOrder>("POST", "/orders", {
    amount: order.amount,
    currency: order.currency,
    // Receipts must be unique (max 40 chars), and a customer may open the checkout more than once
    receipt: `${order.bookingId}_${kind === "overrun" ? "x" : ""}${Date.now().toString(36)}`,
    notes: { booking_id: order.bookingId, kind },
    // A booking's money is taken by us once a helper is assigned. An extra bill is
    // for work already done, so it's taken straight away.
    payment:
      kind === "booking"
        ? {
            capture: "manual",
            capture_options: { manual_expiry_period: REFUND_UNCAPTURED_AFTER_MINUTES, refund_speed: "normal" },
          }
        : { capture: "automatic" },
  });
}

export function fetchOrder(orderId: string) {
  return request<RazorpayOrder>("GET", `/orders/${encodeURIComponent(orderId)}`);
}

export function fetchPayment(paymentId: string) {
  return request<RazorpayPayment>("GET", `/payments/${encodeURIComponent(paymentId)}`);
}

// Takes the money of an authorized payment. Fine if it was already taken.
export async function capturePayment({ id, amount, currency }: RazorpayPayment) {
  try {
    await request("POST", `/payments/${encodeURIComponent(id)}/capture`, { amount, currency });
  } catch (error) {
    // Captured by an earlier try whose answer we never got
    if ((await fetchPayment(id)).status !== "captured") throw error;
  }
}

// Sends a captured payment's money back to the customer (all of it, or `amount`).
// Fine if it was already refunded.
export async function refundPayment(paymentId: string, amount: number, notes: Record<string, string> = {}) {
  try {
    await request("POST", `/payments/${encodeURIComponent(paymentId)}/refund`, { amount, speed: "normal", notes });
  } catch (error) {
    // Refunded by an earlier try whose answer we never got
    if ((await fetchPayment(paymentId)).status !== "refunded") throw error;
  }
}

function signatureMatches(message: string, secret: string | undefined, signature: string) {
  if (!secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(message).digest("hex"));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// What the checkout hands the browser after paying
export function checkoutSignatureValid(orderId: string, paymentId: string, signature: string) {
  return signatureMatches(`${orderId}|${paymentId}`, process.env.RAZORPAY_KEY_SECRET, signature);
}

// rawBody must be exactly what was sent, not parsed and written out again
export function webhookSignatureValid(rawBody: string, signature: string) {
  return signatureMatches(rawBody, process.env.RAZORPAY_WEBHOOK_SECRET, signature);
}
