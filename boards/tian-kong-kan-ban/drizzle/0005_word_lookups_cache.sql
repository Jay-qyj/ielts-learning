CREATE TABLE IF NOT EXISTS `word_lookups` (
  `lemma` text PRIMARY KEY NOT NULL,
  `pos` text DEFAULT '' NOT NULL,
  `mean` text DEFAULT '' NOT NULL,
  `ph` text DEFAULT '' NOT NULL,
  `created_at` integer NOT NULL
);
