import { eq } from "drizzle-orm";
import { db, payments } from "@lemmido/db";

// Whether money for a booking is on its way back to the customer, for the booking
// status: "returned" when it wasn't taken and goes back by itself, "due" when it was
// taken and an admin has to refund it (payments.outcome), else null
export async function refundState(bookingId: string): Promise<"returned" | "due" | null> {
  const rows = await db.select({ outcome: payments.outcome }).from(payments).where(eq(payments.bookingId, bookingId));
  if (rows.some((r) => r.outcome === "refund_due")) return "due";
  if (rows.some((r) => r.outcome === "returned")) return "returned";
  return null;
}
