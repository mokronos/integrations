DROP INDEX `gateway_tenant_name_unique`;--> statement-breakpoint
DROP INDEX `gateway_approval_destination_name_tenant`;--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_approval_destination_name_tenant` ON `gateway_approval_destination` (`tenant_id`,`name`) WHERE deleted_at IS NULL;