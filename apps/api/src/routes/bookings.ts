import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { and, desc, eq, sql } from "drizzle-orm";
import { bookings, bookingsAreOpen, db, serviceRates, services, users } from "@lemmido/db";
import {
  AIRPORTS,
  isAirportCode,
  bookingTimes,
  BUSINESS_TIMEZONE,
  convertQuote,
  hasOnSiteTime,
  isCountry,
  isRoundTrip,
  isSlotTime,
  MAX_TRIP_DAYS,
  MIN_NOTICE_HOURS,
  quoteBooking,
  quoteForCountry,
  jobWindow,
  tripFromLegs,
  zonedTimeToUtc,
  type AirportCode,
  type Rates,
} from "@lemmido/shared";
import { NOT_A_CUSTOMER, signedInUserId, trackingToken, userIsCustomer } from "../auth.ts";
import { jobProgress, stageLabel } from "../job-stages.ts";
import { refundState } from "../refund-state.ts";
import { cancelBooking, REFUND_CUTOFF_HOURS, refundableOnCancel, refundBooking } from "../cancellation.ts";
import { sendBookingEmail } from "../email.ts";
import { exchangeRates } from "../exchange-rates.ts";
import { fetchTripLegs, type LatLng } from "../google-routes.ts";
import { findAvailableHelpers, freeStartTimes, fullDays } from "../helper-availability.ts";

// Longest range one request can ask for: a year, with room for the partial months at each end
const MAX_RANGE_DAYS = 400;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const COMPANION_PURPOSES = ["hospital", "bank", "office", "other"] as const;
// services.service_type of an airport transfer, booked through POST /bookings/airport-transfer
const AIRPORT_TRANSFER = "airport_transfer";
// services.service_id of the airport transfer (from the seed)
const AIRPORT_TRANSFER_SERVICE_ID = "ser_05";
type CompanionPurpose = (typeof COMPANION_PURPOSES)[number];

// A real calendar day written as YYYY-MM-DD, as a UTC timestamp, or null
function parseDay(value: string | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over to March, so check it round-trips
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value) return null;
  return time;
}

// Task time in ms from a taskMinutes value (all the driving + the time at the
// destination, as the trip gives it), or an error message. jobWindow puts the job
// on the 30 min grid (R1), so it isn't rounded here. Jobs over 9h are allowed: they
// go to an admin, but a helper still has to be free for them (checkAssignment).
function parseTaskMinutes(value: unknown): number | string {
  const minutes = typeof value === "string" ? Number(value) : value;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
    return "taskMinutes must be a number of minutes above 0";
  }
  const taskMs = Math.round(minutes * 60 * 1000);
  if (taskMs > DAY_MS) return "A day's task can last at most 24 hours";
  return taskMs;
}

// How many days the job runs over (default 1), or an error message
function parseDays(value: unknown): number | string {
  if (value === undefined) return 1;
  const days = typeof value === "string" ? Number(value) : value;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_TRIP_DAYS) {
    return `days must be a whole number from 1 to ${MAX_TRIP_DAYS}`;
  }
  return days;
}

// How long before the pickup the helper leaves base (the trip's leaveBaseMinutes), in
// ms, or an error message. Optional: without it the job is checked from the pickup.
function parseLeadMinutes(value: unknown): number | string {
  if (value === undefined) return 0;
  const minutes = typeof value === "string" ? Number(value) : value;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
    return "leadMinutes must be a number of minutes, 0 or more";
  }
  return Math.round(minutes * 60 * 1000);
}

// Checks a from/to range of YYYY-MM-DD days: their timestamps, or an error message
function parseRange(from: string | undefined, to: string | undefined) {
  const fromTime = parseDay(from);
  const toTime = parseDay(to);
  if (fromTime === null || toTime === null) return "from and to must be dates written as YYYY-MM-DD";
  if (toTime < fromTime) return "to can't be before from";
  if ((toTime - fromTime) / DAY_MS > MAX_RANGE_DAYS) return `The range can be at most ${MAX_RANGE_DAYS} days`;
  return { fromTime, toTime };
}

