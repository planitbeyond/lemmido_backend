import { Hono } from "hono";
import { and, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { adminAlerts, bookings, bookingsAreOpen, db, serviceRates, services, users } from "@lemmido/db";
import { ON_SITE_KIND } from "@lemmido/shared";
import { checkHelperAvailability, findAvailableHelpers, lockActiveHelper } from "../helper-availability.ts";
import { signedInUserId, userIsAdmin } from "../auth.ts";
import { jobProgress } from "../job-stages.ts";
import { refundState } from "../refund-state.ts";
import { cancelBooking, refundBooking } from "../cancellation.ts";
import { adminHelperRoutes } from "./admin-helpers.ts";
import { approveSchema, cancelSchema, changeHelperSchema, denySchema } from "./admin.schemas.ts";

type Variables = { adminId: string };

// Path B: the customer has this long from an admin's quote to accept and pay
const ADMIN_APPROVAL_PAY_WITHIN_MS = 48 * 60 * 60 * 1000;

const customer = alias(users, "customer");
const helper = alias(users, "helper");
const nextBooking = alias(bookings, "next_booking");
const resolver = alias(users, "resolver");

export const adminRoutes = new Hono<{ Variables: Variables }>();

// Every admin route requires a signed-in admin. The id is attached so routes
// can record who quoted, resolved, cancelled, etc.
adminRoutes.use(async (c, next) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json(adminError("UNAUTHENTICATED", "Please sign in"), 401);
  if (!(await userIsAdmin(userId))) return c.json(adminError("FORBIDDEN", "Only an admin can do that"), 403);
  c.set("adminId", userId);
  await next();
});

// alert_id is a UUID column, so any other id would fail in the database
adminRoutes.use("/alerts/:id/*", async (c, next) => {
  if (!z.guid().safeParse(c.req.param("id")).success) {
    return c.json(adminError("ALERT_NOT_FOUND", "Open alert not found"), 404);
  }
  await next();
});

// Adding helpers and editing their profiles (after the admin check above)
adminRoutes.route("/helpers", adminHelperRoutes);

// Unexpected failures in admin routes keep the admin error shape
adminRoutes.onError((error, c) => {
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json(adminError("INTERNAL", "Something went wrong"), 500);
});

// Inside an assignment transaction: lock the helper (R8) and re-check they're free.
// Returns the failure to send, or null when the helper can take the booking.
async function claimHelper(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  helperId: string,
  candidate: { bookingId: string; start: Date; end: Date },
) {
  if (!(await lockActiveHelper(tx, helperId))) {
    return { error: "HELPER_NOT_FOUND", message: "That helper doesn't exist or is deactivated", status: 404 as const };
  }
  const violations = await checkHelperAvailability(helperId, candidate, tx);
  if (violations.length > 0) {
    return { error: "HELPER_NOT_AVAILABLE", message: "That helper is not available for this booking", status: 409 as const };
  }
  return null;
}

// The service's hourly rate in this currency, which is what extra time is charged
// at (the same rate path A uses). Undefined when the service has none.
async function serviceHourlyRate(
  executor: Pick<typeof db, "select">,
  serviceId: string,
  currency: string,
) {
  const [service] = await executor
    .select({ serviceType: services.serviceType })
    .from(services)
    .where(eq(services.serviceId, serviceId))
    .limit(1);
  const kind = service ? ON_SITE_KIND[service.serviceType] : undefined;
  if (!kind) return undefined;
  const [rate] = await executor
    .select({ amount: serviceRates.amount })
    .from(serviceRates)
    .where(and(eq(serviceRates.serviceId, serviceId), eq(serviceRates.kind, kind), eq(serviceRates.currency, currency)))
    .limit(1);
  return rate?.amount;
}

// Whether the job is already over, so changing its helper means nothing: it's
// completed, or it never started and its time has passed. A job that has started
// can still be reassigned, even past ends_at.
function jobIsOver(booking: { jobStatus: string; endsAt: Date }) {
  return booking.jobStatus === "completed" || (booking.jobStatus === "scheduled" && booking.endsAt.getTime() <= Date.now());
}

const JOB_ENDED = { error: "JOB_ENDED", message: "That job is already over", status: 409 as const };
const JOB_COMPLETED = {
  error: "JOB_COMPLETED",
  message: "A completed job can't be cancelled",
  status: 409 as const,
};

