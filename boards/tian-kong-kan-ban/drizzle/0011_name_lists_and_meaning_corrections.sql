CREATE TABLE `blacklist_pairs` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `a` text NOT NULL,
  `b` text NOT NULL,
  `created_at` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE `whitelist_items` (
  `key` text PRIMARY KEY,
  `kind` text NOT NULL DEFAULT 'word',
  `text` text NOT NULL DEFAULT '',
  `pos` text NOT NULL DEFAULT '',
  `mean` text NOT NULL DEFAULT '',
  `ph` text NOT NULL DEFAULT '',
  `created_at` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE `meaning_corrections` (
  `sid` text NOT NULL,
  `lemma` text NOT NULL,
  `mean` text NOT NULL,
  `updated_at` integer NOT NULL DEFAULT 0,
  PRIMARY KEY (`sid`, `lemma`)
);
