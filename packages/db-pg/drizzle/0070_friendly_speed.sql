CREATE TABLE "inbound_alert" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"source" text NOT NULL,
	"identity" text NOT NULL,
	"state" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"summary" text DEFAULT '' NOT NULL,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_event_at" timestamp with time zone NOT NULL,
	"incident_id" uuid,
	"opening_suppressed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbound_integration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"channel_ids" uuid[] DEFAULT '{}' NOT NULL,
	"token_hash" text NOT NULL,
	"token_hint" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inbound_alert" ADD CONSTRAINT "inbound_alert_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_alert" ADD CONSTRAINT "inbound_alert_integration_id_inbound_integration_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."inbound_integration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_alert" ADD CONSTRAINT "inbound_alert_incident_id_incident_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incident"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_alert" ADD CONSTRAINT "inbound_alert_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_integration" ADD CONSTRAINT "inbound_integration_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_integration" ADD CONSTRAINT "inbound_integration_org_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."project"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_alert_identity_idx" ON "inbound_alert" USING btree ("integration_id","identity");--> statement-breakpoint
CREATE INDEX "inbound_alert_org_project_idx" ON "inbound_alert" USING btree ("organization_id","project_id");--> statement-breakpoint
CREATE INDEX "inbound_alert_incident_idx" ON "inbound_alert" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_integration_token_hash_idx" ON "inbound_integration" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "inbound_integration_org_project_idx" ON "inbound_integration" USING btree ("organization_id","project_id");