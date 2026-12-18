import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { eq } from "drizzle-orm";
import { bookings, db, services, users } from "@lemmido/db";
import { BUSINESS_TIMEZONE } from "@lemmido/shared";
import { button, detailsTable, escapeHtml, layout, paragraph, type DetailValue } from "./email-template.ts";

// Emails to customers, sent with Amazon SES. The client reads AWS_REGION,
// AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY itself.

const TIMEOUT_MS = 10_000;

// Same names as the dashboard (lemmido_frontend booking-details.tsx)
const SERVICE_NAMES: Record<string, string> = {
  driver: "Driver",
  companion: "Companion",
  tour_package: "Tour package",
  staycation: "Staycation",
  property: "Property care",
  airport_transfer: "Airport transfer",
};

let client: SESv2Client | undefined;

// A place as a short link to Google Maps: its first 100 letters, then ".."
function placeLink(address: string) {
  const letters = [...address];
  return {
    text: letters.length > 100 ? `${letters.slice(0, 100).join("").trimEnd()}..` : address,
    url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`,
  };
}

async function sendEmail(to: string, subject: string, text: string, html: string) {
  client ??= new SESv2Client();
  await client.send(
    new SendEmailCommand({
      FromEmailAddress: process.env.SES_FROM,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: { Text: { Data: text, Charset: "UTF-8" }, Html: { Data: html, Charset: "UTF-8" } },
        },
      },
    }),
    { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
  );
}

const BOOKING_EMAILS = {
  // Paid on the site, or after accepting a quote
  confirmed: {
    subject: "Booking confirmed",
    title: "Your booking is confirmed",
    preheader: "Thank you for your payment. Here are your booking details.",
    intro: "Thank you for your payment. Your booking is confirmed.",
    footer: "You're getting this because you booked with Lemmido.",
  },
  // Waiting for an admin to price and approve it
  requested: {
    subject: "Booking request received",
    title: "We've got your request",
    preheader: "Our team will review it and send you a quote by email.",
    intro:
      "We've received your booking request. Our team will review it and send you a quote by email. It isn't confirmed yet, and you pay only if you accept the quote.",
    footer: "You're getting this because you asked Lemmido for a booking.",
  },
};

// Emails the customer about their booking. Never throws: the booking stands whether or
// not the email goes out.
export async function sendBookingEmail(bookingId: string, kind: keyof typeof BOOKING_EMAILS) {
  const { subject, title, preheader, intro, footer } = BOOKING_EMAILS[kind];
  if (!process.env.SES_FROM || !process.env.AWS_REGION) {
    console.warn(`No "${subject}" email for ${bookingId}: SES_FROM and AWS_REGION aren't set`);
    return;
  }
  try {
    const [row] = await db
      .select({ booking: bookings, serviceType: services.serviceType, name: users.name, email: users.email })
      .from(bookings)
      .innerJoin(users, eq(users.id, bookings.userId))
      .innerJoin(services, eq(services.serviceId, bookings.serviceId))
      .where(eq(bookings.bookingId, bookingId));
    if (!row) throw new Error("Booking not found");
    const { booking } = row;

    const when = booking.dateTime.toLocaleString("en-IN", {
      timeZone: BUSINESS_TIMEZONE,
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    const paid = new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: booking.currency,
      trailingZeroDisplay: "stripIfInteger",
    }).format((booking.quoteAmount ?? 0) / 100);

    const details: [label: string, value: DetailValue][] = [
      ["Booking", booking.bookingId],
      ["Service", SERVICE_NAMES[row.serviceType] ?? row.serviceType],
      ["When", `${when} (India time)`],
      ...(booking.pickup ? [["Pickup", placeLink(booking.pickup)] as (typeof details)[number]] : []),
      ["Destination", placeLink(booking.destination)],
      kind === "confirmed" ? ["Paid", paid] : ["Price", "To be quoted"],
    ];
    const site = (process.env.WEB_ORIGIN ?? "http://localhost:3000").split(",")[0]!.trim();
    const link = `${site}/dashboard/bookings/${encodeURIComponent(booking.bookingId)}`;

    const text = [
      `Hi ${row.name},`,
      intro,
      details.map(([label, value]) => `${label}: ${typeof value === "string" ? value : `${value.text} ${value.url}`}`).join("\n"),
      `See your booking: ${link}`,
      "Lemmido",
    ].join("\n\n");
    const firstName = row.name.trim().split(/\s+/)[0];
    const html = layout({
      site,
      preheader,
      title,
      content: [
        paragraph(firstName ? `Hi ${escapeHtml(firstName)},` : "Hello,"),
        paragraph(escapeHtml(intro)),
        detailsTable(details),
        button(link, "See your booking"),
        paragraph("Thank you for choosing Lemmido."),
      ].join("\n"),
      footer,
    });
    await sendEmail(row.email, `${subject}: ${booking.bookingId}`, text, html);
  } catch (error) {
    console.error(`Couldn't send the "${subject}" email for ${bookingId}:`, error);
  }
}

