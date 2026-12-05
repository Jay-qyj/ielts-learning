ALTER TABLE `marked_words` ADD COLUMN `suspect` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `marked_words` ADD COLUMN `suspect_reason` text DEFAULT '' NOT NULL;
