import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { and, asc, count, eq, gt, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { account, adminAlerts, bookings, bookingsAreOpen, db, HELPER_SKILLS, helperProfiles, services, users } from "@lemmido/db";
import { BUSINESS_TIMEZONE, nextDay, zonedTimeToUtc } from "@lemmido/shared";
import {
  CognitoSetupError,
  CognitoUserError,
  deleteUser,
  inviteUser,
  resendInvite,
  setUserEnabled,
  updateUserAttributes,
} from "../cognito-admin.ts";

// /admin/helpers: adding helpers and keeping their profiles. Mounted inside
// adminRoutes, so every route here already has a signed-in admin.
//
// Helpers never sign themselves up. An admin adds one here, which creates their
// Cognito login (Cognito emails them a temporary password), their user row with the
// employee role, and their profile. They then sign in at /helper/login and pick a password.

export const adminHelperRoutes = new Hono<{ Variables: { adminId: string } }>();

function adminError(code: string, message: string) {
  return { error: { code, message } };
}

function validationError(error: z.ZodError) {
  const issue = error.issues[0];
  const field = issue?.path.join(".");
  return adminError("VALIDATION", issue ? (field ? `${field}: ${issue.message}` : issue.message) : "Invalid body");
}

// Cognito failures: the admin's to fix (409/400), or our setup (503)
adminHelperRoutes.onError((error, c) => {
  if (error instanceof CognitoUserError) {
    return c.json(adminError(error.code, error.message), error.code === "VALIDATION" ? 400 : 409);
  }
  if (error instanceof CognitoSetupError) {
    console.error(`${c.req.method} ${c.req.path}:`, error.message);
    return c.json(adminError("NOT_CONFIGURED", "Helper logins aren't set up on the server yet (Cognito settings missing)."), 503);
  }
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json(adminError("INTERNAL", "Something went wrong"), 500);
});

// ---- Request bodies (snake_case, like the other admin routes)

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const profileFields = {
  title: z.string().trim().min(1).max(80).optional(),
  date_of_birth: z.iso
    .date()
    .nullish()
    .refine((d) => !d || new Date(d) < new Date(), "must be in the past"),
  experience_years: z.number().int().min(0).max(80).nullish(),
  location: optionalText(120),
  about: optionalText(4000),
  skills: z.array(z.enum(HELPER_SKILLS)).max(HELPER_SKILLS.length).optional(),
  languages: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  id_verified: z.boolean().optional(),
  police_verified: z.boolean().optional(),
};

const name = z.string().trim().min(1).max(150);
const phoneNumber = z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "use the international format, e.g. +919876543210");

const createHelperSchema = z.object({
  name,
  // What they sign in with (an alias in the pool); also where the invite goes
  email: z.email().trim().toLowerCase().max(255),
  phone_number: phoneNumber,
  ...profileFields,
});

const updateHelperSchema = z.object({ name: name.optional(), phone_number: phoneNumber.optional(), ...profileFields });

// The profile columns set by a body (only the fields it has)
function profileValues(body: z.infer<typeof updateHelperSchema>) {
  const values: Partial<typeof helperProfiles.$inferInsert> = {};
  if (body.title !== undefined) values.title = body.title;
  if (body.date_of_birth !== undefined) values.dateOfBirth = body.date_of_birth ?? null;
  if (body.experience_years !== undefined) values.experienceYears = body.experience_years ?? null;
  if (body.location !== undefined) values.location = body.location;
  if (body.about !== undefined) values.about = body.about;
  if (body.skills !== undefined) values.skills = [...new Set(body.skills)];
  if (body.languages !== undefined) values.languages = [...new Set(body.languages)];
  if (body.id_verified !== undefined) values.idVerified = body.id_verified;
  if (body.police_verified !== undefined) values.policeVerified = body.police_verified;
  return values;
}

// ---- Reading helpers