// Whether pay_by has ended the hold on a path B booking. The deadline job releases
// such a helper, so assigning one would be undone within a minute.
function holdHasEnded(booking: { approvalMode: string; approvalStatus: string; payBy: Date | null }) {
  return (
    booking.approvalMode === "admin" &&
    (booking.approvalStatus === "quoted" || booking.approvalStatus === "accepted") &&
    booking.payBy !== null &&
    booking.payBy.getTime() <= Date.now()
  );
}

const HOLD_ENDED = {
  error: "HOLD_ENDED",
  message: "The payment window has passed, so no helper is held. One is assigned when the customer pays",
  status: 409 as const,
};

// A consistent error shape for admin routes: { error: { code, message } }
function adminError(code: string, message?: string) {
  return { error: { code, message: message ?? code } };
}

// A 400 body naming the first invalid field, e.g. "currency: Too big: …"
function validationError(error: z.ZodError) {
  const issue = error.issues[0];
  if (!issue) return adminError("VALIDATION", "Invalid body");
  const field = issue.path.join(".");
  return adminError("VALIDATION", field ? `${field}: ${issue.message}` : issue.message);
}

// GET /admin/dashboard → every dashboard section plus the open-alert count.
// Sections are derived from bookings.approval_status / overrun_status, so no
// separate dashboard table is needed.
adminRoutes.get("/dashboard", async (c) => {
  const rows = await db
    .select({
      bookingId: bookings.bookingId,
      serviceType: services.serviceType,
      dateTime: bookings.dateTime,
      destination: bookings.destination,
      distanceKm: bookings.distanceKm,
      approvalStatus: bookings.approvalStatus,
      jobStatus: bookings.jobStatus,
      endsAt: bookings.endsAt,
      completedAt: bookings.completedAt,
      overrunStatus: bookings.overrunStatus,
      quoteAmount: bookings.quoteAmount,
      currency: bookings.currency,
      effortHrs: bookings.effortHrs,
      customerName: customer.name,
      customerPhone: customer.phoneNumber,
      helperName: helper.name,
    })
    .from(bookings)
    .leftJoin(services, eq(bookings.serviceId, services.serviceId))
    .leftJoin(customer, eq(bookings.userId, customer.id))
    .leftJoin(helper, eq(bookings.helperId, helper.id))
    .orderBy(desc(bookings.createdAt));

  const [alerts] = await db
    .select({ open: count() })
    .from(adminAlerts)
    .where(isNull(adminAlerts.resolvedAt));

  const now = Date.now();
  const summary = (row: (typeof rows)[number]) => ({
    bookingId: row.bookingId,
    serviceType: row.serviceType,
    dateTime: row.dateTime,
    destination: row.destination,
    distanceKm: row.distanceKm,
    approvalStatus: row.approvalStatus,
    jobStatus: row.jobStatus,
    needsReview: row.approvalStatus === "confirmed" && row.jobStatus === "scheduled" && row.endsAt.getTime() <= now,
    completedAt: row.completedAt,
    overrunStatus: row.overrunStatus,
    quoteAmount: row.quoteAmount,
    currency: row.currency,
    effortHrs: row.effortHrs,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    helperName: row.helperName,
  });

  return c.json({
    approved: rows.filter((row) => row.approvalStatus === "confirmed").map(summary),
    to_be_approved: rows.filter((row) => row.approvalStatus === "pending_approval").map(summary),
    // Priced or approved, and waiting on the customer to accept or pay
    awaiting_customer: rows
      .filter((row) => ["awaiting_payment", "quoted", "accepted"].includes(row.approvalStatus))
      .map(summary),
    cancelled: rows.filter((row) => row.approvalStatus === "cancelled").map(summary),
    closed_history: rows.filter((row) => ["denied", "declined", "expired"].includes(row.approvalStatus)).map(summary),
    extra_bills: rows.filter((row) => row.overrunStatus === "due").map(summary),
    open_alert_count: Number(alerts?.open ?? 0),
  });
});

