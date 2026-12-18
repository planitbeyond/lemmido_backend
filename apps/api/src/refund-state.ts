import { eq } from "drizzle-orm";
import { db, payments } from "@lemmido/db";

// Whether money for a booking is on its way back to the customer, for the booking
// status: "refunded" when we sent it back, "returned" when it wasn't taken and goes
// back by itself, "due" when it's owed and not sent yet (payments.outcome), else null
export async function refundState(bookingId: string): Promise<"refunded" | "returned" | "due" | null> {
  const rows = await db.select({ outcome: payments.outcome }).from(payments).where(eq(payments.bookingId, bookingId));
  if (rows.some((r) => r.outcome === "refund_due")) return "due";
  if (rows.some((r) => r.outcome === "refunded")) return "refunded";
  if (rows.some((r) => r.outcome === "returned")) return "returned";
  return null;
}
