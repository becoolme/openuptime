CREATE TABLE `enrolled_probe` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`region` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_hint` text NOT NULL,
	`capabilities` text DEFAULT '[]' NOT NULL,
	`version` text DEFAULT '' NOT NULL,
	`last_seen_at` integer,
	`last_claim_at` integer,
	`last_result_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`rotated_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `enrolled_probe_token_idx` ON `enrolled_probe` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `enrolled_probe_region_active_idx` ON `enrolled_probe` (`organization_id`,`project_id`,`region`) WHERE "enrolled_probe"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX `enrolled_probe_org_project_idx` ON `enrolled_probe` (`organization_id`,`project_id`);--> statement-breakpoint
CREATE TABLE `field_change_event` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`changed_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`generation` integer NOT NULL,
	`changes` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `field_change_event_monitor_generation_idx` ON `field_change_event` (`monitor_id`,`generation`);--> statement-breakpoint
CREATE INDEX `field_change_event_monitor_time_idx` ON `field_change_event` (`monitor_id`,`changed_at`);--> statement-breakpoint
CREATE INDEX `field_change_event_project_time_idx` ON `field_change_event` (`organization_id`,`project_id`,`changed_at`);--> statement-breakpoint
CREATE TABLE `monitor_inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`source` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`headers` text DEFAULT '{}' NOT NULL,
	`refresh_enabled` integer DEFAULT false NOT NULL,
	`refresh_interval_sec` integer DEFAULT 3600 NOT NULL,
	`last_attempt_at` integer,
	`last_fetched_at` integer,
	`last_synced_at` integer,
	`last_error` text,
	`last_error_at` integer,
	`next_refresh_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_inventory_source_unique` ON `monitor_inventory` (`organization_id`,`project_id`,`source`);--> statement-breakpoint
CREATE INDEX `monitor_inventory_refresh_idx` ON `monitor_inventory` (`next_refresh_at`) WHERE "monitor_inventory"."refresh_enabled" = 1;--> statement-breakpoint
CREATE TABLE `probe_job` (
	`id` text PRIMARY KEY NOT NULL,
	`probe_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`monitor_id` text,
	`region` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`lease_token` text,
	`lease_until` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`result` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`probe_id`) REFERENCES `enrolled_probe`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `probe_job_claim_idx` ON `probe_job` (`probe_id`,`state`,`lease_until`);--> statement-breakpoint
CREATE INDEX `probe_job_expiry_idx` ON `probe_job` (`expires_at`);--> statement-breakpoint
CREATE TABLE `probe_status` (
	`region` text NOT NULL,
	`instance` text NOT NULL,
	`last_attempt_at` integer,
	`last_success_at` integer,
	`last_failure_at` integer,
	`last_failure_reason` text,
	`version` text,
	`capabilities` text,
	`info_observed_at` integer,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`region`, `instance`)
);
--> statement-breakpoint
CREATE TABLE `server_alert_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`metric` text NOT NULL,
	`mount` text DEFAULT '' NOT NULL,
	`threshold` integer NOT NULL,
	`consecutive_reports` integer DEFAULT 1 NOT NULL,
	`recovery_reports` integer DEFAULT 1 NOT NULL,
	`channel_ids` text DEFAULT '[]' NOT NULL,
	`above_streak` integer DEFAULT 0 NOT NULL,
	`below_streak` integer DEFAULT 0 NOT NULL,
	`active` integer DEFAULT false NOT NULL,
	`active_since` integer,
	`last_report_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `server`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_alert_rule_target_idx` ON `server_alert_rule` (`server_id`,`metric`,`mount`);--> statement-breakpoint
CREATE INDEX `server_alert_rule_server_idx` ON `server_alert_rule` (`server_id`);--> statement-breakpoint
ALTER TABLE `monitor` ADD `change_history_since` integer;--> statement-breakpoint
ALTER TABLE `server_metric` ADD `report_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `server_metric_report_idx` ON `server_metric` (`server_id`,`report_id`) WHERE "server_metric"."report_id" is not null;
--> statement-breakpoint
UPDATE monitor SET change_history_since = cast(unixepoch('subsec') * 1000 as integer) WHERE change_baseline IS NOT NULL;
