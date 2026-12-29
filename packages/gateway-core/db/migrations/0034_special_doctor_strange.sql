CREATE TABLE `gateway_event_webhook` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`api_key_id` text,
	`oauth_grant_id` text,
	`subject_id` text,
	`event` text NOT NULL,
	`owner` text NOT NULL,
	`integration` text NOT NULL,
	`connection_name` text NOT NULL,
	`upstream_event` text NOT NULL,
	`via` text NOT NULL,
	`arguments` text NOT NULL,
	`url` text NOT NULL,
	`secrets` text NOT NULL,
	`cursor` text,
	`pending` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`due_at` integer,
	`leased_until` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `gateway_profile`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_key_id`) REFERENCES `gateway_api_key`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`oauth_grant_id`) REFERENCES `gateway_oauth_grant`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `gateway_event_webhook_due` ON `gateway_event_webhook` (`due_at`);--> statement-breakpoint
CREATE INDEX `gateway_event_webhook_expiry` ON `gateway_event_webhook` (`expires_at`);