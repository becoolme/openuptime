CREATE TABLE "enrolled_probe" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"region" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_hint" text NOT NULL,
	"capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_claim_at" timestamp with time zone,
	"last_result_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "probe_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"probe_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"monitor_id" uuid,
	"region" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "enrolled_probe" ADD CONSTRAINT "enrolled_probe_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrolled_probe" ADD CONSTRAINT "enrolled_probe_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_job" ADD CONSTRAINT "probe_job_probe_id_enrolled_probe_id_fk" FOREIGN KEY ("probe_id") REFERENCES "public"."enrolled_probe"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_job" ADD CONSTRAINT "probe_job_monitor_id_monitor_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitor"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "probe_job" ADD CONSTRAINT "probe_job_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "enrolled_probe_token_idx" ON "enrolled_probe" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "enrolled_probe_region_active_idx" ON "enrolled_probe" USING btree ("organization_id","project_id","region") WHERE "enrolled_probe"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "enrolled_probe_org_project_idx" ON "enrolled_probe" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "probe_job_claim_idx" ON "probe_job" USING btree ("probe_id","state","lease_until");--> statement-breakpoint
CREATE INDEX "probe_job_expiry_idx" ON "probe_job" USING btree ("expires_at");