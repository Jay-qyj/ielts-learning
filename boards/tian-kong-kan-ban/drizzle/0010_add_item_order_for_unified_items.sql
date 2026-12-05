ALTER TABLE `card_sets` ADD COLUMN `item_order` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `chunk_sets` ADD COLUMN `item_order` text DEFAULT '[]' NOT NULL;