// A { lat, lng } point from a request body, or null
function parseLatLng(value: unknown): LatLng | null {
  const { lat, lng } = (value ?? {}) as Record<string, unknown>;
  if (typeof lat !== "number" || typeof lng !== "number" || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

// What our rates are in. Bookings are charged in the currency of the customer's country (D21).
const CURRENCY = "INR";
const COUNTRY_ERROR = "country must be one of IN, GB, US, CA, IE";

export const bookingRoutes = new Hono();

// GET /bookings/full-dates?from=YYYY-MM-DD&to=YYYY-MM-DD
// → { fullDates: ["2026-11-20", ...] }: the days in that range (both ends included)
// that already have MAX_BOOKINGS_PER_DAY open bookings. A booking takes a slot on
// every day from its date_time to its ends_at, so a 3-day stay fills 3 days.
bookingRoutes.get("/full-dates", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  const range = parseRange(from, to);
  if (typeof range === "string") return c.json({ error: range }, 400);

  return c.json({ fullDates: await fullDays(from!, to!) });
});

// GET /bookings/unavailable-dates?from=YYYY-MM-DD&to=YYYY-MM-DD&taskMinutes=150&leadMinutes=40&days=1
// → { unavailableDates: ["2026-11-20", ...] }: the days in that range (both ends included)
// with no start time when any helper could take a task this long under the scheduling
// rules (slot_check.md R2–R5), counting the notice period. Days are India time.
// The same for auto-approved and admin-approved jobs (over 9h, or `days` over 1).
bookingRoutes.get("/unavailable-dates", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  const range = parseRange(from, to);
  if (typeof range === "string") return c.json({ error: range }, 400);
  const taskMs = parseTaskMinutes(c.req.query("taskMinutes"));
  if (typeof taskMs === "string") return c.json({ error: taskMs }, 400);
  const leadMs = parseLeadMinutes(c.req.query("leadMinutes"));
  if (typeof leadMs === "string") return c.json({ error: leadMs }, 400);

  const days = parseDays(c.req.query("days"));
  if (typeof days === "string") return c.json({ error: days }, 400);

  const freeTimes = await freeStartTimes(from!, to!, { taskMs, leadMs, days }, { firstOnly: true });
  const unavailableDates = [...freeTimes].filter(([, times]) => times.length === 0).map(([day]) => day);
  return c.json({ unavailableDates });
});

// GET /bookings/available-times?date=YYYY-MM-DD&taskMinutes=150&leadMinutes=40&days=1
// → { times: ["08:00", "09:00", ...] }: India-time pickup times on that day when at
// least one helper is free for the whole job, base to base: leadMinutes (the trip's
// leaveBaseMinutes) before the pickup, for taskMinutes, over `days` days. That's the
// window saving the booking checks, so a listed time is one that can be booked,
// whether it's auto-approved or goes to an admin.
bookingRoutes.get("/available-times", async (c) => {
  const date = c.req.query("date");
  if (parseDay(date) === null) return c.json({ error: "date must be a date written as YYYY-MM-DD" }, 400);
  const taskMs = parseTaskMinutes(c.req.query("taskMinutes"));
  if (typeof taskMs === "string") return c.json({ error: taskMs }, 400);
  const leadMs = parseLeadMinutes(c.req.query("leadMinutes"));
  if (typeof leadMs === "string") return c.json({ error: leadMs }, 400);

  const days = parseDays(c.req.query("days"));
  if (typeof days === "string") return c.json({ error: days }, 400);

  const freeTimes = await freeStartTimes(date!, date!, { taskMs, leadMs, days });
  return c.json({ times: freeTimes.get(date!) ?? [] });
});

// POST /bookings/check-availability  { date: "YYYY-MM-DD", time: "HH:MM", taskMinutes: 150, leadMinutes?: 40, days?: 1 }
// → { available: true } when at least one helper can take it now. Run on submit,
// since the last free helper may have been taken after the time was shown.
// It doesn't hold the helper: assignment checks again in its own transaction (R8).
bookingRoutes.post("/check-availability", async (c) => {
  const body = await c.req.json().catch(() => null);
  const { date, time, taskMinutes, leadMinutes, days: daysValue } = (body ?? {}) as Record<string, unknown>;
  if (typeof date !== "string" || parseDay(date) === null) {
    return c.json({ error: "date must be a date written as YYYY-MM-DD" }, 400);
  }
  // R1: the date picker only offers the grid, but the request may not come from it
  if (typeof time !== "string" || !isSlotTime(time)) {
    return c.json({ error: "time must be HH:MM on the hour or half hour" }, 400);
  }
  const taskMs = parseTaskMinutes(taskMinutes);
  if (typeof taskMs === "string") return c.json({ error: taskMs }, 400);
  const leadMs = parseLeadMinutes(leadMinutes);
  if (typeof leadMs === "string") return c.json({ error: leadMs }, 400);
  const days = parseDays(daysValue);
  if (typeof days === "string") return c.json({ error: days }, 400);

  const start = zonedTimeToUtc(date, time, BUSINESS_TIMEZONE);
  if (start.getTime() - Date.now() < MIN_NOTICE_HOURS * 60 * 60 * 1000) {
    return c.json({ error: `Bookings have to start at least ${MIN_NOTICE_HOURS} hours from now` }, 400);
  }

  const helpers = await findAvailableHelpers(jobWindow(start, leadMs, taskMs, days));
  return c.json({ available: helpers.length > 0 });
});

