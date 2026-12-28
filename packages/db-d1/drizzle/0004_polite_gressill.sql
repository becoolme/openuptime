ALTER TABLE `check_result` ADD `metrics` text;--> statement-breakpoint
ALTER TABLE `monitor` ADD `metrics` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `monitor` ADD `metric_states` text;