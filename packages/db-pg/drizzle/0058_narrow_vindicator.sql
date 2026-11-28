ALTER TABLE "project" ADD COLUMN "alerting_custom" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "reminder_interval_min" integer;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "reminder_email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_setting" ADD COLUMN "escalation" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- projects that already have repeats or escalation keep them as their own settings; the rest follow the workspace default (off until set)
UPDATE "project" SET "alerting_custom" = true WHERE "reminder_interval_min" IS NOT NULL OR "reminder_email" OR "escalation" <> '[]'::jsonb;