// The details a trip and its price are worked out from, or an error message.
// onSiteMinutes is the driver's waiting time or the companion's service time, in whole hours.
// roundTrip (default false) asks a driver in our vehicle to bring the customer back
// to the pickup; days (default 1) is how many days the job runs over.
function parseTripRequest(fields: Record<string, unknown>) {
  const { serviceId, vehicleSource, onSiteMinutes, roundTrip = false, days = 1 } = fields;
  const from = parseLatLng(fields.from);
  const to = parseLatLng(fields.to);
  if (!from || !to) return "from and to must be { lat, lng }";
  if (vehicleSource !== "ours" && vehicleSource !== "customer") return 'vehicleSource must be "ours" or "customer"';
  if (typeof onSiteMinutes !== "number" || !Number.isFinite(onSiteMinutes) || onSiteMinutes < 0) {
    return "onSiteMinutes must be a number of minutes, 0 or more";
  }
  // Waiting and service time are booked in whole hours
  if (onSiteMinutes % 60 !== 0) return "onSiteMinutes must be a whole number of hours (a multiple of 60)";
  if (typeof roundTrip !== "boolean") return "roundTrip must be true or false";
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_TRIP_DAYS) {
    return `days must be a whole number from 1 to ${MAX_TRIP_DAYS}`;
  }
  if (typeof serviceId !== "string" || !serviceId) return "serviceId is required";
  return { serviceId, vehicleSource, from, to, onSiteMinutes, roundTrip, days } as const;
}

type TripRequest = Exclude<ReturnType<typeof parseTripRequest>, string>;

// The job's legs from Google (Base → From → To → Base, with To → From before the
// last leg on a round trip), and whether it's auto-approved (path A) with its price,
// or goes to an admin (path B). An error message and HTTP status when the service
// doesn't exist or no route is found.
async function workOutTrip({ serviceId, vehicleSource, from, to, roundTrip, days, ...request }: TripRequest) {
  const [service] = await db
    .select({ serviceType: services.serviceType, autoPriced: services.autoPriced })
    .from(services)
    .where(eq(services.serviceId, serviceId));
  if (!service) return { error: `No service ${serviceId}`, status: 400 as const };
  if (service.serviceType === AIRPORT_TRANSFER && vehicleSource !== "ours") {
    return { error: 'An airport transfer is only in a Lemmido vehicle (vehicleSource "ours")', status: 400 as const };
  }

  // A one-way driver doesn't wait, so any waiting time sent is ignored
  const isRound = isRoundTrip(service.serviceType, vehicleSource, roundTrip);
  const onSiteMinutes = hasOnSiteTime(service.serviceType, isRound) ? request.onSiteMinutes : 0;

  let legs;
  try {
    legs = await fetchTripLegs(from, to, isRound);
  } catch (error) {
    console.error("Couldn't work out the route:", error);
    return { error: "Couldn't work out the route. Please try again.", status: 502 as const };
  }
  const trip = tripFromLegs(legs, onSiteMinutes);

  const rateRows = await db
    .select({ kind: serviceRates.kind, amount: serviceRates.amount })
    .from(serviceRates)
    .where(and(eq(serviceRates.serviceId, serviceId), eq(serviceRates.currency, CURRENCY)));
  const rates: Rates = Object.fromEntries(rateRows.map((row) => [row.kind, row.amount]));

  const quote = quoteBooking({
    serviceType: service.serviceType,
    autoPriced: service.autoPriced,
    days,
    vehicleSource,
    distanceKm: trip.distanceKm,
    driveMinutes: trip.driveMinutes,
    leaveBaseMinutes: trip.leaveBaseMinutes,
    onSiteMinutes,
    rates,
  });
  return { trip: { ...trip, roundTrip: isRound, onSiteMinutes }, quote, serviceType: service.serviceType };
}

