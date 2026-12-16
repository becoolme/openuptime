DROP INDEX "monitor_heartbeat_token_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "monitor_heartbeat_token_idx" ON "monitor" USING btree ("heartbeat_token");