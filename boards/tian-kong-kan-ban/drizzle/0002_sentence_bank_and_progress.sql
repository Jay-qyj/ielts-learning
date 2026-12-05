DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE sentences (
  sid TEXT PRIMARY KEY,
  ord INTEGER NOT NULL,
  chapter TEXT NOT NULL,
  chapter_title TEXT NOT NULL DEFAULT '',
  subset TEXT NOT NULL DEFAULT '',
  subset_title TEXT NOT NULL DEFAULT '',
  piece TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  title_cn TEXT NOT NULL DEFAULT '',
  title_en TEXT NOT NULL DEFAULT '',
  cn TEXT NOT NULL DEFAULT '',
  en TEXT NOT NULL DEFAULT '',
  blanks TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE TABLE sentence_progress (
  sid TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'learning',
  stage INTEGER NOT NULL DEFAULT 0,
  wrong_blanks INTEGER NOT NULL DEFAULT 0,
  seen_count INTEGER NOT NULL DEFAULT 0,
  last_seen_date TEXT,
  due_date TEXT
);
--> statement-breakpoint
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT NOT NULL,
  blank_index INTEGER NOT NULL,
  lemma TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  typed TEXT NOT NULL DEFAULT '',
  correct INTEGER NOT NULL,
  first_try INTEGER NOT NULL DEFAULT 1,
  base_form INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  session_kind TEXT NOT NULL DEFAULT 'new',
  plan_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE daily_plan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,
  sids TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
