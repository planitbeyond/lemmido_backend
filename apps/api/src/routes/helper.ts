import { Hono, type Context } from "hono";
import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import { bookings, bookingsAreOpen, db, helperProfiles, jobEvents, services, users } from "@lemmido/db";
import { signedInUserId, userIsHelper } from "../auth.ts";
import { ageFrom } from "./admin-helpers.ts";
import { stageLabel, stagesFor, type Stage } from "../job-stages.ts";
import { resolveMissedJobAlert } from "../missed-job-alerts.ts";
import { baseLocationOrNull } from "../google-routes.ts";
import { sendOverrunEmail } from "../email.ts";

type Variables = { helperId: string };

// Extra time is billed in half hours, rounded up (datamodel.md, "Extra bill for overruns")
const HALF_HOUR_MS = 30 * 60 * 1000;

export const helperRoutes = new Hono<{ Variables: Variables }>();

// The same error shape as the admin routes
function helperError(code: string, message: string) {
  return { error: { code, message } };
}

// Every helper route requires a signed-in, active helper (role employee). Helpers
// only ever see and change the bookings assigned to them.
helperRoutes.use(async (c, next) => {
  const userId = await signedInUserId(c);
  if (!userId) return c.json(helperError("UNAUTHENTICATED", "Please sign in"), 401);
  if (!(await userIsHelper(userId))) return c.json(helperError("FORBIDDEN", "Only a helper can do that"), 403);
  c.set("helperId", userId);
  await next();
});

helperRoutes.onError((error, c) => {
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json(helperError("INTERNAL", "Something went wrong"), 500);
});

// What a helper needs to do the job, including how to reach the customer
const jobColumns = {
  bookingId: bookings.bookingId,
  serviceType: services.serviceType,
  companionPurpose: bookings.companionPurpose,
  vehicleSource: bookings.vehicleSource,
  roundTrip: bookings.roundTrip,
  airport: bookings.airport,
  airportDirection: bookings.airportDirection,
  description: bookings.description,
  pickup: bookings.pickup,
  destination: bookings.destination,
  dateTime: bookings.dateTime,
  jobStartsAt: bookings.jobStartsAt,
  endsAt: bookings.endsAt,
  plannedEndsAt: bookings.plannedEndsAt,
  expectedEndAt: bookings.expectedEndAt,
  completedAt: bookings.completedAt,
  serviceHrs: bookings.serviceHrs,
  approvalStatus: bookings.approvalStatus,
  approvalMode: bookings.approvalMode,
  createdAt: bookings.createdAt,
  jobStatus: bookings.jobStatus,
  jobStage: bookings.jobStage,
  customerName: users.name,
  customerPhone: users.phoneNumber,
  customerEmail: users.email,
  // ISO country code (e.g. "IN"), for the customer card
  customerCountry: users.country,
  customerImage: users.image,
};

// My open bookings, optionally narrowed by `extra`
function jobsQuery(helperId: string, extra?: SQL) {
  return db
    .select(jobColumns)
    .from(bookings)
    .innerJoin(services, eq(services.serviceId, bookings.serviceId))
    .leftJoin(users, eq(users.id, bookings.userId))
    .where(and(eq(bookings.helperId, helperId), inArray(bookings.approvalStatus, [...bookingsAreOpen]), extra));
}

// GET /helper/profile → my profile, as the admin entered it (empty fields when
// they haven't yet)
helperRoutes.get("/profile", async (c) => {
  const [row] = await db
    .select({
      name: users.name,
      email: users.email,
      phoneNumber: users.phoneNumber,
      image: users.image,
      title: helperProfiles.title,
      dateOfBirth: helperProfiles.dateOfBirth,
      experienceYears: helperProfiles.experienceYears,
      location: helperProfiles.location,
      about: helperProfiles.about,
      skills: helperProfiles.skills,
      languages: helperProfiles.languages,
      idVerified: helperProfiles.idVerified,
      policeVerified: helperProfiles.policeVerified,
    })
    .from(users)
    .leftJoin(helperProfiles, eq(helperProfiles.userId, users.id))
    .where(eq(users.id, c.get("helperId")))
    .limit(1);
  if (!row) return c.json(helperError("NOT_FOUND", "Profile not found"), 404);
  const { dateOfBirth, ...profile } = row;
  return c.json({
    profile: {
      ...profile,
      title: profile.title ?? "Professional Helper",
      skills: profile.skills ?? [],
      languages: profile.languages ?? [],
      idVerified: profile.idVerified ?? false,
      policeVerified: profile.policeVerified ?? false,
      age: ageFrom(dateOfBirth),
    },
  });
});