const helperColumns = {
  id: users.id,
  name: users.name,
  email: users.email,
  phoneNumber: users.phoneNumber,
  image: users.image,
  deactivatedAt: users.deactivatedAt,
  createdAt: users.createdAt,
  // Whether they also signed up as a customer: deleting them then only removes the helper role
  customerAccount: users.customerAccount,
  // Drizzle treats the whole object as missing (no profile row) when its FIRST column
  // is null, so that must be a NOT NULL one: title, not cognitoUsername
  profile: {
    title: helperProfiles.title,
    cognitoUsername: helperProfiles.cognitoUsername,
    dateOfBirth: helperProfiles.dateOfBirth,
    experienceYears: helperProfiles.experienceYears,
    location: helperProfiles.location,
    about: helperProfiles.about,
    skills: helperProfiles.skills,
    languages: helperProfiles.languages,
    idVerified: helperProfiles.idVerified,
    policeVerified: helperProfiles.policeVerified,
  },
  // Open bookings of theirs that haven't finished, which deactivating would strand
  upcomingJobs: sql<number>`(
    SELECT count(*)::int FROM ${bookings}
    WHERE ${bookings.helperId} = ${users.id}
      AND ${inArray(bookings.approvalStatus, [...bookingsAreOpen])}
      AND ${bookings.jobStatus} <> 'completed'
      AND ${bookings.endsAt} > now()
  )`,
};

function helpersQuery(extra?: SQL) {
  return db
    .select(helperColumns)
    .from(users)
    .leftJoin(helperProfiles, eq(helperProfiles.userId, users.id))
    .where(and(eq(users.role, "employee"), extra));
}

async function findHelper(id: string) {
  const [row] = await helpersQuery(eq(users.id, id)).limit(1);
  return row ? withAge(row) : null;
}

// Whole years since `dateOfBirth` (YYYY-MM-DD), or null
export function ageFrom(dateOfBirth: string | null | undefined) {
  if (!dateOfBirth) return null;
  const [y, m, d] = dateOfBirth.split("-").map(Number);
  const now = new Date();
  let age = now.getFullYear() - y!;
  if (now.getMonth() + 1 < m! || (now.getMonth() + 1 === m && now.getDate() < d!)) age -= 1;
  return age;
}

function withAge<T extends { profile: { dateOfBirth: string | null } | null }>(row: T) {
  return { ...row, age: ageFrom(row.profile?.dateOfBirth) };
}

// GET /admin/helpers → every helper, active ones first, then by name
adminHelperRoutes.get("/", async (c) => {
  const rows = await helpersQuery().orderBy(sql`${users.deactivatedAt} IS NOT NULL`, asc(users.name));
  return c.json({ helpers: rows.map(withAge) });
});

// GET /admin/helpers/:id → one helper and their profile
adminHelperRoutes.get("/:id", async (c) => {
  const helper = await findHelper(c.req.param("id"));
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);
  return c.json({ helper });
});

const timelineRange = z.object({ from: z.iso.date(), to: z.iso.date() })
  .refine(({ from, to }) => from <= to, "End date must be on or after the start date");

adminHelperRoutes.get("/:id/jobs", async (c) => {
  const parsed = timelineRange.safeParse(c.req.query());
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const id = c.req.param("id");
  const [helper] = await db.select({ id: users.id }).from(users)
    .where(and(eq(users.id, id), eq(users.role, "employee")));
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);

  // Both calendar dates are inclusive. Jobs ending at the first midnight are outside the window.
  const start = zonedTimeToUtc(parsed.data.from, "00:00", BUSINESS_TIMEZONE);
  const end = zonedTimeToUtc(nextDay(parsed.data.to), "00:00", BUSINESS_TIMEZONE);
  const jobs = await db.select({
    bookingId: bookings.bookingId,
    serviceType: services.serviceType,
    customerName: users.name,
    destination: bookings.destination,
    jobStartsAt: bookings.jobStartsAt,
    endsAt: bookings.endsAt,
    approvalStatus: bookings.approvalStatus,
    jobStatus: bookings.jobStatus,
  })
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(users, eq(users.id, bookings.userId))
    .where(and(
      eq(bookings.helperId, id),
      inArray(bookings.approvalStatus, [...bookingsAreOpen]),
      lt(bookings.jobStartsAt, end),
      gt(bookings.endsAt, start),
    ))
    .orderBy(asc(bookings.jobStartsAt), asc(bookings.bookingId));
  return c.json({ jobs });
});

