CREATE TABLE IF NOT EXISTS `marked_words` (
  `lemma` text PRIMARY KEY NOT NULL,
  `pos` text DEFAULT '' NOT NULL,
  `mean` text DEFAULT '' NOT NULL,
  `ph` text DEFAULT '' NOT NULL,
  `marked_count` integer DEFAULT 1 NOT NULL,
  `first_sid` text DEFAULT '' NOT NULL,
  `created_at` integer NOT NULL
);
