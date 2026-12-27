CREATE TABLE `gateway_app_session` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`profile_id` text NOT NULL,
	`api_key_id` text,
	`oauth_grant_id` text,
	`oauth_application_id` text,
	`credential_name` text,
	`agent` text,
	`alias` text NOT NULL,
	`tool` text NOT NULL,
	`arguments` text NOT NULL,
	`result` text NOT NULL,
	`resource_uri` text NOT NULL,
	`context` text,
	`messages` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `gateway_tenant`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`profile_id`) REFERENCES `gateway_profile`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `gateway_app_session_expiry` ON `gateway_app_session` (`expires_at`);--> statement-breakpoint
CREATE TABLE `gateway_oauth_device_request` (
	`device_code_hash` text PRIMARY KEY NOT NULL,
	`user_code` text NOT NULL,
	`application_id` text NOT NULL,
	`resource` text NOT NULL,
	`scope` text NOT NULL,
	`grant_id` text,
	`denied_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`application_id`) REFERENCES `gateway_oauth_application`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`grant_id`) REFERENCES `gateway_oauth_grant`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_oauth_device_request_user_code_unique` ON `gateway_oauth_device_request` (`user_code`);--> statement-breakpoint
CREATE TABLE `event_type` (
	`integration` text NOT NULL,
	`owner` text NOT NULL,
	`connection` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`delivery` text NOT NULL,
	`input_schema` text,
	`payload_schema` text,
	`meta` text,
	`captured_at` integer NOT NULL,
	PRIMARY KEY(`integration`, `owner`, `connection`, `name`)
);
--> statement-breakpoint
CREATE TABLE `output_definition` (
	`integration` text NOT NULL,
	`owner` text NOT NULL,
	`connection` text NOT NULL,
	`name` text NOT NULL,
	`schema` text NOT NULL,
	PRIMARY KEY(`integration`, `owner`, `connection`, `name`)
);
--> statement-breakpoint
ALTER TABLE `gateway_api_key` ADD `subject_id` text REFERENCES gateway_subject(id);--> statement-breakpoint
ALTER TABLE `gateway_pending_approval` ADD `attachments` text;--> statement-breakpoint
ALTER TABLE `gateway_pending_approval` ADD `failure` text;--> statement-breakpoint
ALTER TABLE `gateway_pending_approval` ADD `question` text;--> statement-breakpoint
ALTER TABLE `gateway_tool_snapshot` ADD `fingerprint` text;--> statement-breakpoint
ALTER TABLE `connection` ADD `tools_refresh_at` integer;--> statement-breakpoint
ALTER TABLE `connection` ADD `tools_build` text;--> statement-breakpoint
ALTER TABLE `tool` ADD `title` text;--> statement-breakpoint
ALTER TABLE `tool` ADD `open_world` integer;--> statement-breakpoint
ALTER TABLE `tool` ADD `icons` text;--> statement-breakpoint
ALTER TABLE `tool` ADD `meta` text;--> statement-breakpoint
ALTER TABLE `tool` ADD `output_shares` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `gateway_audit_tenant_created` ON `gateway_audit` (`tenant_id`,`created_at`);