// POST /admin/helpers { name, email, phone_number, ...profile }
// → 201 { helper }. Cognito emails them a temporary password; they sign in with their
// email. Cognito still needs a username, so a random id is made (never shown).
adminHelperRoutes.post("/", async (c) => {
  const parsed = createHelperSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const body = parsed.data;

  // Checked first so nothing is created in Cognito for a clash we already know of
  const [clash] = await db
    .select({ email: users.email, phoneNumber: users.phoneNumber })
    .from(users)
    .where(or(eq(sql`lower(${users.email})`, body.email), eq(users.phoneNumber, body.phone_number)))
    .limit(1);
  if (clash?.email.toLowerCase() === body.email) {
    return c.json(adminError("EMAIL_IN_USE", "An account with that email already exists."), 409);
  }
  if (clash) return c.json(adminError("PHONE_IN_USE", "Another account already uses that phone number."), 409);

  // A plain UUID: it can't look like an email (the pool has email as an alias), and the
  // web app never uses one as a display name
  const username = randomUUID();
  const { sub } = await inviteUser({ username, email: body.email, name: body.name, phoneNumber: body.phone_number });

  const userId = randomUUID();
  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        name: body.name,
        email: body.email,
        emailVerified: true,
        phoneNumber: body.phone_number,
        role: "employee",
        // Helper only: they add a customer account themselves by signing up
        customerAccount: false,
      });
      // Linked up front, so their first sign-in finds this user rather than making a customer
      await tx.insert(account).values({ id: randomUUID(), accountId: sub, providerId: "cognito", userId });
      await tx.insert(helperProfiles).values({ userId, cognitoUsername: username, ...profileValues(body) });
    });
  } catch (error) {
    // Don't leave a login behind that has no user
    await deleteUser(username).catch((e) => console.error("[helpers] Couldn't remove the Cognito user after a failed save:", e));
    throw error;
  }

  return c.json({ helper: await findHelper(userId) }, 201);
});

// PATCH /admin/helpers/:id { name?, phone_number?, ...profile } → { helper }
adminHelperRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const parsed = updateHelperSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validationError(parsed.error), 400);
  const body = parsed.data;

  const helper = await findHelper(id);
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);

  if (body.phone_number !== undefined && body.phone_number !== helper.phoneNumber) {
    const [taken] = await db
      .select({ n: count() })
      .from(users)
      .where(and(eq(users.phoneNumber, body.phone_number), ne(users.id, id)));
    if (taken && taken.n > 0) return c.json(adminError("PHONE_IN_USE", "Another account already uses that phone number."), 409);
  }

  // Cognito first: if it refuses, nothing here has changed
  const username = helper.profile?.cognitoUsername;
  if (username) await updateUserAttributes(username, { name: body.name, phoneNumber: body.phone_number });

  await db.transaction(async (tx) => {
    const userValues = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.phone_number !== undefined ? { phoneNumber: body.phone_number } : {}),
    };
    if (Object.keys(userValues).length > 0) await tx.update(users).set(userValues).where(eq(users.id, id));
    const values = profileValues(body);
    // Helpers added before profiles existed (or seeded ones) get their row now
    await tx
      .insert(helperProfiles)
      .values({ userId: id, ...values })
      .onConflictDoUpdate({ target: helperProfiles.userId, set: { ...values, updatedAt: new Date() } });
  });

  return c.json({ helper: await findHelper(id) });
});

