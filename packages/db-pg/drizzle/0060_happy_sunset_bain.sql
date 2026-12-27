INSERT INTO "project" ("organization_id", "name")
SELECT o."id", 'Production' FROM "organization" o
WHERE NOT EXISTS (SELECT 1 FROM "project" p WHERE p."organization_id" = o."id");
--> statement-breakpoint
-- Null project ids used to make import identities distinct in the unique index. Keep the identity on the row already in
-- its destination project (or the oldest such row), and detach later duplicates before they are moved there.
WITH effective AS (
  SELECT m."id", m."organization_id", m."created_at", m."import_source", m."import_source_id",
         COALESCE(valid."id", fallback."id") AS "effective_project_id",
         (valid."id" IS NULL) AS "moved"
  FROM "monitor" m
  LEFT JOIN "project" valid ON valid."id" = m."project_id" AND valid."organization_id" = m."organization_id"
  LEFT JOIN LATERAL (
    SELECT p."id" FROM "project" p WHERE p."organization_id" = m."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
  ) fallback ON true
  WHERE m."import_source" IS NOT NULL AND m."import_source_id" IS NOT NULL
), ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "organization_id", "effective_project_id", "import_source", "import_source_id"
    ORDER BY "moved", "created_at", "id"
  ) AS "rn"
  FROM effective
)
UPDATE "monitor" m SET "import_source" = NULL, "import_source_id" = NULL
FROM ranked r WHERE m."id" = r."id" AND r."rn" > 1;
--> statement-breakpoint
UPDATE "monitor" AS x SET "project_id" = (
  SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
)
WHERE x."project_id" IS NULL OR NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
);
--> statement-breakpoint
UPDATE "incident" AS x SET "project_id" = COALESCE(
  (SELECT m."project_id" FROM "monitor" m WHERE m."id" = x."monitor_id" AND m."organization_id" = x."organization_id"),
  (SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1)
), "number" = NULL
WHERE x."project_id" IS NULL OR NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
) OR EXISTS (
  -- a monitor incident belongs to its monitor's project even when an old null-project monitor let it be numbered elsewhere
  SELECT 1 FROM "monitor" m WHERE m."id" = x."monitor_id" AND m."organization_id" = x."organization_id" AND m."project_id" <> x."project_id"
);
--> statement-breakpoint
-- Incidents that had no valid project, or moved projects with their monitor, receive numbers after their project's existing ones.
WITH ranked AS (
  SELECT i."id", i."project_id", row_number() OVER (PARTITION BY i."project_id" ORDER BY i."started_at", i."id") AS "rn"
  FROM "incident" i
  WHERE i."number" IS NULL
), assigned AS (
  SELECT r."id", greatest(p."incident_seq", COALESCE((SELECT max(x."number") FROM "incident" x WHERE x."project_id" = r."project_id"), 0)) + r."rn" AS "number"
  FROM ranked r JOIN "project" p ON p."id" = r."project_id"
)
UPDATE "incident" i SET "number" = a."number" FROM assigned a WHERE i."id" = a."id";
--> statement-breakpoint
UPDATE "project" p SET "incident_seq" = GREATEST(p."incident_seq", COALESCE((SELECT max(i."number") FROM "incident" i WHERE i."project_id" = p."id"), 0));
--> statement-breakpoint
UPDATE "maintenance_window" AS x SET "project_id" = (
  SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
)
WHERE x."project_id" IS NULL OR NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
);
--> statement-breakpoint
UPDATE "status_page" AS x SET "project_id" = (
  SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
)
WHERE x."project_id" IS NULL OR NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
);
--> statement-breakpoint
UPDATE "alert_channel" AS x SET "project_id" = (
  SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
)
WHERE x."project_id" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
);
--> statement-breakpoint
UPDATE "alert_delivery" AS x SET "project_id" = (
  SELECT p."id" FROM "project" p WHERE p."organization_id" = x."organization_id" ORDER BY p."created_at", p."id" LIMIT 1
)
WHERE x."project_id" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "project" p WHERE p."id" = x."project_id" AND p."organization_id" = x."organization_id"
);
--> statement-breakpoint
-- Servers and their agent keys are project-keyed (one key per project, machines unique inside it). Keep that project and
-- repair the workspace instead: moving several recovered rows into the same fallback project could collide on those keys.
UPDATE "server" AS x SET "organization_id" = p."organization_id"
FROM "project" p
WHERE p."id" = x."project_id" AND p."organization_id" <> x."organization_id";
--> statement-breakpoint
UPDATE "server_agent_key" AS x SET "organization_id" = p."organization_id"
FROM "project" p
WHERE p."id" = x."project_id" AND p."organization_id" <> x."organization_id";
--> statement-breakpoint
ALTER TABLE "alert_channel" DROP CONSTRAINT "alert_channel_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "alert_delivery" DROP CONSTRAINT "alert_delivery_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "incident" DROP CONSTRAINT "incident_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "maintenance_window" DROP CONSTRAINT "maintenance_window_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "monitor" DROP CONSTRAINT "monitor_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "server" DROP CONSTRAINT "server_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "server_agent_key" DROP CONSTRAINT "server_agent_key_project_id_project_id_fk";
--> statement-breakpoint
ALTER TABLE "status_page" DROP CONSTRAINT "status_page_project_id_project_id_fk";
--> statement-breakpoint
DROP INDEX "monitor_due_idx";--> statement-breakpoint
ALTER TABLE "incident" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance_window" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "status_page" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_org_id_unique" ON "project" USING btree ("organization_id","id");--> statement-breakpoint
ALTER TABLE "alert_channel" ADD CONSTRAINT "alert_channel_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD CONSTRAINT "alert_delivery_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_window" ADD CONSTRAINT "maintenance_window_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor" ADD CONSTRAINT "monitor_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server" ADD CONSTRAINT "server_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_agent_key" ADD CONSTRAINT "server_agent_key_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_channel_org_project_idx" ON "alert_channel" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "monitor_due_idx" ON "monitor" USING btree ("next_check_at") WHERE "monitor"."paused" = false;