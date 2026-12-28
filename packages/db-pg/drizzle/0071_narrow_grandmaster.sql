ALTER TABLE "check_result" ADD COLUMN "metrics" jsonb;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "metrics" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "metric_states" jsonb;