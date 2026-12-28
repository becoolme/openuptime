CREATE TABLE "probe_status" (
	"region" text NOT NULL,
	"instance" text NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_failure_reason" text,
	"version" text,
	"capabilities" jsonb,
	"info_observed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "probe_status_region_instance_pk" PRIMARY KEY("region","instance")
);
