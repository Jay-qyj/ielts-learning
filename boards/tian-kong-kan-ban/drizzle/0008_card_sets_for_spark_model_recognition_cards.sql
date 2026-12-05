CREATE TABLE `card_sets` (
	`sid` text PRIMARY KEY NOT NULL,
	`pool` text NOT NULL,
	`batch` text NOT NULL,
	`plan` text DEFAULT '[]' NOT NULL,
	`cards` text DEFAULT '{}' NOT NULL,
	`dropped` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`done` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `card_sets_batch_idx` ON `card_sets` (`batch`);
