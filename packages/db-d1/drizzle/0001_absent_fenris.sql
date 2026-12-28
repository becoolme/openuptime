CREATE TABLE `passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text,
	`public_key` text NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`counter` integer NOT NULL,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`transports` text,
	`created_at` integer,
	`aaguid` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `passkey_userId_idx` ON `passkey` (`user_id`);
--> statement-breakpoint
CREATE INDEX `passkey_credentialID_idx` ON `passkey` (`credential_id`);
--> statement-breakpoint
CREATE TABLE `idempotency_key` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`organization_id` text NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`key` text NOT NULL,
	`request_hash` text NOT NULL,
	`state` text DEFAULT 'in_progress' NOT NULL,
	`response_status` integer,
	`response_body` text,
	`response_content_type` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idempotency_key_unique` ON `idempotency_key` (`scope`,`organization_id`,`method`,`path`,`key`);
--> statement-breakpoint
CREATE INDEX `idempotency_key_created_idx` ON `idempotency_key` (`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_org_id_unique` ON `project` (`organization_id`,`id`);
--> statement-breakpoint
-- D1 keeps foreign keys enabled inside a migration. Preserve dependent rows before rebuilding their parents.
DROP TRIGGER d1_monitor_insert;
--> statement-breakpoint
DROP TRIGGER d1_monitor_update;
--> statement-breakpoint
DROP TRIGGER d1_incident_insert;
--> statement-breakpoint
DROP TRIGGER d1_incident_update;
--> statement-breakpoint
DROP TRIGGER d1_incident_delete;
--> statement-breakpoint
DROP TRIGGER d1_monitor_observation_insert;
--> statement-breakpoint
DROP TRIGGER d1_monitor_observation_update;
--> statement-breakpoint
DROP TRIGGER d1_monitor_observation_delete;
--> statement-breakpoint
DROP TRIGGER d1_outbox_delivery;
--> statement-breakpoint
CREATE TABLE `__save_check_daily_rollup` AS SELECT * FROM `check_daily_rollup`;
--> statement-breakpoint
CREATE TABLE `__save_check_region_rollup` AS SELECT * FROM `check_region_rollup`;
--> statement-breakpoint
CREATE TABLE `__save_check_result` AS SELECT * FROM `check_result`;
--> statement-breakpoint
CREATE TABLE `__save_check_rollup` AS SELECT * FROM `check_rollup`;
--> statement-breakpoint
CREATE TABLE `__save_d1_monitor_revision` AS SELECT * FROM `d1_monitor_revision`;
--> statement-breakpoint
CREATE TABLE `__save_incident_update` AS SELECT * FROM `incident_update`;
--> statement-breakpoint
CREATE TABLE `__save_maintenance_reminder` AS SELECT * FROM `maintenance_reminder`;
--> statement-breakpoint
CREATE TABLE `__save_mcp_alert_outbox` AS SELECT * FROM `mcp_alert_outbox`;
--> statement-breakpoint
CREATE TABLE `__save_mcp_oauth_lease` AS SELECT * FROM `mcp_oauth_lease`;
--> statement-breakpoint
CREATE TABLE `__save_monitor_observation` AS SELECT * FROM `monitor_observation`;
--> statement-breakpoint
CREATE TABLE `__save_server_metric` AS SELECT * FROM `server_metric`;
--> statement-breakpoint
CREATE TABLE `__save_status_page_component` AS SELECT * FROM `status_page_component`;
--> statement-breakpoint
CREATE TABLE `__save_status_subscriber` AS SELECT * FROM `status_subscriber`;
--> statement-breakpoint
CREATE TABLE `__save_monitor` AS SELECT * FROM `monitor`;
--> statement-breakpoint
CREATE TABLE `__save_incident` AS SELECT * FROM `incident`;
--> statement-breakpoint
CREATE TABLE `__new_alert_channel` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`auto_enable` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_alert_channel`("id", "organization_id", "project_id", "type", "name", "config", "enabled", "auto_enable", "created_at") SELECT "id", "organization_id", "project_id", "type", "name", "config", "enabled", "auto_enable", "created_at" FROM `alert_channel`;
--> statement-breakpoint
DROP TABLE `alert_channel`;
--> statement-breakpoint
ALTER TABLE `__new_alert_channel` RENAME TO `alert_channel`;
--> statement-breakpoint
CREATE TABLE `__new_alert_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
	`channel_id` text,
	`channel_name` text NOT NULL,
	`channel_type` text NOT NULL,
	`kind` text NOT NULL,
	`incident_id` text,
	`monitor_name` text,
	`ok` integer NOT NULL,
	`error` text,
	`status` text,
	`status_message` text,
	`claimed_at` integer,
	`email_quota_attempted` integer DEFAULT false NOT NULL,
	`acknowledged_at` integer,
	`attempts` integer DEFAULT 1 NOT NULL,
	`next_attempt_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_alert_delivery`("id", "organization_id", "project_id", "channel_id", "channel_name", "channel_type", "kind", "incident_id", "monitor_name", "ok", "error", "status", "status_message", "claimed_at", "email_quota_attempted", "acknowledged_at", "attempts", "next_attempt_at", "created_at") SELECT "id", "organization_id", "project_id", "channel_id", "channel_name", "channel_type", "kind", "incident_id", "monitor_name", "ok", "error", "status", "status_message", "claimed_at", "email_quota_attempted", "acknowledged_at", "attempts", "next_attempt_at", "created_at" FROM `alert_delivery`;
--> statement-breakpoint
DROP TABLE `alert_delivery`;
--> statement-breakpoint
ALTER TABLE `__new_alert_delivery` RENAME TO `alert_delivery`;
--> statement-breakpoint
CREATE TABLE `__new_incident` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`monitor_id` text,
	`project_id` text NOT NULL,
	`number` integer,
	`title` text NOT NULL,
	`status` text DEFAULT 'investigating' NOT NULL,
	`severity` text DEFAULT 'major' NOT NULL,
	`auto` integer DEFAULT false NOT NULL,
	`assignee_id` text,
	`started_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`acknowledged_at` integer,
	`resolved_at` integer,
	`evaluation_note` text,
	`diagnostics` text,
	`next_reminder_at` integer,
	`reminder_count` integer DEFAULT 0 NOT NULL,
	`escalation_level` integer DEFAULT 0 NOT NULL,
	`next_escalation_at` integer,
	`root_cause` text,
	`postmortem` text,
	`postmortem_published_at` integer,
	`false_alarm_at` integer,
	`false_alarm_reason` text,
	`false_alarm_by_id` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`assignee_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`false_alarm_by_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP TABLE `incident`;
--> statement-breakpoint
ALTER TABLE `__new_incident` RENAME TO `incident`;
--> statement-breakpoint
CREATE TABLE `__new_maintenance_window` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`series_id` text,
	`recurrence` text,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`monitor_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_maintenance_window`("id", "organization_id", "project_id", "name", "series_id", "recurrence", "starts_at", "ends_at", "monitor_ids", "created_at") SELECT "id", "organization_id", "project_id", "name", "series_id", "recurrence", "starts_at", "ends_at", "monitor_ids", "created_at" FROM `maintenance_window`;
--> statement-breakpoint
DROP TABLE `maintenance_window`;
--> statement-breakpoint
ALTER TABLE `__new_maintenance_window` RENAME TO `maintenance_window`;
--> statement-breakpoint
CREATE TABLE `__new_server` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`monitor_id` text,
	`machine_id` text NOT NULL,
	`name` text NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`hostname` text DEFAULT '' NOT NULL,
	`os` text DEFAULT '' NOT NULL,
	`platform` text DEFAULT '' NOT NULL,
	`kernel` text DEFAULT '' NOT NULL,
	`arch` text DEFAULT '' NOT NULL,
	`cpu_model` text DEFAULT '' NOT NULL,
	`cores` integer DEFAULT 0 NOT NULL,
	`mem_total` integer DEFAULT 0 NOT NULL,
	`swap_total` integer DEFAULT 0 NOT NULL,
	`boot_time` integer,
	`agent_version` text DEFAULT '' NOT NULL,
	`interval_sec` integer DEFAULT 60 NOT NULL,
	`last_seen_at` integer,
	`snapshot` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_server`("id", "organization_id", "project_id", "monitor_id", "machine_id", "name", "tags", "hostname", "os", "platform", "kernel", "arch", "cpu_model", "cores", "mem_total", "swap_total", "boot_time", "agent_version", "interval_sec", "last_seen_at", "snapshot", "created_at") SELECT "id", "organization_id", "project_id", "monitor_id", "machine_id", "name", "tags", "hostname", "os", "platform", "kernel", "arch", "cpu_model", "cores", "mem_total", "swap_total", "boot_time", "agent_version", "interval_sec", "last_seen_at", "snapshot", "created_at" FROM `server`;
--> statement-breakpoint
DROP TABLE `server`;
--> statement-breakpoint
ALTER TABLE `__new_server` RENAME TO `server`;
--> statement-breakpoint
CREATE TABLE `__new_server_agent_key` (
	`project_id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`key` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`rotated_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_server_agent_key`("project_id", "organization_id", "key", "created_at", "rotated_at") SELECT "project_id", "organization_id", "key", "created_at", "rotated_at" FROM `server_agent_key`;
--> statement-breakpoint
DROP TABLE `server_agent_key`;
--> statement-breakpoint
ALTER TABLE `__new_server_agent_key` RENAME TO `server_agent_key`;
--> statement-breakpoint
CREATE TABLE `__new_status_page` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`custom_domain` text,
	`theme` text DEFAULT 'light' NOT NULL,
	`show_latency` integer DEFAULT true NOT NULL,
	`external_url` text,
	`hide_branding` integer DEFAULT false NOT NULL,
	`uptime_ok_pct` real DEFAULT 99.9 NOT NULL,
	`uptime_warn_pct` real DEFAULT 98 NOT NULL,
	`mcp_enabled` integer DEFAULT true NOT NULL,
	`maintenance_reminder_hours` integer DEFAULT 24 NOT NULL,
	`custom_css` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_status_page`("id", "organization_id", "project_id", "slug", "title", "custom_domain", "theme", "show_latency", "external_url", "hide_branding", "uptime_ok_pct", "uptime_warn_pct", "mcp_enabled", "maintenance_reminder_hours", "custom_css", "created_at") SELECT "id", "organization_id", "project_id", "slug", "title", "custom_domain", "theme", "show_latency", "external_url", "hide_branding", "uptime_ok_pct", "uptime_warn_pct", "mcp_enabled", "maintenance_reminder_hours", "custom_css", "created_at" FROM `status_page`;
--> statement-breakpoint
DROP TABLE `status_page`;
--> statement-breakpoint
ALTER TABLE `__new_status_page` RENAME TO `status_page`;
--> statement-breakpoint
CREATE TABLE `__server_links` AS SELECT id, monitor_id FROM server WHERE monitor_id IS NOT NULL;
--> statement-breakpoint
DROP TABLE `monitor`;
--> statement-breakpoint
CREATE TABLE `monitor` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`import_source` text,
	`import_source_id` text,
	`name` text NOT NULL,
	`type` text DEFAULT 'http' NOT NULL,
	`target` text NOT NULL,
	`method` text DEFAULT 'GET' NOT NULL,
	`request_body` text,
	`domain_expiry_warn_days` integer DEFAULT 30 NOT NULL,
	`domain_expiry` text,
	`mcp_config` text,
	`mcp_baseline` text,
	`mcp_observation` text,
	`mcp_generation` integer DEFAULT 0 NOT NULL,
	`expected_status` integer DEFAULT 200 NOT NULL,
	`accepted_statuses` text,
	`interval_sec` integer DEFAULT 60 NOT NULL,
	`timeout_ms` integer DEFAULT 10000 NOT NULL,
	`failure_threshold` integer DEFAULT 3 NOT NULL,
	`recovery_threshold` integer DEFAULT 1 NOT NULL,
	`consecutive_successes` integer DEFAULT 0 NOT NULL,
	`regions` text DEFAULT '["auto"]' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`status_changed_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`last_checked_at` integer,
	`next_check_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_run_token` integer,
	`run_generation` integer DEFAULT 0 NOT NULL,
	`coverage_revision` integer DEFAULT 0 NOT NULL,
	`coverage_generation` integer DEFAULT 0 NOT NULL,
	`coverage_heartbeat_version` integer DEFAULT 0 NOT NULL,
	`last_run_generation` integer DEFAULT 0 NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`heartbeat_token` text,
	`keyword` text,
	`keyword_mode` text DEFAULT 'contains' NOT NULL,
	`expected_location` text,
	`change_paths` text DEFAULT '[]' NOT NULL,
	`change_baseline` text,
	`change_generation` integer DEFAULT 0 NOT NULL,
	`json_assertions` text DEFAULT '[]' NOT NULL,
	`api_flow` text,
	`headers` text DEFAULT '{}' NOT NULL,
	`ws_message` text,
	`dns_record_type` text DEFAULT 'A' NOT NULL,
	`dns_expected_value` text,
	`dns_match_mode` text DEFAULT 'exact' NOT NULL,
	`grace_sec` integer DEFAULT 0 NOT NULL,
	`channel_ids` text DEFAULT '[]' NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`slow_threshold_ms` integer DEFAULT 1500 NOT NULL,
	`slow_alert_after` integer DEFAULT 0 NOT NULL,
	`consecutive_slow` integer DEFAULT 0 NOT NULL,
	`depends_on_monitor_id` text,
	`min_regions_failing` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`depends_on_monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `monitor`("id", "organization_id", "project_id", "import_source", "import_source_id", "name", "type", "target", "method", "request_body", "domain_expiry_warn_days", "domain_expiry", "mcp_config", "mcp_baseline", "mcp_observation", "mcp_generation", "expected_status", "accepted_statuses", "interval_sec", "timeout_ms", "failure_threshold", "recovery_threshold", "consecutive_successes", "regions", "status", "status_changed_at", "consecutive_failures", "last_checked_at", "next_check_at", "last_run_token", "run_generation", "coverage_revision", "coverage_generation", "coverage_heartbeat_version", "last_run_generation", "paused", "heartbeat_token", "keyword", "keyword_mode", "expected_location", "json_assertions", "api_flow", "headers", "ws_message", "dns_record_type", "dns_expected_value", "dns_match_mode", "grace_sec", "channel_ids", "tags", "slow_threshold_ms", "slow_alert_after", "consecutive_slow", "depends_on_monitor_id", "min_regions_failing", "created_at") SELECT "id", "organization_id", "project_id", "import_source", "import_source_id", "name", "type", "target", "method", "request_body", "domain_expiry_warn_days", "domain_expiry", "mcp_config", "mcp_baseline", "mcp_observation", "mcp_generation", "expected_status", "accepted_statuses", "interval_sec", "timeout_ms", "failure_threshold", "recovery_threshold", "consecutive_successes", "regions", "status", "status_changed_at", "consecutive_failures", "last_checked_at", "next_check_at", "last_run_token", "run_generation", "coverage_revision", "coverage_generation", "coverage_heartbeat_version", "last_run_generation", "paused", "heartbeat_token", "keyword", "keyword_mode", "expected_location", "json_assertions", "api_flow", "headers", "ws_message", "dns_record_type", "dns_expected_value", "dns_match_mode", "grace_sec", "channel_ids", "tags", "slow_threshold_ms", "slow_alert_after", "consecutive_slow", "depends_on_monitor_id", "min_regions_failing", "created_at" FROM `__save_monitor`;
--> statement-breakpoint
DROP TABLE `__save_monitor`;
--> statement-breakpoint
INSERT INTO `incident`("id", "organization_id", "monitor_id", "project_id", "number", "title", "status", "severity", "auto", "assignee_id", "started_at", "acknowledged_at", "resolved_at", "evaluation_note", "diagnostics", "next_reminder_at", "reminder_count", "escalation_level", "next_escalation_at", "root_cause", "postmortem", "postmortem_published_at", "false_alarm_at", "false_alarm_reason", "false_alarm_by_id") SELECT "id", "organization_id", "monitor_id", "project_id", "number", "title", "status", "severity", "auto", "assignee_id", "started_at", "acknowledged_at", "resolved_at", "evaluation_note", "diagnostics", "next_reminder_at", "reminder_count", "escalation_level", "next_escalation_at", "root_cause", "postmortem", "postmortem_published_at", "false_alarm_at", "false_alarm_reason", "false_alarm_by_id" FROM `__save_incident`;
--> statement-breakpoint
DROP TABLE `__save_incident`;
--> statement-breakpoint
UPDATE server SET monitor_id = l.monitor_id FROM __server_links l WHERE server.id = l.id;
--> statement-breakpoint
DROP TABLE __server_links;
--> statement-breakpoint
CREATE INDEX `channel_org_project_idx` ON `alert_channel` (`organization_id`,`project_id`);
--> statement-breakpoint
CREATE INDEX `alert_delivery_org_time_idx` ON `alert_delivery` (`organization_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `alert_delivery_retry_idx` ON `alert_delivery` (`next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `alert_delivery_status_idx` ON `alert_delivery` (`status`,`claimed_at`);
--> statement-breakpoint
CREATE INDEX `alert_delivery_incident_idx` ON `alert_delivery` (`incident_id`);
--> statement-breakpoint
CREATE INDEX `incident_org_idx` ON `incident` (`organization_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `incident_project_idx` ON `incident` (`project_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `incident_reminder_idx` ON `incident` (`next_reminder_at`) WHERE "incident"."resolved_at" is null and "incident"."acknowledged_at" is null;
--> statement-breakpoint
CREATE INDEX `incident_escalation_idx` ON `incident` (`next_escalation_at`) WHERE "incident"."resolved_at" is null and "incident"."acknowledged_at" is null;
--> statement-breakpoint
CREATE INDEX `incident_monitor_idx` ON `incident` (`monitor_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `incident_open_monitor_idx` ON `incident` (`monitor_id`) WHERE "incident"."resolved_at" is null;
--> statement-breakpoint
CREATE INDEX `incident_resolved_monitor_idx` ON `incident` (`monitor_id`,`resolved_at`) WHERE "incident"."resolved_at" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX `incident_project_number_idx` ON `incident` (`project_id`,`number`);
--> statement-breakpoint
CREATE UNIQUE INDEX `incident_open_auto_idx` ON `incident` (`monitor_id`,("severity" = 'minor')) WHERE "incident"."auto" and "incident"."resolved_at" is null and "incident"."monitor_id" is not null;
--> statement-breakpoint
CREATE INDEX `maintenance_org_idx` ON `maintenance_window` (`organization_id`,`starts_at`);
--> statement-breakpoint
CREATE INDEX `maintenance_series_idx` ON `maintenance_window` (`organization_id`,`series_id`);
--> statement-breakpoint
CREATE INDEX `monitor_org_idx` ON `monitor` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `monitor_due_idx` ON `monitor` (`next_check_at`) WHERE not "monitor"."paused";
--> statement-breakpoint
CREATE INDEX `monitor_project_idx` ON `monitor` (`organization_id`,`project_id`,`name`);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_heartbeat_token_idx` ON `monitor` (`heartbeat_token`);
--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_import_source_unique` ON `monitor` (`organization_id`,`project_id`,`import_source`,`import_source_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_machine_unique` ON `server` (`project_id`,`machine_id`);
--> statement-breakpoint
CREATE INDEX `server_org_idx` ON `server` (`organization_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_agent_key_key_unique` ON `server_agent_key` (`key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `status_page_slug_idx` ON `status_page` (`slug`);
--> statement-breakpoint
INSERT INTO `check_daily_rollup` SELECT * FROM `__save_check_daily_rollup`;
--> statement-breakpoint
DROP TABLE `__save_check_daily_rollup`;
--> statement-breakpoint
INSERT INTO `check_region_rollup` SELECT * FROM `__save_check_region_rollup`;
--> statement-breakpoint
DROP TABLE `__save_check_region_rollup`;
--> statement-breakpoint
INSERT INTO `check_result` SELECT * FROM `__save_check_result`;
--> statement-breakpoint
DROP TABLE `__save_check_result`;
--> statement-breakpoint
INSERT INTO `check_rollup` SELECT * FROM `__save_check_rollup`;
--> statement-breakpoint
DROP TABLE `__save_check_rollup`;
--> statement-breakpoint
INSERT INTO `d1_monitor_revision` SELECT * FROM `__save_d1_monitor_revision`;
--> statement-breakpoint
DROP TABLE `__save_d1_monitor_revision`;
--> statement-breakpoint
INSERT INTO `incident_update` SELECT * FROM `__save_incident_update`;
--> statement-breakpoint
DROP TABLE `__save_incident_update`;
--> statement-breakpoint
INSERT INTO `maintenance_reminder` SELECT * FROM `__save_maintenance_reminder`;
--> statement-breakpoint
DROP TABLE `__save_maintenance_reminder`;
--> statement-breakpoint
INSERT INTO `mcp_alert_outbox` SELECT * FROM `__save_mcp_alert_outbox`;
--> statement-breakpoint
DROP TABLE `__save_mcp_alert_outbox`;
--> statement-breakpoint
INSERT INTO `mcp_oauth_lease` SELECT * FROM `__save_mcp_oauth_lease`;
--> statement-breakpoint
DROP TABLE `__save_mcp_oauth_lease`;
--> statement-breakpoint
INSERT INTO `monitor_observation` SELECT * FROM `__save_monitor_observation`;
--> statement-breakpoint
DROP TABLE `__save_monitor_observation`;
--> statement-breakpoint
INSERT INTO `server_metric` SELECT * FROM `__save_server_metric`;
--> statement-breakpoint
DROP TABLE `__save_server_metric`;
--> statement-breakpoint
INSERT INTO `status_page_component` SELECT * FROM `__save_status_page_component`;
--> statement-breakpoint
DROP TABLE `__save_status_page_component`;
--> statement-breakpoint
INSERT INTO `status_subscriber` SELECT * FROM `__save_status_subscriber`;
--> statement-breakpoint
DROP TABLE `__save_status_subscriber`;
--> statement-breakpoint
CREATE TRIGGER d1_monitor_insert AFTER INSERT ON monitor BEGIN
  INSERT INTO d1_monitor_revision (monitor_id, revision) VALUES (NEW.id, 0);
END;
--> statement-breakpoint
CREATE TRIGGER d1_monitor_update AFTER UPDATE ON monitor BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER d1_incident_insert AFTER INSERT ON incident BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (NEW.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_incident_update AFTER UPDATE ON incident BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (OLD.monitor_id, NEW.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_incident_delete AFTER DELETE ON incident BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (OLD.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_monitor_observation_insert AFTER INSERT ON monitor_observation BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (NEW.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_monitor_observation_update AFTER UPDATE ON monitor_observation BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (OLD.monitor_id, NEW.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_monitor_observation_delete AFTER DELETE ON monitor_observation BEGIN
  UPDATE d1_monitor_revision SET revision = revision + 1 WHERE monitor_id IN (OLD.monitor_id);
END;
--> statement-breakpoint
CREATE TRIGGER d1_outbox_delivery AFTER UPDATE OF status, attempts, error ON mcp_alert_outbox
WHEN NEW.status <> 'leased'
BEGIN
  UPDATE alert_delivery SET status = NEW.status, ok = (NEW.status = 'sent'), attempts = NEW.attempts, error = NEW.error,
    status_message = CASE
      WHEN NEW.status = 'pending' AND NEW.attempts > 0 THEN 'failed: queued for retry'
      WHEN NEW.status = 'failed' THEN 'failed: gave up after ' || NEW.attempts || ' attempts'
      ELSE NEW.error END
  WHERE id = NEW.delivery_id;
END;