// POST /bookings/trip
//   { serviceId: "ser_01", vehicleSource: "ours" | "customer",
//     from: { lat, lng }, to: { lat, lng }, onSiteMinutes: 60, roundTrip?: true, days?: 1 }
// → { legs, distanceKm, driveMinutes, leaveBaseMinutes, taskMinutes, roundTrip,
//     onSiteMinutes, currency, quote, quotes: { INR: quote, USD: quote, ... } }
// The job's legs, the task length to check availability for, and the quote.
// roundTrip and onSiteMinutes say what was actually priced: a driver in the
// customer's vehicle is always a round trip, and a one-way driver doesn't wait.
// A quote with approvalMode "admin" means an admin prices it.
// quote is in INR; quotes has it in every currency there's an exchange rate for.
bookingRoutes.post("/trip", async (c) => {
  const body = await c.req.json().catch(() => null);
  const request = parseTripRequest((body ?? {}) as Record<string, unknown>);
  if (typeof request === "string") return c.json({ error: request }, 400);

  const result = await workOutTrip(request);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  const quotes = Object.fromEntries(
    Object.entries(await exchangeRates()).map(([currency, rate]) => [currency, convertQuote(result.quote, currency, rate)]),
  );
  return c.json({ ...result.trip, currency: CURRENCY, quote: result.quote, quotes });
});

// GET /bookings/price?serviceId=ser_01&vehicleSource=ours&fromLat=9.31&fromLng=76.61
//                    &toLat=9.59&toLng=76.52&onSiteMinutes=60&roundTrip=true&days=1&country=IN
// → { approvalMode: "auto", currency: "INR", amount: 194500, travelAmount, onSiteAmount,
//     billedKm, billedDriveHrs, billedOnSiteHrs, overrunRate }   (amounts in paise)
//   or { approvalMode: "admin", reason }: not auto-approved, so an admin sends the price.
// The price of an auto-approved booking (path A), checked by quoteBooking: an
// auto-priced service, one day, 9 h or less base to base, and every rate it needs.
bookingRoutes.get("/price", async (c) => {
  const number = (name: string) => {
    const value = c.req.query(name);
    return value === undefined || value === "" ? undefined : Number(value);
  };
  const request = parseTripRequest({
    serviceId: c.req.query("serviceId"),
    vehicleSource: c.req.query("vehicleSource"),
    from: { lat: number("fromLat"), lng: number("fromLng") },
    to: { lat: number("toLat"), lng: number("toLng") },
    onSiteMinutes: number("onSiteMinutes"),
    roundTrip: c.req.query("roundTrip") === undefined ? undefined : c.req.query("roundTrip") === "true",
    days: number("days"),
  });
  if (typeof request === "string") return c.json({ error: request }, 400);
  const country = c.req.query("country") ?? "IN";
  if (!isCountry(country)) return c.json({ error: COUNTRY_ERROR }, 400);

  const result = await workOutTrip(request);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  const { quote, currency } = quoteForCountry(result.quote, country, await exchangeRates());
  if (quote.approvalMode === "admin") return c.json(quote);
  return c.json({ ...quote, currency });
});

// The YYYY-MM-DD day n days after another
function addDays(day: string, n: number) {
  return new Date(parseDay(day)! + n * DAY_MS).toISOString().slice(0, 10);
}

// GET /bookings/mine   (Authorization: Bearer <token from the web app's /api/rt-token>)
// → { bookings: [{ bookingId, serviceType, pickup, destination, dateTime, endsAt, description, helperName, ... }] }
// The signed-in customer's own bookings for their dashboard, latest start first.
// Amounts are minor units (paise for INR).
const MY_BOOKINGS_LIMIT = 100;