// GET /admin/alerts → open alerts, with next appointments at risk and missed starts first.
adminRoutes.get("/alerts", async (c) => {
  const rows = await db
    .select({
      alertId: adminAlerts.alertId,
      kind: adminAlerts.kind,
      message: adminAlerts.message,
      createdAt: adminAlerts.createdAt,
      bookingId: adminAlerts.bookingId,
      serviceType: services.serviceType,
      dateTime: bookings.dateTime,
      destination: bookings.destination,
      customerName: customer.name,
      helperName: helper.name,
      nextBookingId: adminAlerts.nextBookingId,
      nextBookingDateTime: nextBooking.dateTime,
      nextBookingDestination: nextBooking.destination,
    })
    .from(adminAlerts)
    .innerJoin(bookings, eq(bookings.bookingId, adminAlerts.bookingId))
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(customer, eq(customer.id, bookings.userId))
    .leftJoin(helper, eq(helper.id, adminAlerts.helperId))
    .leftJoin(nextBooking, eq(nextBooking.bookingId, adminAlerts.nextBookingId))
    .where(isNull(adminAlerts.resolvedAt))
    .orderBy(
      sql`case ${adminAlerts.kind} when 'next_at_risk' then 0 when 'job_not_started' then 1 else 2 end`,
      desc(adminAlerts.createdAt),
    );

  return c.json({
    alerts: rows.map((row) => ({
      alertId: row.alertId,
      kind: row.kind,
      message: row.message,
      createdAt: row.createdAt,
      booking: {
        bookingId: row.bookingId,
        serviceType: row.serviceType,
        dateTime: row.dateTime,
        destination: row.destination,
        customerName: row.customerName,
        helperName: row.helperName,
      },
      nextBooking:
        row.kind === "next_at_risk" && row.nextBookingId
          ? {
              bookingId: row.nextBookingId,
              dateTime: row.nextBookingDateTime,
              destination: row.nextBookingDestination,
            }
          : null,
    })),
  });
});

// GET /admin/bookings/:id → everything the approve / change-helper screen shows.
adminRoutes.get("/bookings/:id", async (c) => {
  const bookingId = c.req.param("id");
  const [row] = await db
    .select({
      bookingId: bookings.bookingId,
      serviceId: bookings.serviceId,
      serviceType: services.serviceType,
      companionPurpose: bookings.companionPurpose,
      vehicleSource: bookings.vehicleSource,
      roundTrip: bookings.roundTrip,
      airport: bookings.airport,
      airportDirection: bookings.airportDirection,
      linkedBookingId: bookings.linkedBookingId,
      description: bookings.description,
      pickup: bookings.pickup,
      destination: bookings.destination,
      distanceKm: bookings.distanceKm,
      dateTime: bookings.dateTime,
      jobStartsAt: bookings.jobStartsAt,
      endsAt: bookings.endsAt,
      serviceHrs: bookings.serviceHrs,
      effortHrs: bookings.effortHrs,
      jobStatus: bookings.jobStatus,
      jobStage: bookings.jobStage,
      expectedEndAt: bookings.expectedEndAt,
      completedAt: bookings.completedAt,
      overrunRate: bookings.overrunRate,
      overrunHrs: bookings.overrunHrs,
      overrunAmount: bookings.overrunAmount,
      overrunStatus: bookings.overrunStatus,
      approvalMode: bookings.approvalMode,
      approvalStatus: bookings.approvalStatus,
      quoteAmount: bookings.quoteAmount,
      currency: bookings.currency,
      confirmBy: bookings.confirmBy,
      payBy: bookings.payBy,
      paymentStatus: bookings.paymentStatus,
      denialReason: bookings.denialReason,
      cancellationReason: bookings.cancellationReason,
      cancelledAt: bookings.cancelledAt,
      createdAt: bookings.createdAt,
      customerId: customer.id,
      customerName: customer.name,
      customerEmail: customer.email,
      customerPhone: customer.phoneNumber,
      customerCountry: customer.country,
      customerImage: customer.image,
      helperId: helper.id,
      helperName: helper.name,
      helperPhone: helper.phoneNumber,
    })
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(customer, eq(customer.id, bookings.userId))
    .leftJoin(helper, eq(helper.id, bookings.helperId))
    .where(eq(bookings.bookingId, bookingId))
    .limit(1);
  if (!row) return c.json(adminError("BOOKING_NOT_FOUND", "Booking not found"), 404);

  return c.json({
    booking: {
      bookingId: row.bookingId,
      serviceId: row.serviceId,
      serviceType: row.serviceType,
      companionPurpose: row.companionPurpose,
      vehicleSource: row.vehicleSource,
      roundTrip: row.roundTrip,
      airport: row.airport,
      airportDirection: row.airportDirection,
      linkedBookingId: row.linkedBookingId,
      description: row.description,
      pickup: row.pickup,
      destination: row.destination,
      distanceKm: row.distanceKm,
      dateTime: row.dateTime,
      jobStartsAt: row.jobStartsAt,
      endsAt: row.endsAt,
      serviceHrs: row.serviceHrs,
      effortHrs: row.effortHrs,
      jobStatus: row.jobStatus,
      jobStage: row.jobStage,
      // The helper's steps for this service, each with when it was marked
      ...(await jobProgress(row.bookingId, row, row.jobStage)),
      expectedEndAt: row.expectedEndAt,
      completedAt: row.completedAt,
      overrunRate: row.overrunRate,
      overrunHrs: row.overrunHrs,
      overrunAmount: row.overrunAmount,
      overrunStatus: row.overrunStatus,
      approvalMode: row.approvalMode,
      approvalStatus: row.approvalStatus,
      quoteAmount: row.quoteAmount,
      currency: row.currency,
      confirmBy: row.confirmBy,
      payBy: row.payBy,
      paymentStatus: row.paymentStatus,
      denialReason: row.denialReason,
      cancellationReason: row.cancellationReason,
      cancelledAt: row.cancelledAt,
      // "returned" | "due" | null: money going back to the customer (refund-state.ts)
      refund: await refundState(row.bookingId),
      createdAt: row.createdAt,
    },
    customer: row.customerId
      ? {
          id: row.customerId,
          name: row.customerName,
          email: row.customerEmail,
          phoneNumber: row.customerPhone,
          country: row.customerCountry,
          image: row.customerImage,
        }
      : null,
    helper: row.helperId
      ? { id: row.helperId, name: row.helperName, phoneNumber: row.helperPhone }
      : null,
  });
});

