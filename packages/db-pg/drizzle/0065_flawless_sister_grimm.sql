CREATE TABLE "server_alert_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"metric" text NOT NULL,
	"mount" text DEFAULT '' NOT NULL,
	"threshold" integer NOT NULL,
	"consecutive_reports" integer DEFAULT 1 NOT NULL,
	"recovery_reports" integer DEFAULT 1 NOT NULL,
	"channel_ids" uuid[] DEFAULT '{}' NOT NULL,
	"above_streak" integer DEFAULT 0 NOT NULL,
	"below_streak" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"active_since" timestamp with time zone,
	"last_report_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "server_metric" ADD COLUMN "report_id" text;--> statement-breakpoint
ALTER TABLE "server_alert_rule" ADD CONSTRAINT "server_alert_rule_server_id_server_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."server"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_alert_rule_target_idx" ON "server_alert_rule" USING btree ("server_id","metric","mount");--> statement-breakpoint
CREATE INDEX "server_alert_rule_server_idx" ON "server_alert_rule" USING btree ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "server_metric_report_idx" ON "server_metric" USING btree ("server_id","report_id") WHERE "server_metric"."report_id" is not null;