bookingRoutes.get("/mine", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to see your bookings" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);

  const rows = await db
    .select({
      bookingId: bookings.bookingId,
      serviceType: services.serviceType,
      companionPurpose: bookings.companionPurpose,
      vehicleSource: bookings.vehicleSource,
      airport: bookings.airport,
      airportDirection: bookings.airportDirection,
      linkedBookingId: bookings.linkedBookingId,
      pickup: bookings.pickup,
      destination: bookings.destination,
      dateTime: bookings.dateTime,
      endsAt: bookings.endsAt,
      serviceHrs: bookings.serviceHrs,
      approvalMode: bookings.approvalMode,
      approvalStatus: bookings.approvalStatus,
      quoteAmount: bookings.quoteAmount,
      currency: bookings.currency,
      payBy: bookings.payBy,
      paymentStatus: bookings.paymentStatus,
      jobStatus: bookings.jobStatus,
      jobStage: bookings.jobStage,
      helperAssigned: sql<boolean>`${bookings.helperId} is not null`,
      // Who the booking is for (name, phone) is in here until it has its own fields
      description: bookings.description,
      helperName: users.name,
      denialReason: bookings.denialReason,
      createdAt: bookings.createdAt,
    })
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(users, eq(users.id, bookings.helperId))
    // Unpaid ones too ("awaiting_payment"), so the customer can come back and pay
    .where(eq(bookings.userId, userId))
    .orderBy(desc(bookings.dateTime))
    .limit(MY_BOOKINGS_LIMIT);

  // The current step in words, e.g. "Driver has arrived", for the list's status
  return c.json({ bookings: rows.map((b) => ({ ...b, stageLabel: stageLabel(b, b.jobStage) })) });
});

// Statuses where a booking won't go ahead, so there's nothing to track
const CLOSED_STATUSES = ["denied", "declined", "expired", "cancelled"];

// GET /bookings/mine/:bookingId   (Authorization: Bearer <token from the web app's /api/rt-token>)
// → { booking: {..., stageLabel, stages: [{ key, label, at }]}, helper: { name, phoneNumber } | null, tracking: { token } | null }
// One of the signed-in customer's bookings, with everything the booking page shows.
// tracking.token lets the realtime service (apps/realtime) send them the helper's live
// location; it's only given while a helper is assigned and the job isn't over.
bookingRoutes.get("/mine/:bookingId", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to see your bookings" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);

  const [row] = await db
    .select({
      booking: {
        bookingId: bookings.bookingId,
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
        payBy: bookings.payBy,
        paymentStatus: bookings.paymentStatus,
        denialReason: bookings.denialReason,
        cancellationReason: bookings.cancellationReason,
        cancelledAt: bookings.cancelledAt,
        createdAt: bookings.createdAt,
      },
      helperId: bookings.helperId,
      helperName: users.name,
      helperPhone: users.phoneNumber,
    })
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(users, eq(users.id, bookings.helperId))
    // Someone else's booking id answers like a missing one
    .where(
      and(
        eq(bookings.bookingId, c.req.param("bookingId")),
        eq(bookings.userId, userId),
      ),
    )
    .limit(1);
  if (!row) return c.json({ error: "Booking not found" }, 404);

  const { booking, helperId, helperName, helperPhone } = row;
  const trackable =
    helperId !== null && booking.jobStatus !== "completed" && !CLOSED_STATUSES.includes(booking.approvalStatus);
  return c.json({
    // stages: the helper's steps for this service, each with when it was marked
    // refund: "returned" | "due" | null, for the booking status (refund-state.ts)
    booking: {
      ...booking,
      ...(await jobProgress(booking.bookingId, booking, booking.jobStage)),
      refund: await refundState(booking.bookingId),
    },
    helper: helperId ? { name: helperName, phoneNumber: helperPhone } : null,
    tracking: trackable ? { token: await trackingToken(userId, helperId, booking.bookingId) } : null,
  });
});

// POST /bookings/mine/:bookingId/cancel  { reason? }
// → { booking: { bookingId, approvalStatus: "cancelled" },
//     refund: { status: "refunded" | "due" | "none" | "not_refundable", amount?, currency? } }
// The customer cancels one of their open bookings before the job starts; its helper is
// released. Paid and cancelled REFUND_CUTOFF_HOURS (48) or more before the service
// time: refunded in full through Razorpay ("due" if Razorpay fails; an admin retries).
// Closer than that: not refundable.
bookingRoutes.post("/mine/:bookingId/cancel", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to cancel a booking" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);
  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  if (body.reason !== undefined && typeof body.reason !== "string") return c.json({ error: "reason must be text" }, 400);
  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  const bookingId = c.req.param("bookingId");

  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select({
        approvalStatus: bookings.approvalStatus,
        jobStatus: bookings.jobStatus,
        dateTime: bookings.dateTime,
        paymentStatus: bookings.paymentStatus,
      })
      .from(bookings)
      // Someone else's booking id answers like a missing one
      .where(and(eq(bookings.bookingId, bookingId), eq(bookings.userId, userId)))
      .for("update")
      .limit(1);
    if (!booking) return { error: "Booking not found", status: 404 as const };
    // Open bookings, and unpaid auto-approved ones the customer no longer wants
    if (!([...bookingsAreOpen, "awaiting_payment"] as readonly string[]).includes(booking.approvalStatus)) {
      return { error: "This booking can't be cancelled any more", status: 409 as const };
    }
    if (booking.jobStatus !== "scheduled") {
      return { error: "The service has already started, so it can't be cancelled. Please call us.", status: 409 as const };
    }
    const now = new Date();
    await cancelBooking(tx, { bookingId, by: userId, reason, at: now });
    return { paid: booking.paymentStatus === "paid", refundable: refundableOnCancel(booking.dateTime, now) };
  });
  if ("error" in result) return c.json({ error: result.error }, result.status);

  const refund = !result.paid
    ? { status: "none" as const }
    : result.refundable
      ? await refundBooking(bookingId, "Cancelled by the customer")
      : { status: "not_refundable" as const };
  return c.json({
    booking: { bookingId, approvalStatus: "cancelled" },
    refund: "error" in refund ? { status: refund.status, amount: refund.amount, currency: refund.currency } : refund,
    refundCutoffHours: REFUND_CUTOFF_HOURS,
  });
});

