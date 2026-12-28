CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE TABLE `apikey` (
	`id` text PRIMARY KEY NOT NULL,
	`config_id` text DEFAULT 'default' NOT NULL,
	`name` text,
	`start` text,
	`reference_id` text NOT NULL,
	`prefix` text,
	`key` text NOT NULL,
	`refill_interval` integer,
	`refill_amount` integer,
	`last_refill_at` integer,
	`enabled` integer DEFAULT true,
	`rate_limit_enabled` integer DEFAULT true,
	`rate_limit_time_window` integer DEFAULT 86400000,
	`rate_limit_max` integer DEFAULT 10,
	`request_count` integer DEFAULT 0,
	`remaining` integer,
	`last_request` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`permissions` text,
	`metadata` text
);
--> statement-breakpoint
CREATE INDEX `apikey_configId_idx` ON `apikey` (`config_id`);--> statement-breakpoint
CREATE INDEX `apikey_referenceId_idx` ON `apikey` (`reference_id`);--> statement-breakpoint
CREATE INDEX `apikey_key_idx` ON `apikey` (`key`);--> statement-breakpoint
CREATE TABLE `invitation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`inviter_id` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `invitation_organizationId_idx` ON `invitation` (`organization_id`);--> statement-breakpoint
CREATE INDEX `invitation_email_idx` ON `invitation` (`email`);--> statement-breakpoint
CREATE TABLE `jwks` (
	`id` text PRIMARY KEY NOT NULL,
	`public_key` text NOT NULL,
	`private_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`alg` text,
	`crv` text
);
--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `member_organizationId_idx` ON `member` (`organization_id`);--> statement-breakpoint
CREATE INDEX `member_userId_idx` ON `member` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_access_token` (
	`id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`client_id` text NOT NULL,
	`session_id` text,
	`user_id` text,
	`reference_id` text,
	`authorization_code_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`refresh_id` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`revoked` integer,
	`confirmation` text,
	`scopes` text NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`refresh_id`) REFERENCES `oauth_refresh_token`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_access_token_token_unique` ON `oauth_access_token` (`token`);--> statement-breakpoint
CREATE INDEX `oauth_access_token_user_idx` ON `oauth_access_token` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_client` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`client_secret` text,
	`client_discovery_id` text,
	`disabled` integer DEFAULT false,
	`skip_consent` integer,
	`enable_end_session` integer,
	`subject_type` text,
	`scopes` text,
	`client_credentials_scopes` text,
	`user_id` text,
	`created_at` integer,
	`updated_at` integer,
	`name` text,
	`uri` text,
	`icon` text,
	`contacts` text,
	`tos` text,
	`policy` text,
	`software_id` text,
	`software_version` text,
	`software_statement` text,
	`redirect_uris` text NOT NULL,
	`post_logout_redirect_uris` text,
	`backchannel_logout_uri` text,
	`backchannel_logout_session_required` integer,
	`token_endpoint_auth_method` text,
	`application_type` text,
	`jwks` text,
	`jwks_uri` text,
	`grant_types` text,
	`response_types` text,
	`require_pkce` integer,
	`dpop_bound_access_tokens` integer,
	`reference_id` text,
	`metadata` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_client_client_id_unique` ON `oauth_client` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauth_client_user_idx` ON `oauth_client` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_client_assertion` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `oauth_client_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`metadata` text,
	`created_at` integer,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resource_id`) REFERENCES `oauth_resource`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `oauth_consent` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`user_id` text,
	`reference_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`scopes` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oauth_consent_user_idx` ON `oauth_consent` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_refresh_token` (
	`id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`client_id` text NOT NULL,
	`session_id` text,
	`user_id` text NOT NULL,
	`reference_id` text,
	`authorization_code_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`revoked` integer,
	`rotated_at` integer,
	`rotation_replay_response` text,
	`rotation_replay_expires_at` integer,
	`auth_time` integer,
	`confirmation` text,
	`scopes` text NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oauth_refresh_token_token_idx` ON `oauth_refresh_token` (`token`);--> statement-breakpoint
CREATE INDEX `oauth_refresh_token_user_idx` ON `oauth_refresh_token` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`name` text NOT NULL,
	`access_token_ttl` integer,
	`refresh_token_ttl` integer,
	`signing_algorithm` text,
	`signing_key_id` text,
	`allowed_scopes` text,
	`custom_claims` text,
	`dpop_bound_access_tokens_required` integer,
	`disabled` integer DEFAULT false,
	`created_at` integer,
	`updated_at` integer,
	`policy_version` integer,
	`metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_resource_identifier_unique` ON `oauth_resource` (`identifier`);--> statement-breakpoint
