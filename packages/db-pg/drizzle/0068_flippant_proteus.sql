CREATE TABLE "monitor_inventory" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"refresh_enabled" boolean DEFAULT false NOT NULL,
	"refresh_interval_sec" integer DEFAULT 3600 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_fetched_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"next_refresh_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "monitor_inventory" ADD CONSTRAINT "monitor_inventory_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_inventory" ADD CONSTRAINT "monitor_inventory_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "monitor_inventory_source_unique" ON "monitor_inventory" USING btree ("organization_id","project_id","source");--> statement-breakpoint
CREATE INDEX "monitor_inventory_refresh_idx" ON "monitor_inventory" USING btree ("next_refresh_at") WHERE "monitor_inventory"."refresh_enabled" = true;