// GET /admin/bookings/:id/available-helpers → the helpers who can take this
// booking right now, so the admin can approve it or change its helper.
adminRoutes.get("/bookings/:id/available-helpers", async (c) => {
  const bookingId = c.req.param("id");
  const [booking] = await db
    .select({ jobStartsAt: bookings.jobStartsAt, endsAt: bookings.endsAt })
    .from(bookings)
    .where(eq(bookings.bookingId, bookingId))
    .limit(1);
  if (!booking) return c.json(adminError("BOOKING_NOT_FOUND", "Booking not found"), 404);

  const helpers = await findAvailableHelpers({
    bookingId,
    start: booking.jobStartsAt,
    end: booking.endsAt,
  });
  return c.json({ helpers });
});

// GET /admin/extra-bills → bookings whose overrun is due (unpaid extra bills).
adminRoutes.get("/extra-bills", async (c) => {
  const rows = await db
    .select({
      bookingId: bookings.bookingId,
      serviceType: services.serviceType,
      dateTime: bookings.dateTime,
      destination: bookings.destination,
      overrunHrs: bookings.overrunHrs,
      overrunAmount: bookings.overrunAmount,
      currency: bookings.currency,
      customerName: customer.name,
      helperName: helper.name,
    })
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(customer, eq(customer.id, bookings.userId))
    .leftJoin(helper, eq(helper.id, bookings.helperId))
    .where(eq(bookings.overrunStatus, "due"))
    .orderBy(desc(bookings.dateTime));

  return c.json({ extraBills: rows });
});