CREATE TABLE `organization` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`logo` text,
	`created_at` integer NOT NULL,
	`metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_unique` ON `organization` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_uidx` ON `organization` (`slug`);--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`active_organization_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE TABLE `two_factor` (
	`id` text PRIMARY KEY NOT NULL,
	`secret` text NOT NULL,
	`backup_codes` text NOT NULL,
	`user_id` text NOT NULL,
	`verified` integer DEFAULT true,
	`failed_verification_count` integer DEFAULT 0,
	`locked_until` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `twoFactor_secret_idx` ON `two_factor` (`secret`);--> statement-breakpoint
CREATE INDEX `twoFactor_userId_idx` ON `two_factor` (`user_id`);--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`locale` text,
	`two_factor_enabled` integer DEFAULT false,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);--> statement-breakpoint
CREATE TABLE `alert_channel` (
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `channel_org_project_idx` ON `alert_channel` (`organization_id`,`project_id`);--> statement-breakpoint
CREATE TABLE `alert_delivery` (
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_delivery_org_time_idx` ON `alert_delivery` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `alert_delivery_retry_idx` ON `alert_delivery` (`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `alert_delivery_status_idx` ON `alert_delivery` (`status`,`claimed_at`);--> statement-breakpoint
CREATE INDEX `alert_delivery_incident_idx` ON `alert_delivery` (`incident_id`);--> statement-breakpoint
CREATE TABLE `check_daily_rollup` (
	`monitor_id` text NOT NULL,
	`bucket` integer NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`ok` integer DEFAULT 0 NOT NULL,
	`latency_sum` integer DEFAULT 0 NOT NULL,
	`latency_n` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`monitor_id`, `bucket`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `check_daily_expiry_idx` ON `check_daily_rollup` (`bucket`);--> statement-breakpoint
CREATE TABLE `check_region_rollup` (
	`monitor_id` text NOT NULL,
	`region` text NOT NULL,
	`bucket` integer NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`ok` integer DEFAULT 0 NOT NULL,
	`latency_sum` integer DEFAULT 0 NOT NULL,
	`latency_n` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`monitor_id`, `bucket`, `region`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `check_region_expiry_idx` ON `check_region_rollup` (`bucket`);--> statement-breakpoint
CREATE TABLE `check_result` (
	`id` text PRIMARY KEY NOT NULL,
	`monitor_id` text NOT NULL,
	`region` text DEFAULT 'auto' NOT NULL,
	`ok` integer NOT NULL,
	`status_code` integer,
	`latency_ms` integer,
	`error` text,
	`mcp` text,
	`checked_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`false_alarm_incident_id` text,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `check_result_monitor_time_idx` ON `check_result` (`monitor_id`,`checked_at`,`id`);--> statement-breakpoint
CREATE INDEX `check_result_expiry_idx` ON `check_result` (`checked_at`);--> statement-breakpoint
CREATE INDEX `check_result_pass_idx` ON `check_result` (`monitor_id`,`checked_at`) WHERE "check_result"."ok";--> statement-breakpoint
CREATE INDEX `check_result_fail_idx` ON `check_result` (`monitor_id`,`checked_at`) WHERE not "check_result"."ok";--> statement-breakpoint
CREATE INDEX `check_result_false_alarm_idx` ON `check_result` (`false_alarm_incident_id`) WHERE "check_result"."false_alarm_incident_id" is not null;--> statement-breakpoint
CREATE TABLE `check_rollup` (
	`monitor_id` text NOT NULL,
	`bucket` integer NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`ok` integer DEFAULT 0 NOT NULL,
	`latency_sum` integer DEFAULT 0 NOT NULL,
	`latency_n` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`monitor_id`, `bucket`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `check_rollup_expiry_idx` ON `check_rollup` (`bucket`);--> statement-breakpoint
CREATE TABLE `d1_assertion` (
	`ok` integer NOT NULL,
	CONSTRAINT "ok" CHECK(ok = 1)
);
--> statement-breakpoint
CREATE TABLE `d1_monitor_revision` (
	`monitor_id` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `d1_false_alarm_run` (
	`operation_id` text NOT NULL,
	`checked_at` integer NOT NULL,
	PRIMARY KEY(`operation_id`, `checked_at`)
);
--> statement-breakpoint
CREATE TABLE `incident` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`monitor_id` text,
	`project_id` text,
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assignee_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`false_alarm_by_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `incident_org_idx` ON `incident` (`organization_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `incident_project_idx` ON `incident` (`project_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `incident_reminder_idx` ON `incident` (`next_reminder_at`) WHERE "incident"."resolved_at" is null and "incident"."acknowledged_at" is null;--> statement-breakpoint
CREATE INDEX `incident_escalation_idx` ON `incident` (`next_escalation_at`) WHERE "incident"."resolved_at" is null and "incident"."acknowledged_at" is null;--> statement-breakpoint
CREATE INDEX `incident_monitor_idx` ON `incident` (`monitor_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `incident_open_monitor_idx` ON `incident` (`monitor_id`) WHERE "incident"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX `incident_resolved_monitor_idx` ON `incident` (`monitor_id`,`resolved_at`) WHERE "incident"."resolved_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `incident_project_number_idx` ON `incident` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `incident_open_auto_idx` ON `incident` (`monitor_id`,("severity" = 'minor')) WHERE "incident"."auto" and "incident"."resolved_at" is null and "incident"."monitor_id" is not null;--> statement-breakpoint
CREATE TABLE `incident_update` (
	`id` text PRIMARY KEY NOT NULL,
	`incident_id` text NOT NULL,
	`status` text NOT NULL,
	`body` text NOT NULL,
	`visibility` text DEFAULT 'public' NOT NULL,
	`author_id` text,
	`by_person` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `incident_update_incident_idx` ON `incident_update` (`incident_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `maintenance_reminder` (
	`maintenance_id` text NOT NULL,
	`status_page_id` text NOT NULL,
	`sent_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`maintenance_id`, `status_page_id`),
	FOREIGN KEY (`maintenance_id`) REFERENCES `maintenance_window`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`status_page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `maintenance_window` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`series_id` text,
	`recurrence` text,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`monitor_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `maintenance_org_idx` ON `maintenance_window` (`organization_id`,`starts_at`);--> statement-breakpoint
CREATE INDEX `maintenance_series_idx` ON `maintenance_window` (`organization_id`,`series_id`);--> statement-breakpoint
CREATE TABLE `mcp_alert_outbox` (
	`id` text NOT NULL,
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_key` text NOT NULL,
	`organization_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`delivery_id` text NOT NULL,
	`recipient` text NOT NULL,
	`channel_id` text,
	`event` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`quota_attempted` integer DEFAULT false NOT NULL,
	`quota_decision` text,
	`lease_token` text,
	`lease_until` integer,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`delivery_id`) REFERENCES `alert_delivery`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_alert_outbox_id_unique` ON `mcp_alert_outbox` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_alert_outbox_event_recipient_idx` ON `mcp_alert_outbox` (`event_key`,`recipient`);--> statement-breakpoint
CREATE INDEX `mcp_alert_outbox_due_idx` ON `mcp_alert_outbox` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `mcp_alert_outbox_delivery_idx` ON `mcp_alert_outbox` (`delivery_id`);--> statement-breakpoint
CREATE INDEX `mcp_alert_outbox_lease_idx` ON `mcp_alert_outbox` (`status`,`lease_until`);--> statement-breakpoint
CREATE INDEX `mcp_alert_outbox_order_idx` ON `mcp_alert_outbox` (`monitor_id`,`recipient`,`sequence`);--> statement-breakpoint
CREATE TABLE `mcp_oauth_lease` (
	`monitor_id` text PRIMARY KEY NOT NULL,
	`lease_token` text NOT NULL,
	`lease_until` integer NOT NULL,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `monitor` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`depends_on_monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `monitor_org_idx` ON `monitor` (`organization_id`);--> statement-breakpoint
CREATE INDEX `monitor_due_idx` ON `monitor` (`next_check_at`) WHERE not "monitor"."paused";--> statement-breakpoint
CREATE INDEX `monitor_heartbeat_idx` ON `monitor` (`heartbeat_token`);--> statement-breakpoint
CREATE INDEX `monitor_project_idx` ON `monitor` (`organization_id`,`project_id`,`name`);--> statement-breakpoint
CREATE INDEX `monitor_heartbeat_token_idx` ON `monitor` (`heartbeat_token`);--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_import_source_unique` ON `monitor` (`organization_id`,`project_id`,`import_source`,`import_source_id`);--> statement-breakpoint
CREATE TABLE `monitor_observation` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`monitor_id` text NOT NULL,
	`observed_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`state` text NOT NULL,
	`valid_until` integer,
	`maintenance_until` integer,
	`revision` integer NOT NULL,
	`generation` integer,
	`interval_sec` integer,
	`grace_sec` integer,
	`timeout_ms` integer,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `monitor_observation_time_idx` ON `monitor_observation` (`monitor_id`,`observed_at`,`id`);--> statement-breakpoint
CREATE TABLE `project` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`reminder_interval_min` integer,
	`reminder_email` integer DEFAULT false NOT NULL,
	`escalation` text DEFAULT '[]' NOT NULL,
	`alerting_custom` integer DEFAULT false NOT NULL,
	`incident_seq` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_org_idx` ON `project` (`organization_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `push_device` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token` text NOT NULL,
	`platform` text DEFAULT 'ios' NOT NULL,
	`environment` text DEFAULT 'production' NOT NULL,
	`locale` text,
	`name` text,
	`critical` integer DEFAULT false NOT NULL,
	`p256dh` text,
	`auth` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_seen_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_device_token_idx` ON `push_device` (`token`);--> statement-breakpoint
CREATE INDEX `push_device_user_idx` ON `push_device` (`user_id`);--> statement-breakpoint
CREATE INDEX `push_device_expiry_idx` ON `push_device` (`last_seen_at`);--> statement-breakpoint
CREATE TABLE `rate_limit` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rate_limit_expiry_idx` ON `rate_limit` (`window_start`);--> statement-breakpoint
CREATE TABLE `rdap_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rdap_cache_expiry_idx` ON `rdap_cache` (`expires_at`);--> statement-breakpoint
CREATE TABLE `rdap_lease` (
	`key` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`until` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rdap_lease_expiry_idx` ON `rdap_lease` (`until`);--> statement-breakpoint
CREATE TABLE `server` (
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_machine_unique` ON `server` (`project_id`,`machine_id`);--> statement-breakpoint
CREATE INDEX `server_org_idx` ON `server` (`organization_id`);--> statement-breakpoint
CREATE TABLE `server_agent_key` (
	`project_id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`key` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`rotated_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_agent_key_key_unique` ON `server_agent_key` (`key`);--> statement-breakpoint
CREATE TABLE `server_metric` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`server_id` text NOT NULL,
	`ts` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`cpu` real DEFAULT 0 NOT NULL,
	`mem_used` integer DEFAULT 0 NOT NULL,
	`mem_cached` integer DEFAULT 0 NOT NULL,
	`swap_used` integer DEFAULT 0 NOT NULL,
	`disk_used` integer DEFAULT 0 NOT NULL,
	`disk_total` integer DEFAULT 0 NOT NULL,
	`disk_read_bps` real DEFAULT 0 NOT NULL,
	`disk_write_bps` real DEFAULT 0 NOT NULL,
	`net_rx_bps` real DEFAULT 0 NOT NULL,
	`net_tx_bps` real DEFAULT 0 NOT NULL,
	`load1` real DEFAULT 0 NOT NULL,
	`load5` real DEFAULT 0 NOT NULL,
	`load15` real DEFAULT 0 NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `server`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `server_metric_server_ts_idx` ON `server_metric` (`server_id`,`ts`);--> statement-breakpoint
CREATE INDEX `server_metric_expiry_idx` ON `server_metric` (`ts`);--> statement-breakpoint
CREATE INDEX `server_metric_ts_idx` ON `server_metric` (`ts`);--> statement-breakpoint
CREATE TABLE `status_page` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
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
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `status_page_slug_idx` ON `status_page` (`slug`);--> statement-breakpoint
CREATE TABLE `status_page_component` (
	`id` text PRIMARY KEY NOT NULL,
	`status_page_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`group_name` text DEFAULT 'Services' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`visible` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`status_page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `status_subscriber` (
	`id` text PRIMARY KEY NOT NULL,
	`status_page_id` text NOT NULL,
	`email` text NOT NULL,
	`token` text NOT NULL,
	`confirmed_at` integer,
	`locale` text,
	`monitor_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`status_page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `status_subscriber_page_email_idx` ON `status_subscriber` (`status_page_id`,`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `status_subscriber_token_idx` ON `status_subscriber` (`token`);--> statement-breakpoint
CREATE TABLE `workspace_setting` (
	`organization_id` text PRIMARY KEY NOT NULL,
	`alert_log_retention_days` integer DEFAULT 30 NOT NULL,
	`check_retention_days` integer DEFAULT 90 NOT NULL,
	`monthly_report` integer DEFAULT false NOT NULL,
	`last_report_month` text,
	`reminder_interval_min` integer,
	`reminder_email` integer DEFAULT false NOT NULL,
	`escalation` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);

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
