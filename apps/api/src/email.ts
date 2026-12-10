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
