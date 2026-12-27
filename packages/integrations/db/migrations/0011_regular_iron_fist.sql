CREATE TABLE `output_definition` (
	`integration` text NOT NULL,
	`owner` text NOT NULL,
	`connection` text NOT NULL,
	`name` text NOT NULL,
	`schema` text NOT NULL,
	PRIMARY KEY(`integration`, `owner`, `connection`, `name`)
);
--> statement-breakpoint
ALTER TABLE `tool` ADD `output_shares` integer DEFAULT 0 NOT NULL;