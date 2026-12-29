CREATE TABLE `event_delivery` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`subscription` text NOT NULL,
	`message` text NOT NULL,
	`event` text,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_delivery_message` ON `event_delivery` (`subscription`,`message`);--> statement-breakpoint
CREATE INDEX `event_delivery_by_subscription` ON `event_delivery` (`subscription`,`seq`);--> statement-breakpoint
CREATE INDEX `event_delivery_received_at` ON `event_delivery` (`received_at`);--> statement-breakpoint
CREATE TABLE `event_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`integration` text NOT NULL,
	`owner` text NOT NULL,
	`connection` text NOT NULL,
	`name` text NOT NULL,
	`arguments` text NOT NULL,
	`cursor` text,
	`since` integer DEFAULT 0 NOT NULL,
	`refresh_at` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`used_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_subscription_key` ON `event_subscription` (`integration`,`owner`,`connection`,`name`,`arguments`);