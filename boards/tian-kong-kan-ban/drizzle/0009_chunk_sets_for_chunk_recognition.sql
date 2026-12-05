CREATE TABLE `chunk_sets` (
	`sid` text PRIMARY KEY NOT NULL,
	`chunks` text DEFAULT '[]' NOT NULL,
	`cards` text DEFAULT '{}' NOT NULL,
	`dropped` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`seg_tries` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL
);