// POST /admin/helpers/:id/resend-invite → { ok }. A new temporary password by
// email, for a helper who hasn't signed in yet (or whose invite expired).
adminHelperRoutes.post("/:id/resend-invite", async (c) => {
  const helper = await findHelper(c.req.param("id"));
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);
  if (helper.deactivatedAt) return c.json(adminError("DEACTIVATED", "Reactivate this helper first."), 409);
  const username = helper.profile?.cognitoUsername;
  if (!username) return c.json(adminError("NO_LOGIN", "This helper wasn't added here, so there's no invite to resend."), 409);
  await resendInvite(username);
  return c.json({ ok: true });
});

// POST /admin/helpers/:id/deactivate → { helper }. They can no longer sign in, and
// aren't offered for new bookings. Refused while they still have jobs to do.
adminHelperRoutes.post("/:id/deactivate", async (c) => {
  const id = c.req.param("id");
  const helper = await findHelper(id);
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);
  if (helper.deactivatedAt) return c.json({ helper });
  if (helper.upcomingJobs > 0) {
    return c.json(
      adminError("HAS_JOBS", `This helper still has ${helper.upcomingJobs} upcoming job${helper.upcomingJobs === 1 ? "" : "s"}. Move them to another helper first.`),
      409,
    );
  }
  const username = helper.profile?.cognitoUsername;
  if (username) await setUserEnabled(username, false);
  await db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, id));
  return c.json({ helper: await findHelper(id) });
});

// POST /admin/helpers/:id/reactivate → { helper }
adminHelperRoutes.post("/:id/reactivate", async (c) => {
  const id = c.req.param("id");
  const helper = await findHelper(id);
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);
  const username = helper.profile?.cognitoUsername;
  if (username) await setUserEnabled(username, true);
  await db.update(users).set({ deactivatedAt: null }).where(eq(users.id, id));
  return c.json({ helper: await findHelper(id) });
});

// DELETE /admin/helpers/:id → { result: "customer" | "deleted" }
// Takes away the helper role. Someone who also signed up as a customer stays one: their
// role becomes customer, their helper profile goes, and their login stays (switched
// back on if they were deactivated). Anyone else is deleted outright: their Cognito
// login, then their user row (profile, sessions and accounts go with it).
// Refused while they have upcoming jobs, and for a helper-only account that has past
// jobs or alerts: bookings keep their helper, so deactivate those instead.
adminHelperRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const helper = await findHelper(id);
  if (!helper) return c.json(adminError("HELPER_NOT_FOUND", "Helper not found"), 404);
  if (helper.upcomingJobs > 0) {
    return c.json(
      adminError("HAS_JOBS", `This helper still has ${helper.upcomingJobs} upcoming job${helper.upcomingJobs === 1 ? "" : "s"}. Move them to another helper first.`),
      409,
    );
  }
  const username = helper.profile?.cognitoUsername;

  if (helper.customerAccount) {
    // Their login is also their customer login: keep it, and make sure it works
    if (username && helper.deactivatedAt) await setUserEnabled(username, true);
    await db.transaction(async (tx) => {
      await tx.update(users).set({ role: "customer", deactivatedAt: null }).where(eq(users.id, id));
      await tx.delete(helperProfiles).where(eq(helperProfiles.userId, id));
    });
    return c.json({ result: "customer" });
  }

  const [jobs] = await db.select({ n: count() }).from(bookings).where(eq(bookings.helperId, id));
  const [alerts] = await db.select({ n: count() }).from(adminAlerts).where(eq(adminAlerts.helperId, id));
  const history = (jobs?.n ?? 0) + (alerts?.n ?? 0);
  if (history > 0) {
    return c.json(
      adminError(
        "HAS_HISTORY",
        "This helper has past jobs, and those bookings keep their helper on record, so they can't be deleted. Deactivate them instead.",
      ),
      409,
    );
  }

  // Cognito first: if the user row went first and this failed, the login would be left
  // with nothing to manage it from. Already gone (or never made, for seeded helpers) is fine.
  if (username) {
    await deleteUser(username).catch((error: Error) => {
      if (error.name !== "UserNotFoundException") throw error;
    });
  }
  await db.delete(users).where(eq(users.id, id));
  return c.json({ result: "deleted" });
});
