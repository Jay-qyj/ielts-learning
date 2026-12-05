import {
integer,
primaryKey,
sqliteTable,
text,
} from "drizzle-orm/sqlite-core";

// The full sentence bank, seeded once from the user's own extracted file
// (填空句子库.json, pulled from 雅思词汇真经 · 全书合订本). `blanks` is a JSON
// array of {answer, lemma, pos, mean, ph, pg}; `answer` is the surface form
// printed in the sentence, which is what checking compares against.
export const sentences = sqliteTable("sentences", {
  sid: text("sid").primaryKey(),
  ord: integer("ord").notNull(),
  chapter: text("chapter").notNull(),
  chapterTitle: text("chapter_title").notNull().default(""),
  subset: text("subset").notNull().default(""),
  subsetTitle: text("subset_title").notNull().default(""),
  piece: text("piece").notNull().default(""),
  genre: text("genre").notNull().default(""),
  titleCn: text("title_cn").notNull().default(""),
  titleEn: text("title_en").notNull().default(""),
  cn: text("cn").notNull().default(""),
  en: text("en").notNull().default(""),
  blanks: text("blanks").notNull().default("[]"),
});

// Per-sentence learning state, updated when a sentence is checked.
// status: learning | passed. stage drives the review ladder:
// miss -> due tomorrow (stage 0); correct review -> +3d (stage 1)
// -> +7d (stage 2) -> passed.
export const sentenceProgress = sqliteTable("sentence_progress", {
  sid: text("sid").primaryKey(),
  status: text("status", { enum: ["learning", "passed"] })
    .notNull()
    .default("learning"),
  stage: integer("stage").notNull().default(0),
  wrongBlanks: integer("wrong_blanks").notNull().default(0),
  seenCount: integer("seen_count").notNull().default(0),
  lastSeenDate: text("last_seen_date"),
  dueDate: text("due_date"),
});

// Every blank submission, kept forever (typed text verbatim, first-try
// flag, time spent on the sentence). This is what the stats read.
export const attempts = sqliteTable("attempts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sid: text("sid").notNull(),
  blankIndex: integer("blank_index").notNull(),
  lemma: text("lemma").notNull().default(""),
  answer: text("answer").notNull().default(""),
  typed: text("typed").notNull().default(""),
  correct: integer("correct").notNull(),
  firstTry: integer("first_try").notNull().default(1),
  baseForm: integer("base_form").notNull().default(0),
  durationMs: integer("duration_ms"),
  sessionKind: text("session_kind", { enum: ["new", "review", "custom"] })
    .notNull()
    .default("new"),
  planDate: text("plan_date").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per day per kind: the ordered sid list for that day's session,
// written by prepareDailyPlan (and lazily by getHome when missing).
export const dailyPlan = sqliteTable("daily_plan", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  kind: text("kind", { enum: ["new", "review"] }).notNull(),
  sids: text("sids").notNull().default("[]"),
});

