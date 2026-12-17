ALTER TABLE "bookings" ADD COLUMN "round_trip" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing driver bookings: the customer's vehicle always comes back, and only a round
-- trip has waiting time. A round trip in our vehicle with no waiting stays one-way.
UPDATE "bookings" SET "round_trip" = true
WHERE "service_id" IN (SELECT "service_id" FROM "services" WHERE "service_type" = 'driver')
  AND ("vehicle_source" = 'customer' OR COALESCE("service_hrs", 0) > 0);