// GET /helper/jobs → the open bookings assigned to me, soonest first. Completed
// jobs are included so the app can show today's finished ones.
helperRoutes.get("/jobs", async (c) => {
  const jobs = await jobsQuery(c.get("helperId")).orderBy(asc(bookings.jobStartsAt));
  return c.json({ jobs: jobs.map(withStages) });
});

// GET /helper/jobs/:id → one of my jobs, with its steps, when each was marked, and
// the base's { lat, lng } (null if BASE_LAT / BASE_LNG aren't set)
helperRoutes.get("/jobs/:id", async (c) => {
  const job = await findJob(c.get("helperId"), c.req.param("id"));
  if (!job) return c.json(helperError("JOB_NOT_FOUND", "Job not found"), 404);
  return c.json({ job });
});

type JobRow = Awaited<ReturnType<typeof jobsQuery>>[number];

// A job with its service's steps (key, label, button text) and the current step's label
function withStages(job: JobRow) {
  return { ...job, stages: stagesFor(job), stageLabel: stageLabel(job, job.jobStage) };
}

async function findJob(helperId: string, bookingId: string) {
  const [job] = await jobsQuery(helperId, eq(bookings.bookingId, bookingId)).limit(1);
  if (!job) return null;
  const events = await db
    .select({ stage: jobEvents.stage, at: jobEvents.at })
    .from(jobEvents)
    .where(eq(jobEvents.bookingId, bookingId))
    .orderBy(asc(jobEvents.at));
  // Where the job ends, for the helper's last "Start navigation" (null if not set)
  return { ...withStages(job), events, base: baseLocationOrNull() };
}

// ---- Marking steps

type StepResult = { ok: true } | { ok: false; code: string; message: string };