// Words the learner marked as unknown by tapping them in a finished
// sentence. A marked word joins the wrong-word book immediately, and
// the next time it appears in a practised sentence (not as one of the
// book's own blanks) it is quizzed with a 6-way meaning choice,
// recorded through the attempts table like any other first try.
// Bank words (custom = 0) copy pos/mean/ph from the bank's own entry
// for the lemma at mark time. Words outside the bank (custom = 1) get
// their entry from a dictionary lookup at mark time — the learner
// asked for those to be quizzed too, since they're words he doesn't
// know either.
export const markedWords = sqliteTable("marked_words", {
  lemma: text("lemma").primaryKey(),
  pos: text("pos").notNull().default(""),
  mean: text("mean").notNull().default(""),
  ph: text("ph").notNull().default(""),
  custom: integer("custom").notNull().default(0),
  // Set when the model review at save time judged a learner-picked
  // phrase unlikely to be a real phrase (suspect = 1, with the
  // reviewer's one-line reason). The row stays in the book, flagged,
  // until the learner confirms or deletes it — never silently wrong.
  suspect: integer("suspect").notNull().default(0),
  suspectReason: text("suspect_reason").notNull().default(""),
  markedCount: integer("marked_count").notNull().default(1),
  firstSid: text("first_sid").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Cache of dictionary lookups for words outside the bank, filled when
// the learner taps such a word in a finished sentence and the popup
// shows its meaning. A lookup alone does NOT put the word in the
// wrong-word book — only markWord does, reusing this cached entry.
export const wordLookups = sqliteTable("word_lookups", {
  lemma: text("lemma").primaryKey(),
  pos: text("pos").notNull().default(""),
  mean: text("mean").notNull().default(""),
  ph: text("ph").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The learner's own notes, keyed by word (lemma — a phrase's key is
// its canonical phrase, exactly like marked_words), never by sentence:
// a note written on `vulnerable` in one sentence shows wherever
// `vulnerable` appears again — practice, review, the wrong-word book.
// Notes are the learner's own words (易混提醒、联想、例句）, not system
// glosses, and they are never deleted by resetProgress.
export const wordNotes = sqliteTable("word_notes", {
  lemma: text("lemma").primaryKey(),
  note: text("note").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// The learner's own note on one whole sentence, keyed by sid. Shown
// (collapsed) whenever that sentence comes back — review sessions
// included — after the sentence is finished, like all Chinese content.
export const sentenceNotes = sqliteTable("sentence_notes", {
  sid: text("sid").primaryKey(),
  note: text("note").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Small key/value store for user-adjustable rules (daily new-sentence
// count, key "daily_new_count").
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Prepared recognition-mode （认词） card sets generated by the Spark
// model (spark-x2.6) in the background, one row per sentence. `plan`
// is the JSON list of quizzes to generate for the sentence —
// {key, word, lemma, pos, mean, tries} — where key is
// "b:<blankIndex>" for a blank's meaning quiz or "v:<lemma>" for a
// non-blanked word's quiz; pos/mean are the quiz's known correct
// answer, which code passes to the model (the model writes only
// the 5 distractors) and builds the answer card from. `cards` maps
// quiz key -> the code-shuffled 6 cards (MeaningOption[]) — since
// the no-discard rule (2026-12-05) a set the strict validation
// rejects is stored anyway through a lenient build of the model's
// own lines; `dropped` now lists only quiz keys whose model
// output had nothing storable (no item in the reply, or no six
// distinct options could be formed) after the one regeneration —
// those quizzes fall back to the rule-generated cards when
// served. status: pending (still
// generating) | ready (every quiz is in cards or dropped). Rows
// are discarded PER POOL, PER BATCH: a row's cards stay until
// every sentence of its (pool, batch) has been answered (done = 1
// on each row), then the whole batch is deleted at once; other
// pools' batches are never touched.
// Model-segmented chunks （语块） for a sentence, prepared in the
// background by the same Spark model (spark-x2.6): the model splits
// the sentence into meaning-whole chunks and gives each chunk its
// whole-unit Chinese meaning (chunks have no bank table, so the
// correct meaning comes from the model too), then writes the 5
// distractor lines per chunk under the same A/B/C rules as the word
// cards. `chunks` is the JSON list of accepted chunks —
// {key, text, mean, at, tries} — where key is "c:<normalised text>",
// text is the chunk exactly as printed, and `at` is its character
// offset in the sentence. `cards` maps chunk key -> the
// code-shuffled 6 cards (stored as-is through the lenient build
// when strict validation rejects the model's lines — the
// no-discard rule, as on card_sets); `dropped` lists only chunk
// keys whose model output had nothing storable after the one
// regeneration (those quizzes fall back to the rule-generated
// cards when served). status: pending (segmentation
// or cards still missing) | ready (every chunk has cards or is
// dropped) | failed (segmentation gave up — the sentence simply
// has no chunks and is served with words only, never blocked).
export const chunkSets = sqliteTable("chunk_sets", {
  sid: text("sid").primaryKey(),
  chunks: text("chunks").notNull().default("[]"),
  cards: text("cards").notNull().default("{}"),
  dropped: text("dropped").notNull().default("[]"),
  // The v4 winner's unified `items` order (quiz keys in the order
  // the model returned them — chunks and words mixed, sentence
  // start to end). Mirrored on card_sets; serving follows it.
  itemOrder: text("item_order").notNull().default("[]"),
  status: text("status", { enum: ["pending", "ready", "failed"] })
    .notNull()
    .default("pending"),
  segTries: integer("seg_tries").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
});

// The learner's blacklist （黑名单）, one row per PAIR of Chinese
// gloss words (e.g. 耐受 / 忍受）: the two members of a pair must
// never appear together in one question's 6 options — their
// meanings are too close to tell apart, so a question containing
// both has no fair answer. Enforced everywhere options are built
// or served: model-card validation (strict and lenient builds),
// the rule-generated pickers, and the serve-time checks. The
// pre-existing pair 货运 / 运送 (long hardcoded as
// SPARK_BLACKLIST_PAIRS) is seeded lazily by loadBlacklistPairs
// the first time the table is read empty.
export const blacklistPairs = sqliteTable("blacklist_pairs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  a: text("a").notNull(),
  b: text("b").notNull(),
  createdAt: integer("created_at").notNull().default(0),
});

// The learner's whitelist （白名单）: an English word or chunk he
// wants examined whenever it shows up again. `key` is the
// normalised text (trim, lowercase, single spaces). kind: word
// (joins the sentence's vocab matching like a marked word, with
// the stored pos/mean/ph as its entry) | chunk (serve-time: when
// the chunk's text is locatable in a practised sentence, a chunk
// quiz with rule-generated cards is added for it, with `mean` as
// its correct meaning). Whitelist rows are NOT wrong-word-book
// entries: no badge, no marked semantics — just "ask me this".
export const whitelistItems = sqliteTable("whitelist_items", {
  key: text("key").primaryKey(),
  kind: text("kind", { enum: ["word", "chunk"] })
    .notNull()
    .default("word"),
  text: text("text").notNull().default(""),
  pos: text("pos").notNull().default(""),
  mean: text("mean").notNull().default(""),
  ph: text("ph").notNull().default(""),
  createdAt: integer("created_at").notNull().default(0),
});

// The learner's meaning corrections （纠错）: for ONE sentence and
// ONE word, the Chinese meaning HE says the word carries there
// (elm's common = 普遍的， not the bank's 共同的）. Keyed by sid +
// lemma (the vocab/blank lemma, normalised). A correction
// overrides the gloss everywhere that sentence is derived —
// serving, planning, the wrong-word book, the recall cap — and
// submitting one clears the word's stored model cards and
// triggers a constrained v4 regeneration of the sentence.
export const meaningCorrections = sqliteTable(
  "meaning_corrections",
  {
    sid: text("sid").notNull(),
    lemma: text("lemma").notNull(),
    mean: text("mean").notNull(),
    updatedAt: integer("updated_at").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.sid, t.lemma] })],
);

export const cardSets = sqliteTable("card_sets", {
  sid: text("sid").primaryKey(),
  pool: text("pool", { enum: ["review", "new", "ext"] }).notNull(),
  batch: text("batch").notNull(),
  plan: text("plan").notNull().default("[]"),
  cards: text("cards").notNull().default("{}"),
  dropped: text("dropped").notNull().default("[]"),
  // The v4 winner's unified `items` order (see chunk_sets).
  itemOrder: text("item_order").notNull().default("[]"),
  status: text("status", { enum: ["pending", "ready"] })
    .notNull()
    .default("pending"),
  done: integer("done").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
});