type BookingValues = typeof bookings.$inferInsert;

// A booking as the customer asked for it, checked and priced, ready to save: the row
// (less its id and customer) and what POST /bookings answers with. Or why it can't be
// booked, with the HTTP status. The trip and price are worked out here again, never
// taken from the browser. `fields` is the body POST /bookings takes; `airportTransfer`
// says it's one leg of an airport transfer, which only POST /bookings/airport-transfer books.
async function prepareBooking(fields: Record<string, unknown>, airportTransfer = false) {
  const fail = (error: string, status: 400 | 409 | 502 = 400) => ({ error, status });
  const request = parseTripRequest(fields);
  if (typeof request === "string") return fail(request);
  const { date, time, endDate, companionPurpose, description, country = "IN" } = fields;
  if (!isCountry(country)) return fail(COUNTRY_ERROR);
  const pickup = (fields.from as Record<string, unknown>).address;
  const destination = (fields.to as Record<string, unknown>).address;
  if (typeof pickup !== "string" || !pickup.trim() || typeof destination !== "string" || !destination.trim()) {
    return fail("from and to need an address");
  }
  if (typeof date !== "string" || parseDay(date) === null) return fail("date must be a date written as YYYY-MM-DD");
  if (typeof time !== "string" || !isSlotTime(time)) return fail("time must be HH:MM on the hour or half hour");
  // The last day has to agree with the number of days, so the two can't disagree
  const lastDay = addDays(date, request.days - 1);
  if (request.days > 1 && endDate !== lastDay) {
    return fail(`endDate must be ${lastDay}, the last of the ${request.days} days from date`);
  }
  if (request.days === 1 && endDate !== undefined && endDate !== date) {
    return fail("endDate must be the same as date for a one-day booking (or left out)");
  }
  if (description !== undefined && typeof description !== "string") return fail("description must be text");

  const start = zonedTimeToUtc(date, time, BUSINESS_TIMEZONE);
  if (start.getTime() - Date.now() < MIN_NOTICE_HOURS * HOUR_MS) {
    return fail(`Bookings have to start at least ${MIN_NOTICE_HOURS} hours from now`);
  }

  const result = await workOutTrip(request);
  if ("error" in result) return fail(result.error, result.status);
  const { trip, serviceType } = result;
  if ((serviceType === AIRPORT_TRANSFER) !== airportTransfer) {
    return fail(
      airportTransfer
        ? `${request.serviceId} isn't an airport transfer`
        : "Airport transfers are booked with POST /bookings/airport-transfer",
    );
  }
  if (airportTransfer && request.days !== 1) return fail("An airport transfer leg is on one day");
  // Converted once, here: the price stays the same until it's paid
  const { quote, currency } = quoteForCountry(result.quote, country, await exchangeRates());

  // Only a companion booking says where the companion goes
  let purpose: CompanionPurpose | null = null;
  if (serviceType === "companion") {
    if (!COMPANION_PURPOSES.includes(companionPurpose as CompanionPurpose)) {
      return fail(`companionPurpose must be one of ${COMPANION_PURPOSES.join(", ")}`);
    }
    purpose = companionPurpose as CompanionPurpose;
  } else if (companionPurpose !== undefined) {
    return fail("Only a companion booking has a companionPurpose");
  }

  const times = bookingTimes(start, trip, trip.onSiteMinutes, request.days);
  const [fullDay] = await fullDays(date, lastDay);
  if (fullDay) {
    return fail(
      request.days > 1 ? `${fullDay} is fully booked. Please pick other days.` : "That day is fully booked. Please pick another day.",
      409,
    );
  }
  // Both paths: a helper must be free for the whole job, base to base, before it's
  // saved, so neither the customer (path A) nor an admin (path B) is left with a job
  // nobody can take. This doesn't hold one: path A's payment and path B's approval
  // check again and assign them (R8).
  const helpers = await findAvailableHelpers({ start: times.jobStartsAt, end: times.endsAt });
  if (helpers.length === 0) return fail("No helper is free for that time any more. Please pick another one.", 409);

  const auto = quote.approvalMode === "auto";
  const values = {
    serviceId: request.serviceId,
    companionPurpose: purpose,
    vehicleSource: request.vehicleSource,
    description: typeof description === "string" && description.trim() ? description.trim() : null,
    pickup: pickup.trim(),
    destination: destination.trim(),
    distanceKm: trip.distanceKm.toFixed(2),
    roundTrip: trip.roundTrip,
    dateTime: start,
    // The driver's waiting time or the companion's service time
    serviceHrs: (trip.onSiteMinutes / 60).toFixed(1),
    jobStartsAt: times.jobStartsAt,
    endsAt: times.endsAt,
    plannedEndsAt: times.endsAt,
    effortHrs: times.effortHrs.toFixed(1),
    blockedUntil: times.blockedUntil,
    // Path B: the admin sets the price, and this rate, with the quote
    overrunRate: auto ? quote.overrunRate : 0,
    approvalMode: quote.approvalMode,
    approvalStatus: auto ? "awaiting_payment" : "pending_approval",
    quoteAmount: auto ? quote.amount : null,
    currency,
    confirmBy: times.confirmBy,
    paymentStatus: "unpaid",
  } satisfies Omit<BookingValues, "bookingId" | "userId">;
  const response = {
    approvalMode: quote.approvalMode,
    approvalStatus: values.approvalStatus,
    quoteAmount: values.quoteAmount,
    currency,
    dateTime: start,
    jobStartsAt: times.jobStartsAt,
    endsAt: times.endsAt,
    ...(auto ? {} : { reason: quote.reason }),
  };
  return { values, response };
}

