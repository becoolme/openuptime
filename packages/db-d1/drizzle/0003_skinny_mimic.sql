CREATE TABLE `alert_group` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`group_key` text NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`cycle` integer DEFAULT 1 NOT NULL,
	`update_interval_min` integer DEFAULT 5 NOT NULL,
	`repeat_interval_min` integer,
	`started_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_sent_at` integer,
	`next_update_at` integer,
	`next_repeat_at` integer,
	`closed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alert_group_destination_idx` ON `alert_group` (`organization_id`,`project_id`,`channel_id`,`group_key`);--> statement-breakpoint
CREATE INDEX `alert_group_due_idx` ON `alert_group` (`status`,`next_update_at`,`next_repeat_at`);--> statement-breakpoint
CREATE TABLE `alert_group_member` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`incident_id` text NOT NULL,
	`monitor_id` text,
	`monitor_name` text NOT NULL,
	`incident_title` text NOT NULL,
	`cycle` integer DEFAULT 1 NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`notified_active` integer DEFAULT false NOT NULL,
	`first_delivery_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `alert_group`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alert_group_member_incident_idx` ON `alert_group_member` (`group_id`,`incident_id`);--> statement-breakpoint
CREATE INDEX `alert_group_member_cycle_idx` ON `alert_group_member` (`group_id`,`cycle`);--> statement-breakpoint
CREATE TABLE `inbound_alert` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`integration_id` text NOT NULL,
	`source` text NOT NULL,
	`identity` text NOT NULL,
	`state` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer,
	`summary` text DEFAULT '' NOT NULL,
	`labels` text DEFAULT '{}' NOT NULL,
	`last_event_at` integer NOT NULL,
	`incident_id` text,
	`opening_suppressed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`integration_id`) REFERENCES `inbound_integration`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_alert_identity_idx` ON `inbound_alert` (`integration_id`,`identity`);--> statement-breakpoint
CREATE INDEX `inbound_alert_org_project_idx` ON `inbound_alert` (`organization_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `inbound_alert_incident_idx` ON `inbound_alert` (`incident_id`);--> statement-breakpoint
CREATE TABLE `inbound_integration` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`source` text NOT NULL,
	`channel_ids` text DEFAULT '[]' NOT NULL,
	`token_hash` text NOT NULL,
	`token_hint` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`revoked_at` integer,
	`last_event_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`,`project_id`) REFERENCES `project`(`organization_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_integration_token_hash_idx` ON `inbound_integration` (`token_hash`);--> statement-breakpoint
CREATE INDEX `inbound_integration_org_project_idx` ON `inbound_integration` (`organization_id`,`project_id`);--> statement-breakpoint
ALTER TABLE `alert_delivery` ADD `group_message` text;--> statement-breakpoint
ALTER TABLE `alert_delivery` ADD `grouped_incidents` text;--> statement-breakpoint
ALTER TABLE `project` ADD `grouping_mode` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `project` ADD `grouping_tag` text;--> statement-breakpoint
ALTER TABLE `project` ADD `grouping_update_min` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE `project` ADD `grouping_repeat_min` integer;--> statement-breakpoint
ALTER TABLE `workspace_setting` ADD `grouping_mode` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_setting` ADD `grouping_tag` text;--> statement-breakpoint
ALTER TABLE `workspace_setting` ADD `grouping_update_min` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_setting` ADD `grouping_repeat_min` integer;