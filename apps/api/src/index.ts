import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { pool } from "@lemmido/db";
import { startBookingDeadlineJob } from "./expiry-job.ts";
import { adminRoutes } from "./routes/admin.ts";
import { adminTrackingRoutes } from "./routes/admin-tracking.ts";
import { bookingRoutes } from "./routes/bookings.ts";
import { helperRoutes } from "./routes/helper.ts";
import { paymentRoutes } from "./routes/payments.ts";
import { staycationRoutes } from "./routes/staycations.ts";
import { tourPackageRoutes } from "./routes/tour-packages.ts";

const PORT = Number(process.env.API_PORT ?? 8081);
// The web app's address(es), comma-separated. The mobile app doesn't need CORS.
const WEB_ORIGINS = (process.env.WEB_ORIGIN ?? "http://localhost:3000").split(",");

const app = new Hono();

app.use("*", cors({ origin: WEB_ORIGINS }));

app.get("/health", (c) => c.text("ok"));
app.route("/admin", adminRoutes);
app.route("/admin/tracking", adminTrackingRoutes);
app.route("/bookings", bookingRoutes);
app.route("/helper", helperRoutes);
app.route("/payments", paymentRoutes);
app.route("/tour-packages", tourPackageRoutes);
app.route("/staycations", staycationRoutes);

app.onError((error, c) => {
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json({ error: "Something went wrong" }, 500);
});

serve({ fetch: app.fetch, port: PORT }, async (info) => {
  const url = `http://localhost:${info.port}`;
  console.log(`api service on ${url}`);
  console.log(`  CORS allowed for: ${WEB_ORIGINS.join(", ")}`);

  // Requests still start while the database is down; this only says so up front
  try {
    await pool.query("SELECT 1");
    console.log("  database: connected");
  } catch (error) {
    console.error(`  database: NOT reachable (${(error as Error).message}). Is Docker running? Try: docker compose up -d`);
  }

  startBookingDeadlineJob();
});
