import { pgEnum } from "drizzle-orm/pg-core";

// The enums below mirror the value sets defined in datamodel.md.
// Native Postgres enums are the cleanest way to constrain these columns.

export const approvalMode = pgEnum("approval_mode", ["auto", "admin"]);

export const bookingStatus = pgEnum("booking_status", [
  "awaiting_payment",
  "pending_approval",
  "quoted",
  "accepted",
  "confirmed",
  "denied",
  "declined",
  "expired",
  "cancelled",
]);

export const paymentStatus = pgEnum("payment_status", [
  "unpaid",
  "paid",
  "late",
]);

// What happened to a payment (payments.outcome)
export const paymentOutcome = pgEnum("payment_outcome", [
  "paid", // paid for the booking
  "returned", // the money wasn't taken, and goes back to the customer by itself
  "refund_due", // the money was taken but the booking can't go ahead: an admin refunds it
  "refunded", // the money was sent back to the customer through Razorpay
]);

export const helperSource = pgEnum("helper_source", ["auto", "admin"]);

export const jobStatus = pgEnum("job_status", [
  "scheduled",
  "in_progress",
  "running_over",
  "completed",
]);

export const overrunStatus = pgEnum("overrun_status", [
  "none",
  "due",
  "paid",
  "waived",
]);

export const alertKind = pgEnum("alert_kind", [
  "running_over",
  "break_due",
  "next_at_risk",
  "job_not_started",
]);

export const alertResolution = pgEnum("alert_resolution", [
  "new_helper",
  "cancelled",
  "job_finished",
  "dismissed",
  "job_started",
]);

// What a service rate is charged per (service_rates.kind)
export const rateKind = pgEnum("rate_kind", [
  "per_km", // distance driven in our vehicle
  "drive_hour", // driving the customer's own vehicle
  "waiting_hour", // driver waiting at the destination
  "service_hour", // companion time with the customer
  "per_person", // tour packages, per traveller
  "per_night", // staycations, per night's stay
]);

// Where a companion goes with the customer (bookings.companion_purpose)
export const companionPurpose = pgEnum("companion_purpose", ["hospital", "bank", "office", "other"]);

// Whose vehicle the helper drives (bookings.vehicle_source): ours is charged
// per km, the customer's per hour of driving
export const vehicleSource = pgEnum("vehicle_source", ["ours", "customer"]);

// The airports an airport transfer can go to or from (bookings.airport). Their names
// and locations are in @lemmido/shared (AIRPORTS).
export const airport = pgEnum("airport", ["cok", "trv"]);

// Which way an airport transfer leg goes (bookings.airport_direction): home to the
// airport, or the airport to wherever the customer is going on the way back
export const airportDirection = pgEnum("airport_direction", ["to_airport", "from_airport"]);