// POST /admin/bookings/:id/waive-extra-bill
// Waives an unpaid overrun bill (overrun_status = due → waived).
adminRoutes.post("/bookings/:id/waive-extra-bill", async (c) => {
  const bookingId = c.req.param("id");

  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({ overrunStatus: bookings.overrunStatus })
      .from(bookings)
      .where(eq(bookings.bookingId, bookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Booking not found", status: 404 as const };
    if (booking.overrunStatus !== "due") {
      return { error: "INVALID_STATUS", message: "Only a due extra bill can be waived", status: 409 as const };
    }

    await tx
      .update(bookings)
      .set({ overrunStatus: "waived" })
      .where(eq(bookings.bookingId, bookingId));

    return { waived: true };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  return c.json({ booking: { bookingId, overrunStatus: "waived" } });
});

// POST /admin/bookings/:id/approve  { quote_amount, currency, helper_id }
// Approves a pending_approval booking with a quote and a chosen helper, after
// re-checking the helper is still free inside the same transaction (R8).
adminRoutes.post("/bookings/:id/approve", async (c) => {
  const bookingId = c.req.param("id");
  const adminId = c.get("adminId");
  const parsed = approveSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { quote_amount: quoteAmount, currency: requestedCurrency, helper_id: helperId, overrun_rate: enteredRate } = parsed.data;

  const approval = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({
        jobStartsAt: bookings.jobStartsAt,
        endsAt: bookings.endsAt,
        approvalStatus: bookings.approvalStatus,
        confirmBy: bookings.confirmBy,
        serviceId: bookings.serviceId,
        currency: bookings.currency,
      })
      .from(bookings)
      .where(eq(bookings.bookingId, bookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Booking not found", status: 404 as const };
    if (booking.approvalStatus !== "pending_approval") {
      return { error: "INVALID_STATUS", message: "Only a pending_approval booking can be approved", status: 409 as const };
    }
    // Past confirm_by the booking can't be paid, so a quote would only hold the helper
    if (booking.confirmBy.getTime() <= Date.now()) {
      return { error: "CONFIRM_DEADLINE_PASSED", message: "It's too late to approve this booking", status: 409 as const };
    }
    if (requestedCurrency !== booking.currency) {
      return { error: "CURRENCY_MISMATCH", message: `currency: enter the quote in ${booking.currency}, the booking's currency`, status: 409 as const };
    }

    const serviceRate = await serviceHourlyRate(tx, booking.serviceId, booking.currency);
    if (serviceRate !== undefined && enteredRate !== undefined && enteredRate !== serviceRate) {
      return { error: "OVERRUN_RATE_FIXED", message: `overrun_rate: this service's hourly rate is ${serviceRate}, so leave it out`, status: 400 as const };
    }
    const overrunRate = serviceRate ?? enteredRate;
    if (overrunRate === undefined) {
      return { error: "OVERRUN_RATE_REQUIRED", message: "overrun_rate: this service has no hourly rate, so enter one", status: 400 as const };
    }

    const claimFailure = await claimHelper(tx, helperId, { bookingId, start: booking.jobStartsAt, end: booking.endsAt });
    if (claimFailure) return claimFailure;

    const approvalPayBy = new Date(Math.min(Date.now() + ADMIN_APPROVAL_PAY_WITHIN_MS, booking.confirmBy.getTime()));
    await tx
      .update(bookings)
      .set({
        approvalStatus: "quoted",
        quoteAmount,
        overrunRate,
        quotedBy: adminId,
        payBy: approvalPayBy,
        helperId,
        helperSource: "admin",
      })
      .where(eq(bookings.bookingId, bookingId));

    return { payBy: approvalPayBy, overrunRate, currency: booking.currency };
  });

  if ("error" in approval) return c.json(adminError(approval.error, approval.message), approval.status);
  return c.json({
    booking: { bookingId, approvalStatus: "quoted", quoteAmount, currency: approval.currency, overrunRate: approval.overrunRate, helperId, payBy: approval.payBy },
  });
});

// POST /admin/bookings/:id/deny  { denial_reason }
// Denies a pending_approval booking with a reason the customer sees.
adminRoutes.post("/bookings/:id/deny", async (c) => {
  const bookingId = c.req.param("id");
  const parsed = denySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { denial_reason: denialReason } = parsed.data;

  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({ approvalStatus: bookings.approvalStatus })
      .from(bookings)
      .where(eq(bookings.bookingId, bookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Booking not found", status: 404 as const };
    if (booking.approvalStatus !== "pending_approval") {
      return { error: "INVALID_STATUS", message: "Only a pending_approval booking can be denied", status: 409 as const };
    }

    await tx
      .update(bookings)
      .set({ approvalStatus: "denied", denialReason, helperId: null })
      .where(eq(bookings.bookingId, bookingId));

    return { denied: true };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  return c.json({ booking: { bookingId, approvalStatus: "denied", denialReason } });
});

// POST /admin/bookings/:id/change-helper  { helper_id }
// Reassigns any open booking to a different helper after re-checking the new
// helper is free in the same transaction. The old helper is released by the update.
adminRoutes.post("/bookings/:id/change-helper", async (c) => {
  const bookingId = c.req.param("id");
  const parsed = changeHelperSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { helper_id: helperId } = parsed.data;

  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({ jobStartsAt: bookings.jobStartsAt, endsAt: bookings.endsAt, approvalStatus: bookings.approvalStatus, helperId: bookings.helperId, approvalMode: bookings.approvalMode, payBy: bookings.payBy, jobStatus: bookings.jobStatus })
      .from(bookings)
      .where(eq(bookings.bookingId, bookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Booking not found", status: 404 as const };
    if (!(bookingsAreOpen as readonly string[]).includes(booking.approvalStatus)) {
      return { error: "INVALID_STATUS", message: "Only an open booking can have its helper changed", status: 409 as const };
    }
    if (jobIsOver(booking)) return JOB_ENDED;
    if (holdHasEnded(booking)) return HOLD_ENDED;
    if (booking.helperId === helperId) {
      return { error: "SAME_HELPER", message: "That helper is already assigned to this booking", status: 409 as const };
    }

    const claimFailure = await claimHelper(tx, helperId, { bookingId, start: booking.jobStartsAt, end: booking.endsAt });
    if (claimFailure) return claimFailure;

    await tx
      .update(bookings)
      .set({ helperId, helperSource: "admin" })
      .where(eq(bookings.bookingId, bookingId));

    return { previousHelperId: booking.helperId };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  const ok = result as { previousHelperId: string | null };
  return c.json({ booking: { bookingId, helperId, previousHelperId: ok.previousHelperId } });
});

// POST /admin/bookings/:id/cancel  { cancellation_reason }
// → { booking: {...}, refund: { status: "refunded" | "due" | "none", amount?, currency? } }
// Admin cancels an open booking (e.g. the helper's previous job ran over) and
// releases its helper. The customer sees the reason. A paid booking is refunded in
// full: an admin's cancellation is never the customer's doing (cancellation.ts).
adminRoutes.post("/bookings/:id/cancel", async (c) => {
  const bookingId = c.req.param("id");
  const adminId = c.get("adminId");
  const parsed = cancelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { cancellation_reason: cancellationReason } = parsed.data;

  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({ approvalStatus: bookings.approvalStatus, jobStatus: bookings.jobStatus })
      .from(bookings)
      .where(eq(bookings.bookingId, bookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Booking not found", status: 404 as const };
    if (!(bookingsAreOpen as readonly string[]).includes(booking.approvalStatus)) {
      return { error: "INVALID_STATUS", message: "Only an open booking can be cancelled", status: 409 as const };
    }
    if (booking.jobStatus === "completed") return JOB_COMPLETED;

    await cancelBooking(tx, { bookingId, by: adminId, reason: cancellationReason });
    return { cancelled: true };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  const refund = await refundBooking(bookingId, `Cancelled by Lemmido: ${cancellationReason}`);
  return c.json({ booking: { bookingId, approvalStatus: "cancelled", cancellationReason }, refund: publicRefund(refund) });
});

// POST /admin/bookings/:id/refund  { reason? }
// → { refund: { status: "refunded" | "due" | "none", amount?, currency?, error? } }
// Refunds a closed booking's payment in full through Razorpay: one whose refund
// failed before (refund due), a customer's cancellation inside the 48 hours that an
// admin decides to refund anyway, or a payment that came in late. Safe to repeat.
adminRoutes.post("/bookings/:id/refund", async (c) => {
  const bookingId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 250) : "Refunded by Lemmido";

  const [booking] = await db
    .select({ approvalStatus: bookings.approvalStatus })
    .from(bookings)
    .where(eq(bookings.bookingId, bookingId))
    .limit(1);
  if (!booking) return c.json(adminError("BOOKING_NOT_FOUND", "Booking not found"), 404);
  // An open booking is still going ahead: cancel it first, which refunds it
  if ((bookingsAreOpen as readonly string[]).includes(booking.approvalStatus)) {
    return c.json(adminError("INVALID_STATUS", "Only a cancelled, expired, denied or declined booking can be refunded"), 409);
  }

  const refund = await refundBooking(bookingId, reason);
  if (refund.status === "none") return c.json(adminError("NOTHING_TO_REFUND", "No payment was taken for this booking"), 409);
  if (refund.status === "due") {
    // error: the usual admin error body, so clients show REFUND_FAILED
    return c.json({ ...adminError("REFUND_FAILED", refund.error), refund: { ...publicRefund(refund), error: refund.error } }, 502);
  }
  return c.json({ refund: publicRefund(refund) });
});

// A refund result without the internal error text
function publicRefund(refund: Awaited<ReturnType<typeof refundBooking>>) {
  return refund.status === "none" ? { status: "none" as const } : { status: refund.status, amount: refund.amount, currency: refund.currency };
}

// The open alert whose id is in the path, with its next appointment (next_at_risk only)
async function loadNextAtRiskAlert(tx: Pick<typeof db, "select">, alertId: string) {
  const [alert] = await tx
    .select({
      kind: adminAlerts.kind,
      nextBookingId: adminAlerts.nextBookingId,
      helperId: adminAlerts.helperId,
    })
    .from(adminAlerts)
    .where(and(eq(adminAlerts.alertId, alertId), isNull(adminAlerts.resolvedAt)))
    .for("update")
    .limit(1);
  if (!alert) return { error: "ALERT_NOT_FOUND", message: "Open alert not found", status: 404 } as const;
  if (alert.kind !== "next_at_risk" || !alert.nextBookingId) {
    return { error: "NO_NEXT_APPOINTMENT", message: "That alert has no next appointment", status: 409 } as const;
  }
  return { nextBookingId: alert.nextBookingId, alertedHelperId: alert.helperId } as const;
}

const STALE_ALERT = {
  error: "STALE_ALERT",
  message: "The next booking is no longer assigned to the helper named in this alert. You can dismiss the alert.",
  status: 409 as const,
};

// POST /admin/alerts/:id/change-helper  { helper_id }
// Reassigns the next appointment and resolves the next_at_risk alert.
adminRoutes.post("/alerts/:id/change-helper", async (c) => {
  const alertId = c.req.param("id");
  const adminId = c.get("adminId");
  const parsed = changeHelperSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { helper_id: helperId } = parsed.data;

  const result = await db.transaction(async (tx) => {
    const loaded = await loadNextAtRiskAlert(tx, alertId);
    if ("error" in loaded) return loaded;
    const { nextBookingId, alertedHelperId } = loaded;

    const [booking] = await tx
      .select({ jobStartsAt: bookings.jobStartsAt, endsAt: bookings.endsAt, approvalStatus: bookings.approvalStatus, helperId: bookings.helperId, approvalMode: bookings.approvalMode, payBy: bookings.payBy, jobStatus: bookings.jobStatus })
      .from(bookings)
      .where(eq(bookings.bookingId, nextBookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Next booking not found", status: 404 as const };
    if (!(bookingsAreOpen as readonly string[]).includes(booking.approvalStatus)) {
      return { error: "INVALID_STATUS", message: "The next booking is no longer open", status: 409 as const };
    }
    if (jobIsOver(booking)) return JOB_ENDED;
    if (holdHasEnded(booking)) return HOLD_ENDED;
    if (booking.helperId !== alertedHelperId) return STALE_ALERT;
    if (booking.helperId === helperId) {
      return { error: "SAME_HELPER", message: "That helper is already assigned to the next booking", status: 409 as const };
    }

    const claimFailure = await claimHelper(tx, helperId, { bookingId: nextBookingId, start: booking.jobStartsAt, end: booking.endsAt });
    if (claimFailure) return claimFailure;

    await tx.update(bookings).set({ helperId, helperSource: "admin" }).where(eq(bookings.bookingId, nextBookingId));
    await tx
      .update(adminAlerts)
      .set({
        resolvedAt: new Date(),
        resolvedBy: adminId,
        resolution: "new_helper",
      })
      .where(eq(adminAlerts.alertId, alertId));

    return { nextBookingId, previousHelperId: booking.helperId };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  const ok = result as { nextBookingId: string; previousHelperId: string | null };
  return c.json({
    alert: { alertId, resolution: "new_helper", nextBookingId: ok.nextBookingId, helperId, previousHelperId: ok.previousHelperId },
  });
});

// POST /admin/alerts/:id/cancel-appointment  { cancellation_reason }
// Cancels the next appointment and resolves the next_at_risk alert.
adminRoutes.post("/alerts/:id/cancel-appointment", async (c) => {
  const alertId = c.req.param("id");
  const adminId = c.get("adminId");
  const parsed = cancelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const { cancellation_reason: cancellationReason } = parsed.data;

  const result = await db.transaction(async (tx) => {
    const loaded = await loadNextAtRiskAlert(tx, alertId);
    if ("error" in loaded) return loaded;
    const { nextBookingId, alertedHelperId } = loaded;

    const [booking] = await tx
      .select({ approvalStatus: bookings.approvalStatus, jobStatus: bookings.jobStatus, helperId: bookings.helperId })
      .from(bookings)
      .where(eq(bookings.bookingId, nextBookingId))
      .for("update")
      .limit(1);
    if (!booking) return { error: "BOOKING_NOT_FOUND", message: "Next booking not found", status: 404 as const };
    if (!(bookingsAreOpen as readonly string[]).includes(booking.approvalStatus)) {
      return { error: "INVALID_STATUS", message: "The next booking is no longer open", status: 409 as const };
    }
    if (booking.jobStatus === "completed") return JOB_COMPLETED;
    if (booking.helperId !== alertedHelperId) return STALE_ALERT;

    const cancelledAt = new Date();
    await cancelBooking(tx, { bookingId: nextBookingId, by: adminId, reason: cancellationReason, at: cancelledAt });

    await tx
      .update(adminAlerts)
      .set({
        resolvedAt: cancelledAt,
        resolvedBy: adminId,
        resolution: "cancelled",
      })
      .where(eq(adminAlerts.alertId, alertId));

    return { nextBookingId };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  const ok = result as { nextBookingId: string };
  // Lemmido's helper couldn't make it: the customer gets their money back in full
  const refund = await refundBooking(ok.nextBookingId, `Cancelled by Lemmido: ${cancellationReason}`);
  return c.json({
    alert: { alertId, resolution: "cancelled", nextBookingId: ok.nextBookingId, cancellationReason },
    refund: publicRefund(refund),
  });
});

// POST /admin/alerts/:id/dismiss
// Resolves any open alert as dismissed, without changing a booking.
adminRoutes.post("/alerts/:id/dismiss", async (c) => {
  const alertId = c.req.param("id");
  const adminId = c.get("adminId");

  const result = await db.transaction(async (tx) => {
    const [alert] = await tx
      .select({ resolvedAt: adminAlerts.resolvedAt })
      .from(adminAlerts)
      .where(and(eq(adminAlerts.alertId, alertId), isNull(adminAlerts.resolvedAt)))
      .for("update")
      .limit(1);
    if (!alert) return { error: "ALERT_NOT_FOUND", message: "Open alert not found", status: 404 as const };

    await tx
      .update(adminAlerts)
      .set({
        resolvedAt: new Date(),
        resolvedBy: adminId,
        resolution: "dismissed",
      })
      .where(eq(adminAlerts.alertId, alertId));

    return { dismissed: true };
  });

  if ("error" in result) return c.json(adminError(result.error, result.message), result.status);
  return c.json({ alert: { alertId, resolution: "dismissed" } });
});

// GET /admin/bookings/:id/alerts → resolved alert history under one booking.
adminRoutes.get("/bookings/:id/alerts", async (c) => {
  const bookingId = c.req.param("id");
  const rows = await db
    .select({
      alertId: adminAlerts.alertId,
      kind: adminAlerts.kind,
      message: adminAlerts.message,
      createdAt: adminAlerts.createdAt,
      resolvedAt: adminAlerts.resolvedAt,
      resolvedByName: resolver.name,
      resolution: adminAlerts.resolution,
    })
    .from(adminAlerts)
    .leftJoin(resolver, eq(resolver.id, adminAlerts.resolvedBy))
    .where(and(eq(adminAlerts.bookingId, bookingId), isNotNull(adminAlerts.resolvedAt)))
    .orderBy(desc(adminAlerts.resolvedAt));

  return c.json({
    alerts: rows.map((row) => ({
      alertId: row.alertId,
      kind: row.kind,
      message: row.message,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
      resolvedByName: row.resolvedByName,
      resolution: row.resolution,
    })),
  });
});