type PreparedBooking = Exclude<Awaited<ReturnType<typeof prepareBooking>>, { error: string }>;

const newBookingId = () => `bk_${randomBytes(8).toString("hex")}`;

// POST /bookings   (Authorization: Bearer <token from the web app's /api/rt-token>)
//   { serviceId, vehicleSource, from: { lat, lng, address }, to: { lat, lng, address },
//     onSiteMinutes, date: "YYYY-MM-DD", time: "HH:MM", roundTrip?, days?, endDate?,
//     companionPurpose?, description?, country? }
// country (IN, GB, US, CA or IE, default IN) sets the currency the booking is charged in.
// → 201 { bookingId, approvalMode, approvalStatus, quoteAmount, currency, ... }
// A job over several days sends days and endDate, its last day (date + days − 1).
// It goes to an admin, and takes a slot on every day from date to endDate.
// Saves the signed-in customer's booking. Path A (auto) isn't a booking until it's
// paid right after (POST /payments/orders), which assigns a helper; path B (admin)
// waits for an admin's quote. Airport transfers use POST /bookings/airport-transfer.
bookingRoutes.post("/", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to book" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const prepared = await prepareBooking(body ?? {});
  if ("error" in prepared) return c.json({ error: prepared.error }, prepared.status);

  const bookingId = newBookingId();
  await db.insert(bookings).values({ ...prepared.values, bookingId, userId });
  // Path A gets its email once it's paid. Not awaited, so the customer doesn't wait for it.
  if (prepared.values.approvalMode === "admin") void sendBookingEmail(bookingId, "requested");

  return c.json({ bookingId, ...prepared.response }, 201);
});

