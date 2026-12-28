CREATE TABLE "alert_group" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"group_key" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"update_interval_min" integer DEFAULT 5 NOT NULL,
	"repeat_interval_min" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sent_at" timestamp with time zone,
	"next_update_at" timestamp with time zone,
	"next_repeat_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alert_group_member" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"monitor_id" uuid,
	"monitor_name" text NOT NULL,
	"incident_title" text NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"notified_active" boolean DEFAULT false NOT NULL,
	"first_delivery_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD COLUMN "group_message" text;--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD COLUMN "grouped_incidents" jsonb;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "grouping_mode" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "grouping_tag" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "grouping_update_min" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "grouping_repeat_min" integer;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "grouping_mode" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "grouping_tag" text;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "grouping_update_min" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "grouping_repeat_min" integer;--> statement-breakpoint
ALTER TABLE "alert_group" ADD CONSTRAINT "alert_group_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_group" ADD CONSTRAINT "alert_group_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_group_member" ADD CONSTRAINT "alert_group_member_group_id_alert_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."alert_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_group_destination_idx" ON "alert_group" USING btree ("organization_id","project_id","channel_id","group_key");--> statement-breakpoint
CREATE INDEX "alert_group_due_idx" ON "alert_group" USING btree ("status","next_update_at","next_repeat_at");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_group_member_incident_idx" ON "alert_group_member" USING btree ("group_id","incident_id");--> statement-breakpoint
CREATE INDEX "alert_group_member_cycle_idx" ON "alert_group_member" USING btree ("group_id","cycle");