const OVERRUN_EMAILS = {
  // Sent when the helper finishes a job after its planned end
  due: {
    subject: "Extra time on your booking",
    title: "Your job ran over time",
    preheader: "Your job took longer than planned. Here's the bill for the extra time.",
    intro:
      "Your job took longer than planned, so there's a bill for the extra time, at the hourly rate shown when you booked. Extra time is counted in half hours, rounded up. You can pay it online now.",
    footer: "You're getting this because you booked with Lemmido.",
  },
  // Sent once the extra bill is paid
  paid: {
    subject: "Extra time paid",
    title: "Thank you for your payment",
    preheader: "We've received your payment for the extra time.",
    intro: "We've received your payment for the extra time on your booking. Nothing more is due.",
    footer: "You're getting this because you booked with Lemmido.",
  },
};

// Emails the customer about the extra bill for a job that ran over. Never throws.
export async function sendOverrunEmail(bookingId: string, kind: keyof typeof OVERRUN_EMAILS) {
  const { subject, title, preheader, intro, footer } = OVERRUN_EMAILS[kind];
  if (!process.env.SES_FROM || !process.env.AWS_REGION) {
    console.warn(`No "${subject}" email for ${bookingId}: SES_FROM and AWS_REGION aren't set`);
    return;
  }
  try {
    const [row] = await db
      .select({ booking: bookings, serviceType: services.serviceType, name: users.name, email: users.email })
      .from(bookings)
      .innerJoin(users, eq(users.id, bookings.userId))
      .innerJoin(services, eq(services.serviceId, bookings.serviceId))
      .where(eq(bookings.bookingId, bookingId));
    if (!row) throw new Error("Booking not found");
    const { booking } = row;
    if (booking.overrunAmount === null || booking.overrunHrs === null) throw new Error("No extra bill on this booking");

    const money = (amount: number) =>
      new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: booking.currency,
        trailingZeroDisplay: "stripIfInteger",
      }).format(amount / 100);
    const time = (at: Date) =>
      at.toLocaleString("en-IN", {
        timeZone: BUSINESS_TIMEZONE,
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
      });

    const details: [label: string, value: DetailValue][] = [
      ["Booking", booking.bookingId],
      ["Service", SERVICE_NAMES[row.serviceType] ?? row.serviceType],
      ["Planned end", `${time(booking.plannedEndsAt)} (India time)`],
      ...(booking.completedAt ? [["Finished", `${time(booking.completedAt)} (India time)`] as (typeof details)[number]] : []),
      ["Extra time", `${Number(booking.overrunHrs)} h × ${money(booking.overrunRate)}/h`],
      [kind === "paid" ? "Paid" : "Amount due", money(booking.overrunAmount)],
    ];
    const site = (process.env.WEB_ORIGIN ?? "http://localhost:3000").split(",")[0]!.trim();
    // The booking page shows the Pay button while the bill is due
    const link = `${site}/dashboard/bookings/${encodeURIComponent(booking.bookingId)}`;
    const action = kind === "due" ? `Pay ${money(booking.overrunAmount)}` : "See your booking";

    const text = [
      `Hi ${row.name},`,
      intro,
      details.map(([label, value]) => `${label}: ${typeof value === "string" ? value : `${value.text} ${value.url}`}`).join("\n"),
      `${action}: ${link}`,
      "Lemmido",
    ].join("\n\n");
    const firstName = row.name.trim().split(/\s+/)[0];
    const html = layout({
      site,
      preheader,
      title,
      content: [
        paragraph(firstName ? `Hi ${escapeHtml(firstName)},` : "Hello,"),
        paragraph(escapeHtml(intro)),
        detailsTable(details),
        button(link, action),
        paragraph("Thank you for choosing Lemmido."),
      ].join("\n"),
      footer,
    });
    await sendEmail(row.email, `${subject}: ${booking.bookingId}`, text, html);
  } catch (error) {
    console.error(`Couldn't send the "${subject}" email for ${bookingId}:`, error);
  }
}