// One leg of an airport transfer from the request body, as POST /bookings fields, or an
// error message. The airport end is set from AIRPORTS, never taken from the browser.
// The outbound leg goes from the customer's place to the airport; the return leg from
// an airport (not necessarily the same one) to any place.
function airportLegFields(
  leg: unknown,
  direction: "to_airport" | "from_airport",
  shared: { description: unknown; country: unknown },
) {
  const name = direction === "to_airport" ? "outbound" : "return";
  const { airport, date, time, place } = (leg ?? {}) as Record<string, unknown>;
  if (!isAirportCode(airport)) return `${name}.airport must be "cok" or "trv"`;
  const point = parseLatLng(place);
  const address = (place as Record<string, unknown> | undefined)?.address;
  if (!point || typeof address !== "string" || !address.trim()) {
    return `${name}.place must be { lat, lng, address }`;
  }
  const airportEnd = { lat: AIRPORTS[airport].lat, lng: AIRPORTS[airport].lng, address: AIRPORTS[airport].address };
  const placeEnd = { ...point, address };
  return {
    airport: airport as AirportCode,
    fields: {
      serviceId: AIRPORT_TRANSFER_SERVICE_ID,
      vehicleSource: "ours",
      onSiteMinutes: 0,
      from: direction === "to_airport" ? placeEnd : airportEnd,
      to: direction === "to_airport" ? airportEnd : placeEnd,
      date,
      time,
      ...shared,
    } as Record<string, unknown>,
  };
}

// POST /bookings/airport-transfer   (Authorization: Bearer <token from the web app's /api/rt-token>)
//   { outbound?: { place: { lat, lng, address }, airport: "cok" | "trv", date, time },
//     return?:   { airport: "cok" | "trv", place: { lat, lng, address }, date, time },
//     description?, country? }
// → 201 { outbound?: { bookingId, ... }, return?: { bookingId, ... } }  (each as POST /bookings answers)
// An airport transfer in a Lemmido vehicle: the customer's place to the airport, and/or
// back from an airport (either one) to any place, each leg at its own date and time.
// Each leg is its own booking, priced and paid on its own (POST /payments/orders), and
// the two point at each other (linked_booking_id). Both are saved, or neither.
bookingRoutes.post("/airport-transfer", async (c) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json({ error: "Please sign in to book" }, 401);
  if (!(await userIsCustomer(userId))) return c.json(NOT_A_CUSTOMER, 403);

  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const shared = { description: body.description, country: body.country };
  if (body.outbound === undefined && body.return === undefined) {
    return c.json({ error: "Book an outbound leg, a return leg, or both" }, 400);
  }

  const legs: { direction: "to_airport" | "from_airport"; airport: AirportCode; fields: Record<string, unknown> }[] = [];
  for (const [direction, leg] of [["to_airport", body.outbound], ["from_airport", body.return]] as const) {
    if (leg === undefined) continue;
    const parsed = airportLegFields(leg, direction, shared);
    if (typeof parsed === "string") return c.json({ error: parsed }, 400);
    legs.push({ direction, ...parsed });
  }

  const prepared: (PreparedBooking & (typeof legs)[number] & { bookingId: string })[] = [];
  for (const leg of legs) {
    const result = await prepareBooking(leg.fields, true);
    const name = leg.direction === "to_airport" ? "Outbound" : "Return";
    if ("error" in result) return c.json({ error: `${name} trip: ${result.error}` }, result.status);
    prepared.push({ ...leg, ...result, bookingId: newBookingId() });
  }
  const [first, second] = prepared;
  if (first && second && second.values.dateTime.getTime() <= first.values.dateTime.getTime()) {
    return c.json({ error: "The return trip has to be after the outbound one" }, 400);
  }

  await db.transaction(async (tx) => {
    for (const leg of prepared) {
      await tx.insert(bookings).values({
        ...leg.values,
        bookingId: leg.bookingId,
        userId,
        airport: leg.airport,
        airportDirection: leg.direction,
      });
    }
    // Saved first, so each can point at the other
    if (first && second) {
      await tx.update(bookings).set({ linkedBookingId: second.bookingId }).where(eq(bookings.bookingId, first.bookingId));
      await tx.update(bookings).set({ linkedBookingId: first.bookingId }).where(eq(bookings.bookingId, second.bookingId));
    }
  });
  for (const leg of prepared) {
    if (leg.values.approvalMode === "admin") void sendBookingEmail(leg.bookingId, "requested");
  }

  const answer = (leg: (typeof prepared)[number] | undefined) =>
    leg ? { bookingId: leg.bookingId, ...leg.response } : undefined;
  return c.json(
    {
      outbound: answer(prepared.find((leg) => leg.direction === "to_airport")),
      return: answer(prepared.find((leg) => leg.direction === "from_airport")),
    },
    201,
  );
});