// Moves one of my jobs on to `target` (a later step of its service, or "first" for
// the first one). Steps only go forward; skipping ahead is allowed, so a helper can
// finish a job whose later steps didn't happen. The first step starts the job, and
// "completed" finishes it (see finishJob). Each step is recorded in job_events.
async function markStep(helperId: string, bookingId: string, target: Stage | "first"): Promise<StepResult> {
  let billed = false;
  const result = await db.transaction(async (tx): Promise<StepResult> => {
    const [booking] = await tx
      .select({
        approvalStatus: bookings.approvalStatus,
        jobStatus: bookings.jobStatus,
        jobStage: bookings.jobStage,
        plannedEndsAt: bookings.plannedEndsAt,
        overrunRate: bookings.overrunRate,
        serviceType: services.serviceType,
        companionPurpose: bookings.companionPurpose,
        airportDirection: bookings.airportDirection,
      })
      .from(bookings)
      .innerJoin(services, eq(services.serviceId, bookings.serviceId))
      .where(and(eq(bookings.bookingId, bookingId), eq(bookings.helperId, helperId)))
      .for("update", { of: bookings })
      .limit(1);
    if (!booking) return { ok: false, code: "JOB_NOT_FOUND", message: "Job not found" };
    if (booking.approvalStatus !== "confirmed") {
      return { ok: false, code: "NOT_CONFIRMED", message: "This booking isn't confirmed yet, so the job can't be started." };
    }
    if (booking.jobStatus === "completed") return { ok: false, code: "ALREADY_COMPLETED", message: "This job is already completed." };

    const stages = stagesFor(booking);
    const current = booking.jobStage ? stages.findIndex((s) => s.key === booking.jobStage) : -1;
    const next = target === "first" ? 0 : stages.findIndex((s) => s.key === target);
    if (next < 0) return { ok: false, code: "UNKNOWN_STAGE", message: "That step isn't part of this job." };
    if (next <= current) return { ok: false, code: "STAGE_PASSED", message: "This job is already past that step." };
    if (stages[next]!.key === "completed" && booking.jobStatus === "scheduled") {
      return { ok: false, code: "NOT_STARTED", message: "Start the job before finishing it." };
    }

    const at = new Date();
    const stage = stages[next]!.key;
    await tx.insert(jobEvents).values({ bookingId, stage, at, helperId });
    if (stage === "completed") {
      billed = await finishJob(tx, bookingId, booking, at);
    } else {
      await tx
        .update(bookings)
        .set({
          jobStage: stage,
          // The first step starts the job; a job running over stays running over
          ...(booking.jobStatus === "scheduled" ? { jobStatus: "in_progress" as const } : {}),
          updatedAt: at,
        })
        .where(eq(bookings.bookingId, bookingId));
      if (booking.jobStatus === "scheduled") await resolveMissedJobAlert(tx, bookingId, "job_started", at, helperId);
    }
    return { ok: true };
  });
  // Once the extra bill is saved, and without making the helper wait: the customer
  // gets it with a link to pay (datamodel.md, "Extra bill for overruns")
  if (billed) void sendOverrunEmail(bookingId, "due");
  return result;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// in_progress | running_over ──finish──▶ completed. Sets completed_at and works out
// the extra bill: completed_at − planned_ends_at, rounded up to the next half hour,
// × overrun_rate. Returns whether there's an extra bill to pay.
async function finishJob(tx: Tx, bookingId: string, booking: { plannedEndsAt: Date; overrunRate: number }, completedAt: Date) {
  const overMs = completedAt.getTime() - booking.plannedEndsAt.getTime();
  const overrunHrs = overMs > 0 ? Math.ceil(overMs / HALF_HOUR_MS) / 2 : 0;
  const billed = overrunHrs > 0 && booking.overrunRate > 0;
  await tx
    .update(bookings)
    .set({
      jobStatus: "completed",
      jobStage: "completed",
      completedAt,
      updatedAt: completedAt,
      ...(billed
        ? { overrunHrs: overrunHrs.toFixed(1), overrunAmount: Math.round(overrunHrs * booking.overrunRate), overrunStatus: "due" as const }
        : {}),
    })
    .where(eq(bookings.bookingId, bookingId));
  return billed;
}

async function stepResponse(c: Context<{ Variables: Variables }>, result: StepResult) {
  if (!result.ok) return c.json(helperError(result.code, result.message), result.code === "JOB_NOT_FOUND" ? 404 : 409);
  return c.json({ job: await findJob(c.get("helperId"), c.req.param("id")!) });
}

// POST /helper/jobs/:id/stage { stage } → { job }. Marks the next step (or a later
// one) of the job; see markStep. The steps are in the job's `stages`.
helperRoutes.post("/jobs/:id/stage", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { stage?: unknown } | null;
  if (typeof body?.stage !== "string") return c.json(helperError("VALIDATION", "stage is required"), 400);
  return stepResponse(c, await markStep(c.get("helperId"), c.req.param("id"), body.stage as Stage));
});

// POST /helper/jobs/:id/start → { job }. Marks the first step: scheduled ──▶ in_progress.
helperRoutes.post("/jobs/:id/start", async (c) => {
  return stepResponse(c, await markStep(c.get("helperId"), c.req.param("id"), "first"));
});

// POST /helper/jobs/:id/complete → { job }. Marks "completed" from any step:
// in_progress | running_over ──finish──▶ completed.
helperRoutes.post("/jobs/:id/complete", async (c) => {
  return stepResponse(c, await markStep(c.get("helperId"), c.req.param("id"), "completed"));
});
