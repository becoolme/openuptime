ALTER TABLE "monitor" ADD COLUMN "change_paths" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "change_baseline" jsonb;--> statement-breakpoint
ALTER TABLE "monitor" ADD COLUMN "change_generation" integer DEFAULT 0 NOT NULL;