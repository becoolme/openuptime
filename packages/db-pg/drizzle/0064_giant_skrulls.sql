CREATE TABLE "field_change_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"monitor_id" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"generation" integer NOT NULL,
	"changes" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "change_history_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "field_change_event" ADD CONSTRAINT "field_change_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_change_event" ADD CONSTRAINT "field_change_event_monitor_id_monitor_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_change_event" ADD CONSTRAINT "field_change_event_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "field_change_event_monitor_generation_idx" ON "field_change_event" USING btree ("monitor_id","generation");--> statement-breakpoint
CREATE INDEX "field_change_event_monitor_time_idx" ON "field_change_event" USING btree ("monitor_id","changed_at");--> statement-breakpoint
CREATE INDEX "field_change_event_project_time_idx" ON "field_change_event" USING btree ("organization_id","project_id","changed_at");--> statement-breakpoint
-- A monitor that already has a baseline is being tracked from now on; without this it would report "no baseline" until it next changes.
UPDATE "monitor" SET "change_history_since" = now() WHERE "change_baseline" IS NOT NULL;
