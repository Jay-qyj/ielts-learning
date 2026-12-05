import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import bank from "./sentences.json";
import dictJson from "./dictionary.json";
import sensesJson from "./senses.json";

// ---------------------------------------------------------------------------
// Shared shapes & helpers
// ---------------------------------------------------------------------------

const blankSchema = z.object({
  answer: z.string(),
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
  pg: z.string(),
});

type Blank = z.infer<typeof blankSchema>;

const vocabWordSchema = z.object({
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
  blanked: z.boolean(),
  // The word as printed in this sentence and where it starts in `en`, so
  // the client can mark non-blanked 真经 words in place once the sentence
  // is finished. `at` is -1 when the printed form couldn't be located.
  surface: z.string(),
  at: z.number(),
  // Other senses of the same lemma printed elsewhere in the bank
  // (bear 熊 vs bear 承担…). A quiz can only ask one sense, but the
  // learner is never left believing the shown sense is the only one:
  // the popup and the sentence word list display these alongside.
  altSenses: z.array(z.object({ pos: z.string(), mean: z.string() })),
  // True when the shown sense was resolved for THIS sentence (the
  // offline sense table in senses.json, classified occurrence by
  // occurrence) — only then may a meaning quiz use the word's other
  // senses as distractors. Unresolved multi-sense words keep the
  // bank's first sense as the target and never face their own other
  // senses as "wrong" options.
  senseResolved: z.boolean(),
});

type VocabWord = z.infer<typeof vocabWordSchema>;

const choiceOptionSchema = z.object({
  text: z.string(),
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
});

type ChoiceOption = z.infer<typeof choiceOptionSchema>;

const meaningOptionSchema = z.object({
  text: z.string(),
  lemma: z.string(),
  // The part of speech of the word this meaning belongs to, shown
  // next to every option: when two glosses read alike, the word
  // class is a legitimate clue for telling them apart.
  pos: z.string(),
  // True only on the one card that is the word's meaning in this
  // sentence (right gloss AND right word class). Recognition mode
  // judges a whole sentence's picks at submit time from this flag:
  // its cards carry standardised single glosses, so the picked text
  // no longer equals the bank's full gloss and text comparison
  // cannot judge them. Fill mode keeps judging by text as before
  // and ignores the flag.
  correct: z.boolean(),
});

type MeaningOption = z.infer<typeof meaningOptionSchema>;

// ---------------------------------------------------------------------------
// 选词 (which words get asked): the learner's rule — a sentence's CORE
// keywords must be asked (the word that, if unknown, blocks the whole
// sentence: mature in "the mature elms", infected in "gets infected
// with Dutch elm disease"); very common, very basic words must NOT be
// asked (wait, see, may, better, get — he knows them on sight, and
// asking them wastes the question). Selection weighs difficulty and
// whether the word carries the sentence — not only whether the word
// is in the bank. Mechanical consequences, neither of which touches
// the book's own blanks (blanking follows the book exactly, always):
//  1. Meaning quizzes skip basic single words, in every sentence,
//     book or imported. A word he marked himself is always asked
//     anyway — marking means HE says he doesn't know it. Phrases are
//     asked when their meaning is the unit's — but a fully
//     transparent phrase (every word basic, the whole exactly what
//     the parts say: "a good thing") is skipped like a basic word.
//  2. Imported (ext) sentences: a stored target made only of basic
//     words ("wait", "It may be better") is dropped as a target, and
//     core content words that are NOT in the bank join the sentence's
//     vocab, so they are asked too. Their gloss comes from the
//     bundled dictionary when it has one — and when NO word list
//     glosses the word (description in the elm stems is in neither
//     the bank nor the bundled dictionary), the word is looked up
//     in the sentence's context and cached, exactly like a word he
//     taps. List membership supplies glosses; it never decides
//     whether a core word is asked.
// BASIC_WORDS is a curated A1–A2 lemma list; a token counts as basic
// when the token itself or any of its stem candidates is listed.
// ---------------------------------------------------------------------------

const BASIC_WORDS: ReadonlySet<string> = new Set([
  // function words, pronouns, determiners, modals, prepositions
  "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us",
  "them", "my", "your", "his", "its", "our", "their", "mine", "yours",
  "ours", "theirs", "myself", "yourself", "himself", "herself", "itself",
  "the", "a", "an", "this", "that", "these", "those", "which", "who",
  "whom", "whose", "what", "when", "where", "why", "how", "all", "any",
  "some", "no", "not", "only", "own", "same", "so", "than", "too",
  "very", "can", "could", "will", "would", "shall", "should", "may",
  "might", "must", "of", "to", "in", "on", "at", "by", "for", "with",
  "from", "about", "as", "into", "like", "through", "after", "over",
  "between", "under", "before", "around", "among", "against", "without",
  "and", "but", "or", "if", "because", "while", "although", "though",
  "both", "each", "every", "either", "neither", "other", "another",
  "much", "many", "more", "most", "few", "little", "lot",
  // basic verbs
  "be", "have", "do", "say", "get", "make", "go", "come", "know",
  "take", "see", "think", "look", "want", "give", "use", "find",
  "tell", "work", "call", "try", "ask", "need", "feel", "become",
  "leave", "put", "mean", "keep", "let", "seem", "help", "talk",
  "turn", "start", "show", "hear", "play", "run", "move", "live",
  "bring", "write", "sit", "stand", "lose", "pay", "meet", "set",
  "learn", "change", "watch", "follow", "stop", "speak", "read",
  "add", "spend", "grow", "open", "walk", "win", "remember", "love",
  "buy", "wait", "die", "send", "stay", "fall", "cut", "reach",
  "build", "carry", "break", "catch", "choose", "draw", "drive",
  "eat", "drink", "sleep", "sing", "speak", "spend", "stand", "teach",
  "understand", "forget", "happen", "hope", "let", "pick", "point",
  "enjoy", "finish", "guess", "laugh", "listen", "miss", "pull",
  "push", "smile", "visit", "worry", "answer", "arrive", "ask",
  "believe", "borrow", "clean", "climb", "close", "cook", "cross",
  "cry", "dance", "decide", "describe", "drop", "fill", "fit",
  "fix", "fly", "join", "jump", "kick", "kill", "land", "lie",
  "lift", "light", "lock", "lose", "mind", "pass", "plan", "plant",
  "practice", "prepare", "print", "promise", "push", "rain",
  "reach", "receive", "refuse", "relax", "repair", "repeat",
  "reply", "report", "rest", "ride", "ring", "rise", "roll",
  "save", "score", "search", "sell", "serve", "shake", "share",
  "shout", "sign", "sing", "sink", "skate", "ski", "snow", "spell",
  "spend", "stand", "stay", "steal", "stick", "study", "swim",
  "swing", "take", "taste", "thank", "throw", "tie", "touch",
  "train", "travel", "treat", "trip", "wash", "waste", "watch",
  "wave", "wear", "wish", "wonder",
  // basic nouns
  "time", "year", "people", "way", "day", "man", "woman", "thing",
  "life", "child", "world", "school", "family", "student", "group",
  "country", "hand", "part", "place", "week", "home", "water",
  "room", "mother", "father", "area", "money", "story", "month",
  "book", "eye", "job", "word", "friend", "hour", "game", "line",
  "end", "name", "team", "minute", "idea", "body", "back", "face",
  "office", "door", "person", "art", "war", "history", "party",
  "morning", "reason", "girl", "boy", "moment", "air", "teacher",
  "force", "tree", "house", "car", "city", "food", "sun", "dog",
  "cat", "bird", "fish", "head", "foot", "leg", "arm", "hair",
  "ear", "nose", "mouth", "tooth", "eye", "road", "street", "town",
  "village", "shop", "store", "market", "bank", "park", "garden",
  "river", "sea", "mountain", "rain", "snow", "wind", "fire",
  "earth", "sky", "star", "moon", "color", "red", "blue", "green",
  "black", "white", "yellow", "brown", "problem", "question",
  "number", "hundred", "thousand", "first", "second", "today",
  "tomorrow", "yesterday", "night", "week", "spring", "summer",
  "autumn", "winter", "breakfast", "lunch", "dinner", "bread",
  "rice", "meat", "fruit", "apple", "banana", "milk", "tea",
  "coffee", "egg", "cake", "bus", "train", "plane", "ship", "bike",
  "key", "bag", "box", "hat", "shirt", "shoe", "dress", "coat",
  "watch", "phone", "computer", "music", "movie", "sport", "ball",
  "photo",
  // basic adjectives and adverbs
  "good", "bad", "big", "small", "new", "old", "young", "long",
  "short", "high", "low", "great", "best", "better", "early",
  "late", "able", "sure", "free", "true", "full", "easy", "hard",
  "hot", "cold", "happy", "sad", "ready", "quick", "slow", "fast",
  "strong", "weak", "rich", "poor", "clean", "dirty", "dark",
  "different",
  "light", "heavy", "cheap", "dear", "near", "far", "away", "back",
  "just", "also", "now", "then", "well", "again", "here", "there",
  "always", "often", "never", "sometimes", "usually", "already",
  "still", "even", "really", "almost", "quite", "rather", "pretty",
  "together", "once", "twice", "ago", "ever", "yet", "soon",
  "inside", "outside", "up", "down", "out", "off",
  // contractions of the above — just as basic ("don't" must not be
  // quizzed off the bank's joke entry 不要；别；别价）
  "don't", "can't", "won't", "isn't", "aren't", "didn't", "doesn't",
  "haven't", "hasn't", "hadn't", "couldn't", "shouldn't", "wouldn't",
  "mustn't", "needn't", "it's", "that's", "there's", "what's", "i'm",
  "we're", "you're", "they're", "i've", "we've", "they've", "i'll",
  "you'll", "we'll", "they'll", "he's", "she's", "let's",
]);

/** A token is basic when the token or any of its stem forms is in
 *  the basic list (becomes → become, waited → wait). */
function isBasicToken(token: string): boolean {
  return stemCandidates(token).some((c) => BASIC_WORDS.has(c));
}

/**
 * An imported sentence's stored target is "basic filler" when every
 * word in it is basic — it should never have been a quiz target
 * ("wait", "It may be better"). Units from the phrase families are
 * exempt: their meaning lives in the whole phrase, however basic
 * their words look one by one.
 */
function isBasicBlank(b: Blank): boolean {
  const answer = b.answer.trim().toLowerCase();
  if (!answer) return false;
  if (resolveConstructionEntry(answer) || PHRASE_INDEX.has(answer)) {
    return false;
  }
  if (BASIC_WORDS.has(b.lemma.trim().toLowerCase())) return true;
  const tokens = answer.split(/[^a-z']+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) return isBasicToken(tokens[0] as string);
  return isTransparentPhrase(answer);
}

/**
 * A multi-word unit is fully transparent when every word in it is
 * basic and it belongs to none of the phrase families — each word
 * known on sight, and the whole means exactly what the parts say
 * ("a good thing" = 一件好事， a + good + thing). Transparent
 * phrases are never quiz targets: asking them wastes a question.
 * Opaque units stay asked — constructions and fixed phrases (the
 * stage at which, because of) and phrasal verbs (take hold), whose
 * meaning is the unit's, not the parts'.
 * The token test checks BASIC_WORDS directly as well as stemmed
 * forms: stemCandidates never returns a one-letter candidate (its
 * push requires length ≥ 2), so "a" alone would fail isBasicToken
 * and every phrase containing "a" leaked through ("a good thing",
 * "only a few").
 */
function isTransparentPhrase(key: string): boolean {
  if (resolveConstructionEntry(key) || PHRASE_INDEX.has(key)) {
    return false;
  }
  const tokens = key.split(/[^a-z']+/).filter(Boolean);
  if (tokens.length < 2) return false;
  return tokens.every((t) => BASIC_WORDS.has(t) || isBasicToken(t));
}

/**
 * Locates each blank's printed occurrence in the sentence. Every
 * blank is searched independently — the earliest occurrence not
 * already taken by another blank — because a sentence's blanks are
 * not always stored in sentence order (imported targets keep the
 * order they were named in: "flourish" named before "mature", while
 * the sentence runs "the mature elms … continue to flourish"). A
 * single forward cursor would run past the earlier word and never
 * find it again.
 *
 * Whole-word occurrences win: a plain substring search finds the
 * answer "moist" inside "moisture" ("A little moisture makes it
 * moist…") and the blank/highlight then cuts that longer word in
 * half — the span must sit on a complete printed word, bounded by
 * non-letters on both sides. Only when the answer has NO whole-word
 * occurrence does the search fall back to a substring occurrence,
 * so answers that genuinely print inside another token keep working.
 */
function locateBlankSpans(
  en: string,
  blanks: Blank[],
): Array<{ start: number; end: number } | null> {
  const lower = en.toLowerCase();
  const taken: Array<{ start: number; end: number }> = [];
  const isLetter = (ch: string | undefined) =>
    ch !== undefined && /[a-z]/.test(ch);
  return blanks.map((b) => {
    const needle = b.answer.trim().toLowerCase();
    if (!needle) return null;
    for (const wholeWord of [true, false]) {
      let from = 0;
      for (;;) {
        const at = lower.indexOf(needle, from);
        if (at === -1) break;
        const end = at + needle.length;
        const overlaps = taken.some((t) => at < t.end && t.start < end);
        const bounded = !isLetter(lower[at - 1]) && !isLetter(lower[end]);
        if (!overlaps && (!wholeWord || bounded)) {
          taken.push({ start: at, end });
          return { start: at, end };
        }
        from = at + 1;
      }
    }
    return null;
  });
}

// ---------------------------------------------------------------------------
// 专有名词 (proper nouns): the learner's rule — place names (Brighton,
// Britain), person names (Peter Bourne) and institution names (the
// National Elm Collection) are NEVER quiz targets and NEVER enter the
// wrong-word book. In IELTS reading a proper noun only needs to be
// recognised as a name; its "meaning" is not vocabulary. Detection is
// by the printed form in the sentence, exactly as the learner put it:
// a capitalised word that is NOT sentence-initial is a name
// (sentence-initial capitalisation proves nothing — every sentence
// starts capitalised). A sentence-initial capital counts as a name
// only when the corpus itself says the word is always a name
// (PROPER_ONLY below: lower-case forms that occur capitalised
// mid-sentence somewhere in the book and never occur in lower case —
// britain, australia, europe, london…), or when the stored lemma
// itself is capitalised (Brighton, as the import lookup stored it).
// ---------------------------------------------------------------------------

/** True when the token starting at `idx` in `en` opens a sentence:
 *  nothing before it but spaces/quotes, or a sentence-ending
 *  punctuation mark. */
function isSentenceInitialAt(en: string, idx: number): boolean {
  let j = idx - 1;
  while (j >= 0 && " \"“‘('".includes(en.charAt(j))) j -= 1;
  return j < 0 || ".!?".includes(en.charAt(j));
}

interface CaseTok {
  text: string;
  start: number;
  end: number;
}

/** Word tokens of the sentence in their PRINTED case, with offsets. */
function caseTokens(en: string): CaseTok[] {
  const out: CaseTok[] = [];
  const re = /[A-Za-z]+(?:'[a-z]+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(en)) !== null) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Lower-case forms that are names wherever they stand: capitalised
 *  mid-sentence somewhere in the book's sentences and never printed
 *  in lower case there. Built from the bank itself, so it tracks the
 *  corpus (britain, canada, mediterranean, celsius, olympic…). The
 *  pronoun "i" is excluded — it is always capitalised but is not a
 *  name (and is a basic word anyway). */
const PROPER_ONLY: ReadonlySet<string> = (() => {
  const lowerSeen = new Set<string>();
  const capMid = new Set<string>();
  const source = bank.sentences as Array<{ en: string }>;
  for (const s of source) {
    for (const t of caseTokens(s.en)) {
      if (/^[a-z]/.test(t.text)) {
        lowerSeen.add(t.text.toLowerCase());
      } else if (
        t.text.length >= 2 &&
        /^[A-Z]/.test(t.text) &&
        !isSentenceInitialAt(s.en, t.start)
      ) {
        capMid.add(t.text.toLowerCase());
      }
    }
  }
  const out = new Set<string>();
  for (const k of capMid) {
    if (!lowerSeen.has(k) && k !== "i") out.add(k);
  }
  return out;
})();

/** A printed token is a proper noun when it is capitalised (at least
 *  two letters — a lone capital is a letter, as in X-ray) and either
 *  it does not open its sentence, or the corpus says the word is
 *  always a name. */
function isProperToken(en: string, tok: CaseTok): boolean {
  if (tok.text.length < 2) return false;
  if (!/^[A-Z]/.test(tok.text)) return false;
  if (!isSentenceInitialAt(en, tok.start)) return true;
  return PROPER_ONLY.has(tok.text.toLowerCase());
}

/** Character spans of the sentence's proper-noun tokens. A vocab hit
 *  overlapping one of these sits inside a name (the "collection" of
 *  the National Elm Collection) and is never a word to learn. */
function properSpans(en: string): Array<[number, number]> {
  return caseTokens(en)
    .filter((t) => isProperToken(en, t))
    .map((t) => [t.start, t.end] as [number, number]);
}

/** True when a stored lemma is itself a name: a single word stored
 *  capitalised (Brighton — the import lookup kept the capital), a
 *  multi-word unit whose every content word is capitalised (Peter
 *  Bourne, the National Elm Collection, New Zealand), or any lemma
 *  containing a corpus always-name word (britain). A phrase whose
 *  first word alone is capitalised ("It may be better" — capitalised
 *  only because it opens its sentence) is NOT a name. */
function isProperLemma(lemma: string): boolean {
  const raw = lemma.trim();
  if (!raw) return false;
  const words = raw.split(/[^A-Za-z']+/).filter(Boolean);
  if (words.length === 1) {
    if (/^[A-Z]/.test(raw)) return true;
  } else if (words.length > 1) {
    const content = words.filter(
      (w) => !["of", "the", "de", "van", "von", "and"].includes(w.toLowerCase()),
    );
    if (content.length > 0 && content.every((w) => /^[A-Z]/.test(w))) {
      return true;
    }
  }
  return raw
    .toLowerCase()
    .split(/[^a-z']+/)
    .filter(Boolean)
    .some((w) => w.length >= 2 && PROPER_ONLY.has(w));
}

/** True when a blank's printed occurrence in its sentence is a proper
 *  noun: any token of the located span is a proper token, or the
 *  stored lemma is itself a name. Such a blank is dropped as a quiz
 *  target everywhere — the learner's "一律不出题" overrides even the
 *  book's own blanking for names (the book does blank Britain and
 *  Canada in its nationality chapter; he does not want them asked). */
function isProperBlank(b: Blank, en: string): boolean {
  if (isProperLemma(b.lemma)) return true;
  const spans = locateBlankSpans(en, [b]);
  const span = spans[0];
  if (!span) return false;
  return caseTokens(en).some(
    (t) =>
      t.start >= span.start && t.end <= span.end && isProperToken(en, t),
  );
}

/** True when the given printed text, as it stands in `en`, is (part
 *  of) a proper noun — used to keep names out of the wrong-word book
 *  and to refuse marking them. Falls back to the lemma test when the
 *  text cannot be located in the sentence. */
function isProperInSentence(text: string, en: string): boolean {
  const needle = text.trim().toLowerCase();
  if (!needle) return false;
  const at = en.toLowerCase().indexOf(needle);
  if (at === -1) return isProperLemma(text);
  const end = at + needle.length;
  const toks = caseTokens(en).filter((t) => t.start >= at && t.end <= end);
  if (toks.length === 0) return isProperLemma(text);
  // A name is a run of capitalised content tokens (small connectors
  // like "of" / "the" inside a name do not break it).
  const content = toks.filter(
    (t) => !["of", "the", "de", "van", "von"].includes(t.text.toLowerCase()),
  );
  if (content.length === 0) return false;
  return content.every((t) => isProperToken(en, t));
}

// A meaning quiz for a 真经 word that appears in the sentence WITHOUT
// being blanked: every such word is asked with the same 6-way meaning
// choice as 看句认词 mode — the learner's rule is that every 真经 word
// in a sentence needs its meaning guessed （一个句子里所有的真经原词
// 全部需要猜意思）, not just the book's blanks and not just the words
// he manually marked. `surface` is the printed form in this sentence
// (what a correct first pick records).
const vocabQuizSchema = z.object({
  lemma: z.string(),
  surface: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
  choices: z.array(meaningOptionSchema),
});

type VocabQuiz = z.infer<typeof vocabQuizSchema>;

// A meaning quiz for one model-segmented chunk （语块） of the
// sentence: the chunk is a meaning-whole unit cut by the Spark
// model (e.g. "the fan of silt" = 扇形沙地）, quizzed with the same
// 6-way meaning choice as a word — but asked FIRST, before any
// single-word question, because chunk recognition is the primary
// skill and word recognition the secondary one. `lemma` is the
// chunk's normalised text (its identity in attempts and the
// wrong-word book), `text` the chunk exactly as printed in this
// sentence, `at` its character offset in `en`.
const chunkQuizSchema = z.object({
  key: z.string(),
  lemma: z.string(),
  text: z.string(),
  mean: z.string(),
  at: z.number(),
  choices: z.array(meaningOptionSchema),
});

type ChunkQuiz = z.infer<typeof chunkQuizSchema>;

const sentenceSchema = z.object({
  sid: z.string(),
  chapter: z.string(),
  chapterTitle: z.string(),
  subset: z.string(),
  subsetTitle: z.string(),
  piece: z.string(),
  genre: z.string(),
  titleCn: z.string(),
  titleEn: z.string(),
  cn: z.string(),
  en: z.string(),
  blanks: z.array(blankSchema),
  vocab: z.array(vocabWordSchema),
  choices: z.array(z.array(choiceOptionSchema)),
  meaningChoices: z.array(z.array(meaningOptionSchema)),
  vocabQuizzes: z.array(vocabQuizSchema),
  // Chunk quizzes （语块题）, attached by loadSentences from the
  // chunk_sets table — empty until the background generator has
  // segmented the sentence, and empty forever when segmentation
  // failed (the sentence is then served with words only). A word
  // covered by a chunk is NOT also quizzed as a word: its vocab
  // quiz is dropped here and, in recognition mode, its blank
  // question joins recallSkipBlanks — the chunk already covers it.
  chunkQuizzes: z.array(chunkQuizSchema),
  // The stored unified items order (quiz keys: chunk keys,
  // "b:<blankIndex>", "v:<lemma>") from the v4 winner — chunks and
  // words mixed, sentence start to end. Empty for sentences whose
  // generation predates the items format; serving then orders by
  // sentence position, which is the same order.
  itemOrder: z.array(z.string()),
  // 认词去重上限 (recognition-mode only): indexes into `blanks` whose
  // lemma + in-sentence meaning has already been answered correctly
  // on first try 3 times (the first correct answer plus the 2 further
  // appearances the learner allows). The recall card does not ask
  // those blanks again — the word stays printed in the sentence and
  // tappable as usual. Capped vocab quizzes are simply absent from
  // `vocabQuizzes`. Always empty for fill-mode sentences; computed in
  // toSentence only when a cap set is passed (session loads in recall
  // mode, and external sentences, which are always recall).
  recallSkipBlanks: z.array(z.number()),
  // The learner's own notes for this sentence's words (lemma → note),
  // attached by loadSentences from the word_notes table; notes follow
  // the WORD, so the same note appears in every sentence containing
  // it. Empty here — toSentence itself is pure.
  wordNotes: z.record(z.string(), z.string()),
  // The learner's own note on this whole sentence, if he wrote one.
  sentenceNote: z.string().nullable(),
  // The learner's meaning corrections for this sentence's words
  // (lemma → the Chinese meaning he confirmed for this sentence),
  // applied to the glosses above by toSentence and shown on the
  // card with edit/delete.
  corrections: z.record(z.string(), z.string()),
});

type SentenceRow = typeof schema.sentences.$inferSelect;

/**
 * 认词去重上限： the same lemma with the same in-sentence meaning,
 * answered correctly on the first try, may be asked at most twice
 * more after that first correct answer — 3 first-try correct answers
 * in total, then it stops appearing as a recognition question (the
 * learner's rule: 答对之后，后续最多再出现 2 次；答错不计入这 2 次）.
 * The key is lemma + the exact gloss the question asked, so a
 * different sense of the same word （熟词生义） is a different key
 * and keeps being asked. Wrong answers never enter the count: a miss
 * goes to the wrong-word book and the review ladder exactly as
 * before, and the word keeps its remaining appearances.
 */
const RECALL_CAP_CORRECT = 3;

function recallCapKey(lemma: string, mean: string): string {
  return `${lemma.trim().toLowerCase()}\n${mean.trim()}`;
}

/**
 * Builds the 6-way meaning quiz for one non-blanked 真经 word in one
 * sentence. The word stays printed in the sentence (never blanked);
 * the quiz reuses the 看句认词 distractor machinery with a pseudo-blank
 * built from the word's entry (the bank's own entry for bank words,
 * the looked-up entry for custom marked words) and its printed form
 * here.
 */
function buildVocabQuiz(
  sid: string,
  chapter: string,
  subset: string,
  entry: VocabWord,
  vocabLemmas: ReadonlySet<string>,
  structured = false,
): VocabQuiz {
  const pseudo: Blank = {
    answer: entry.surface || entry.lemma,
    lemma: entry.lemma,
    pos: entry.pos,
    mean: entry.mean,
    ph: entry.ph,
    pg: "",
  };
  // 熟词生义 honesty rule: the word's OTHER senses may serve as
  // distractors only when the target sense was resolved for this
  // sentence (or the word has just one bank sense anyway). An
  // unresolved multi-sense word keeps the bank's first sense as its
  // target, and its other senses stay out of the options — the
  // learner can never be marked wrong for picking the sense the
  // sentence actually uses when we don't know which one that is.
  const key = entry.lemma.trim().toLowerCase();
  const multiSense = (VOCAB_ALTS.get(key)?.length ?? 0) > 0;
  const quizOpts = {
    allowOwnSenses: [!multiSense || entry.senseResolved],
  };
  const quizSid = `${sid}#vocab#${entry.lemma.trim().toLowerCase()}`;
  const options = (
    structured
      ? structuredMeaningChoices(
          quizSid,
          chapter,
          subset,
          [pseudo],
          vocabLemmas,
          quizOpts,
        )
      : meaningChoices(quizSid, chapter, subset, [pseudo], vocabLemmas, quizOpts)
  )[0] ?? [
    { text: entry.mean, lemma: entry.lemma, pos: entry.pos, correct: true },
  ];
  return {
    lemma: entry.lemma,
    surface: pseudo.answer,
    pos: entry.pos,
    mean: entry.mean,
    ph: entry.ph,
    choices: options,
  };
}

/**
 * The core-word candidates of an imported sentence, in sentence
 * order: content words passing the surface filters (not a
 * capitalised non-initial proper noun, at least 5 letters, not a
 * basic word). `dict` is the bundled dictionary's entry for the
 * token when it has one. A candidate WITHOUT a dict gloss is not
 * dropped here: loadCoreEntries resolves it from the lookup cache
 * or a fresh in-context lookup, because selection is by core-ness,
 * not by word-list membership (description is in neither the bank
 * nor the bundled dictionary, yet it carries its sentence: "a
 * description of the conditions that have enabled a location…").
 */
function coreCandidates(
  en: string,
): Array<{ token: string; dict?: VocabEntry }> {
  const out: Array<{ token: string; dict?: VocabEntry }> = [];
  const tokenRe = /[A-Za-z]+(?:'[a-z]+)?/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(en)) !== null) {
    const raw = tm[0];
    // A proper noun (Dutch, Brighton — capitalised and not merely
    // sentence-initial) is never a quiz target.
    if (
      isProperToken(en, { text: raw, start: tm.index, end: tm.index + raw.length })
    ) {
      continue;
    }
    const token = raw.toLowerCase();
    if (token.length < 5) continue;
    if (isBasicToken(token)) continue;
    out.push({ token, dict: resolveDictEntry(token) });
  }
  return out;
}

/** The learner's own lists, threaded into sentence derivation:
 *  `corrections` maps a lemma key to the Chinese meaning HE
 *  confirmed for that word in THIS sentence （纠错 — it overrides
 *  the bank gloss for this sentence only); `whitelistWords` are
 *  his whitelist's word entries （白名单） — words he wants asked
 *  whenever they appear, registered and always-asked exactly like
 *  marked words but with no wrong-word-book semantics. */
interface SentenceLists {
  corrections?: ReadonlyMap<string, string>;
  whitelistWords?: ReadonlyArray<{
    lemma: string;
    pos: string;
    mean: string;
    ph: string;
  }>;
}

function toSentence(
  row: SentenceRow,
  markedRows?: ReadonlyArray<{
    lemma: string;
    pos: string;
    mean: string;
    ph: string;
    custom: number;
  }>,
  coreEntries?: ReadonlyArray<VocabEntry>,
  recallCap?: ReadonlySet<string>,
  structuredQuiz = false,
  lists?: SentenceLists,
) {
  let blanks: Blank[] = [];
  try {
    const parsed: unknown = JSON.parse(row.blanks);
    if (Array.isArray(parsed)) {
      blanks = parsed.flatMap((b) => {
        const r = blankSchema.safeParse(b);
        return r.success ? [r.data] : [];
      });
    }
  } catch {
    blanks = [];
  }
  // Anchor constructions swallow any blank inside them: where the
  // meaning is carried by the whole construction ("the stage at
  // which" = ……的阶段）, the phrase is the unit that gets asked —
  // as a vocab meaning quiz — never the single word inside it (stage
  // alone would invite 舞台）. (The pattern never occurs in the book,
  // so book blanking is untouched in practice.)
  const constructions = findAnchorConstructions(row.en);
  if (constructions.length > 0 && blanks.length > 0) {
    const located = locateBlankSpans(row.en, blanks);
    blanks = blanks.filter((_, i) => {
      const span = located[i];
      if (!span) return true;
      return !constructions.some(
        (c) => span.start >= c.start && span.end <= c.end,
      );
    });
  }
  // Imported sentences: a stored target made only of basic words
  // ("wait", "It may be better") is not a quiz target — he knows
  // those words on sight. The word stays in the sentence; it is
  // simply not asked. (Book blanks are never filtered: the book's
  // blanking is law.)
  if (row.chapter === EXT_CHAPTER && blanks.length > 0) {
    blanks = blanks.filter((b) => !isBasicBlank(b));
  }
  // Proper nouns are never quiz targets (the learner's rule: 地名、
  // 人名、机构名不用记，不出题） — a stored target that turns out to
  // be a name (Brighton in the elm imports) is dropped here, and so
  // is a book blank that is a name in its sentence (Britain, Canada
  // in the nationality chapter): for names, this rule overrides the
  // book's blanking. The word stays printed in the sentence; it is
  // simply never asked and can never enter the wrong-word book.
  if (blanks.length > 0) {
    blanks = blanks.filter((b) => !isProperBlank(b, row.en));
  }
  // Sense resolutions override a stored blank's sense too: an
  // imported blank can carry the dictionary's first sense for a word
  // this sentence uses differently (picture stored as n. 图画 for
  // "difficult to picture", where picture is the verb 想象）. A
  // blank's own entry is authoritative only until the sense table
  // speaks for this occurrence.
  const senseMap = SENSES.get(row.sid);
  if (senseMap && blanks.length > 0) {
    blanks = blanks.map((b) => {
      const s = senseMap.get(b.lemma.trim().toLowerCase());
      return s ? { ...b, pos: s.pos, mean: s.mean } : b;
    });
  }
  // The learner's own correction for a word in THIS sentence
  // outranks every stored gloss (bank, senses table): he has read
  // the sentence and says the word means this here （纠错）.
  if (lists?.corrections && blanks.length > 0) {
    blanks = blanks.map((b) => {
      const c = lists.corrections?.get(b.lemma.trim().toLowerCase());
      return c ? { ...b, mean: c } : b;
    });
  }
  // Marked words (the wrong-word book) join the sentence's vocab
  // match with their stored entry, so they are located, listed and
  // quizzed exactly like bank words — in ANY of their forms, until
  // the learner removes them from the book. A row is therefore
  // registered under its whole form family (markedMatchKeys): a
  // word stored as "smaller" is found under "small" and "smallest"
  // too, and one stored as "forms" under "form". Bank lemmas always
  // win — a family key the bank carries is never registered, so a
  // marked row never shadows the bank's own entry.
  let extraEntries: Map<string, VocabEntry> | undefined;
  if (markedRows) {
    for (const r of markedRows) {
      if (isProperLemma(r.lemma)) continue;
      const rawKey = r.lemma.trim().toLowerCase();
      if (!rawKey) continue;
      for (const key of markedMatchKeys(r.lemma, r.pos)) {
        if (VOCAB_INDEX.has(key)) continue;
        extraEntries ??= new Map<string, VocabEntry>();
        if (!extraEntries.has(key)) {
          extraEntries.set(key, {
            lemma: r.lemma,
            pos: r.pos,
            mean: r.mean,
            ph: r.ph,
          });
        }
      }
    }
  }
  // Whitelist words （白名单） join the same way: a word he asked
  // to be examined whenever it appears gets an entry (when the
  // bank doesn't carry it) and the always-asked treatment below.
  if (lists?.whitelistWords) {
    for (const r of lists.whitelistWords) {
      if (isProperLemma(r.lemma)) continue;
      const rawKey = r.lemma.trim().toLowerCase();
      if (!rawKey) continue;
      for (const key of markedMatchKeys(r.lemma, r.pos)) {
        if (VOCAB_INDEX.has(key)) continue;
        extraEntries ??= new Map<string, VocabEntry>();
        if (!extraEntries.has(key)) {
          extraEntries.set(key, {
            lemma: r.lemma,
            pos: r.pos,
            mean: r.mean,
            ph: r.ph,
          });
        }
      }
    }
  }
  // Imported sentences only: core content words that are NOT in the
  // bank still get asked (infected in the elm sentences is the core
  // word, bank word or not) — selection weighs whether a word
  // carries the sentence, not only whether it is a 真经 word. The
  // entries are resolved by the caller (loadCoreEntries, which has
  // ctx): the bundled dictionary first, and for a core word no word
  // list glosses — description, in neither the bank nor the bundled
  // dictionary — an in-context lookup, cached in word_lookups.
  // They join `extra` exactly like marked custom words, so phrase
  // claiming, the blank-spot rule and quizzing treat them
  // identically.
  if (coreEntries) {
    for (const entry of coreEntries) {
      // A core-word candidate that resolves to a proper noun (its
      // stored lemma is a name — Brighton) is never asked, even
      // when it opens its sentence and the capital alone can't
      // prove it.
      if (isProperLemma(entry.lemma)) continue;
      const key = entry.lemma.trim().toLowerCase();
      if (!key) continue;
      extraEntries ??= new Map<string, VocabEntry>();
      if (!extraEntries.has(key)) extraEntries.set(key, entry);
    }
  }
  const vocabRaw = sentenceVocab(row.en, blanks, extraEntries, row.sid);
  // A corrected word's in-sentence meaning is settled by the
  // learner himself, so its entry carries his meaning and counts
  // as sense-resolved (its other senses may serve as distractors,
  // like any resolved word's).
  const vocab = lists?.corrections
    ? vocabRaw.map((v) => {
        const c = lists.corrections?.get(v.lemma.trim().toLowerCase());
        return c ? { ...v, mean: c, senseResolved: true } : v;
      })
    : vocabRaw;
  const vocabLemmas = new Set(vocab.map((v) => v.lemma.toLowerCase()));
  // Every non-blanked 真经 word in the sentence gets a meaning quiz —
  // manually marked words are simply a subset of this set now (they
  // keep their badge and their wrong-word-book entry, but they are no
  // longer the only in-sentence words being asked). Exceptions, per
  // the learner's selection rule: a word he marked himself is always
  // asked; phrases are asked when their meaning is the unit's — but
  // a fully transparent phrase (a good thing: every word basic, the
  // whole exactly what the parts say) is NOT asked, and neither is a
  // basic single word (wait, see, get…): he knows them on sight.
  // The marked set is keyed by form family, not just the stored
  // lemma: a word the learner put in the wrong-word book is ALWAYS
  // asked while it stays in the book, even when this sentence's
  // vocab entry for it carries the family's base form (the bank's
  // "form" for his stored "forms").
  const markedKeys = new Set<string>();
  for (const r of markedRows ?? []) {
    markedKeys.add(r.lemma.trim().toLowerCase());
    for (const k of markedMatchKeys(r.lemma, r.pos)) markedKeys.add(k);
  }
  // Whitelist words get the marked words' always-asked treatment
  // (his explicit "examine this"), without the book semantics.
  const whitelistKeys = new Set<string>();
  for (const r of lists?.whitelistWords ?? []) {
    whitelistKeys.add(r.lemma.trim().toLowerCase());
    for (const k of markedMatchKeys(r.lemma, r.pos)) {
      whitelistKeys.add(k);
    }
  }
  const vocabQuizzes = vocab
    .filter((v) => !v.blanked)
    .filter((v) => {
      const key = v.lemma.trim().toLowerCase();
      if (/[\s-]/.test(key)) {
        if (markedKeys.has(key) || whitelistKeys.has(key)) return true;
        return !isTransparentPhrase(key);
      }
      if (markedKeys.has(key) || whitelistKeys.has(key)) return true;
      return !BASIC_WORDS.has(key);
    })
    .map((v) =>
      buildVocabQuiz(
        row.sid,
        row.chapter,
        row.subset,
        v,
        vocabLemmas,
        structuredQuiz,
      ),
    );
  // 认词去重上限 (only when the caller passes a cap set — recall-mode
  // session loads): a lemma + meaning that has used up its correct
  // answers is not asked again. A word the learner marked himself
  // bypasses the cap, like it bypasses the basic-word filter above:
  // marking is his own explicit "I don't know this one". Fill mode
  // never passes a cap set, so its questions are untouched.
  let recallSkipBlanks: number[] = [];
  let cappedVocabQuizzes = vocabQuizzes;
  if (recallCap) {
    recallSkipBlanks = blanks.flatMap((b, i) =>
      recallCap.has(recallCapKey(b.lemma, b.mean)) &&
      !markedKeys.has(b.lemma.trim().toLowerCase()) &&
      !whitelistKeys.has(b.lemma.trim().toLowerCase())
        ? [i]
        : [],
    );
    cappedVocabQuizzes = vocabQuizzes.filter(
      (q) =>
        !recallCap.has(recallCapKey(q.lemma, q.mean)) ||
        markedKeys.has(q.lemma.trim().toLowerCase()) ||
        whitelistKeys.has(q.lemma.trim().toLowerCase()),
    );
  }
  return {
    sid: row.sid,
    chapter: row.chapter,
    chapterTitle: row.chapterTitle,
    subset: row.subset,
    subsetTitle: row.subsetTitle,
    piece: row.piece,
    genre: row.genre,
    titleCn: row.titleCn,
    titleEn: row.titleEn,
    cn: row.cn,
    en: row.en,
    blanks,
    vocab,
    choices: blankChoices(row.sid, row.chapter, blanks, vocabLemmas),
    meaningChoices: structuredQuiz
      ? structuredMeaningChoices(
          row.sid,
          row.chapter,
          row.subset,
          blanks,
          vocabLemmas,
        )
      : meaningChoices(row.sid, row.chapter, row.subset, blanks, vocabLemmas),
    vocabQuizzes: cappedVocabQuizzes,
    // Filled in by loadSentences from the chunk_sets table; a bare
    // toSentence (record validation, wrong-book examples) has none.
    chunkQuizzes: [] as ChunkQuiz[],
    itemOrder: [] as string[],
    recallSkipBlanks,
    // Filled in by loadSentences from the notes tables; a bare
    // toSentence (record validation, wrong-book examples) has none.
    wordNotes: {} as Record<string, string>,
    sentenceNote: null as string | null,
    // The learner's meaning corrections for this sentence's words
    // (lemma → his confirmed meaning), threaded in by the caller;
    // the card shows them and offers edit/delete. Empty when the
    // caller threaded none in.
    corrections: lists?.corrections
      ? Object.fromEntries(lists.corrections)
      : ({} as Record<string, string>),
  };
}

type MarkedRow = typeof schema.markedWords.$inferSelect;

/** All marked-word rows (bank and custom), as stored. */
async function loadMarkedRows(ctx: Ctx): Promise<MarkedRow[]> {
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.markedWords);
}

type BlacklistPairRow = typeof schema.blacklistPairs.$inferSelect;
type WhitelistRow = typeof schema.whitelistItems.$inferSelect;

/**
 * Reads the learner's blacklist pairs into the module cache the
 * sync pickers and validators consult. The table is seeded lazily
 * on its first empty read with the pair that used to be hardcoded
 * （货运 / 运送） — from then on the table is the only source.
 */
async function loadBlacklistPairs(
  ctx: Ctx,
): Promise<ReadonlyArray<readonly [string, string]>> {
  const db = ctx.db<typeof schema>();
  let rows = await db.select().from(schema.blacklistPairs);
  if (rows.length === 0) {
    for (const [a, b] of SPARK_BLACKLIST_PAIRS) {
      await db
        .insert(schema.blacklistPairs)
        .values({ a, b, createdAt: Date.now() })
        .onConflictDoNothing();
    }
    rows = await db.select().from(schema.blacklistPairs);
  }
  blacklistPairCache = rows.map(
    (r) => [r.a, r.b] as readonly [string, string],
  );
  return blacklistPairCache;
}

/** All whitelist rows （白名单）, words and chunks. */
async function loadWhitelistItems(ctx: Ctx): Promise<WhitelistRow[]> {
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.whitelistItems);
}

/** All meaning corrections, grouped: sid -> (lemma key -> mean). */
async function loadAllCorrections(
  ctx: Ctx,
): Promise<Map<string, Map<string, string>>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meaningCorrections);
  const out = new Map<string, Map<string, string>>();
  for (const r of rows) {
    let m = out.get(r.sid);
    if (!m) {
      m = new Map<string, string>();
      out.set(r.sid, m);
    }
    m.set(r.lemma.trim().toLowerCase(), r.mean);
  }
  return out;
}

/** The SentenceLists for one sentence, from preloaded tables. */
function sentenceListsFor(
  correctionsBySid: ReadonlyMap<string, ReadonlyMap<string, string>>,
  whitelist: ReadonlyArray<WhitelistRow>,
  sid: string,
): SentenceLists {
  return {
    corrections: correctionsBySid.get(sid),
    whitelistWords: whitelist
      .filter((w) => w.kind === "word")
      .map((w) => ({
        lemma: w.text,
        pos: w.pos,
        mean: w.mean,
        ph: w.ph,
      })),
  };
}

// ---------------------------------------------------------------------------
// 本句生词： every 真经 word that appears in a sentence, blanked or not.
// The word list is the bank's own lemma set (3,588 lemmas from
// 填空句子库.json, first occurrence wins for pos/mean/ph). Matching is
// case-insensitive with simple suffix stripping: a token counts when the
// token itself, or the token minus a trailing s/es/ed/ing (with the usual
// spelling restorations — +e, undoubling, ies->y), is a known lemma, and
// only when that stripped form really is in the list. Multi-word and
// hyphenated lemmas ("carbon dioxide", "eco-friendly") match as phrases
// and swallow their inner tokens. The sentence's own blanks are always
// included (their surface forms can be irregular), flagged `blanked`.
// Blanking itself is never extended beyond the book: non-blanked words
// are only located (`surface` + `at`) so the client can mark them in the
// finished sentence, exactly as the user asked — 填完以后标注出来.
// ---------------------------------------------------------------------------

interface VocabEntry {
  lemma: string;
  pos: string;
  mean: string;
  ph: string;
}

const VOCAB_INDEX: Map<string, VocabEntry> = (() => {
  const map = new Map<string, VocabEntry>();
  const source = bank.sentences as Array<{ blanks: Blank[] }>;
  for (const s of source) {
    for (const b of s.blanks) {
      const key = b.lemma.trim().toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, { lemma: b.lemma, pos: b.pos, mean: b.mean, ph: b.ph });
      }
    }
  }
  return map;
})();

// The book HTML's own built-in dictionary (window.COMMON in the
// original index.html, extracted verbatim into dictionary.json):
// ~6,500 words — every 真经 word plus the ordinary words that appear
// in the book's sentences — each [phonetic, Chinese gloss, pos,
// source]. The HTML answered word taps by looking this table up
// locally, instantly; the board does the same (server here, and the
// client bundles its own copy for the popup). Entries whose gloss is
// empty (phonetic/pos only, mostly function words) still serve as a
// phonetic fallback but never satisfy a meaning lookup on their own.
const DICT_INDEX: Map<string, VocabEntry> = (() => {
  const map = new Map<string, VocabEntry>();
  const source = dictJson as unknown as Record<
    string,
    [string, string, string, string]
  >;
  for (const [word, v] of Object.entries(source)) {
    const key = word.trim().toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, { lemma: key, ph: v[0] ?? "", mean: v[1] ?? "", pos: v[2] ?? "" });
    }
  }
  return map;
})();

/** The bundled dictionary's entry for a word in any printed form, if it has one. */
function resolveDictEntry(word: string): VocabEntry | undefined {
  let token = word.trim().toLowerCase();
  if (token.endsWith("'s")) token = token.slice(0, -2);
  else if (token.endsWith("'")) token = token.slice(0, -1);
  for (const cand of stemCandidates(token)) {
    const entry = DICT_INDEX.get(cand);
    if (entry) return entry;
  }
  return undefined;
}

// Every distinct sense the bank prints for a lemma, for the ~22
// lemmas that carry more than one （多词性/多义）: bear, swallow,
// spring, pitch… VOCAB_INDEX keeps the first sense for matching; this
// index keeps them all so the others are never silently dropped.
const VOCAB_ALTS: Map<string, Array<{ pos: string; mean: string }>> =
  (() => {
    const map = new Map<string, Array<{ pos: string; mean: string }>>();
    const source = bank.sentences as Array<{ blanks: Blank[] }>;
    for (const s of source) {
      for (const b of s.blanks) {
        const key = b.lemma.trim().toLowerCase();
        if (!key) continue;
        const list = map.get(key) ?? [];
        if (!list.some((e) => e.pos === b.pos && e.mean === b.mean)) {
          list.push({ pos: b.pos, mean: b.mean });
        }
        map.set(key, list);
      }
    }
    for (const [k, v] of map) {
      if (v.length < 2) map.delete(k);
    }
    return map;
  })();

const MULTIWORD_LEMMAS = [...VOCAB_INDEX.keys()].filter((k) => /[\s-]/.test(k));

function escapeRegExpServer(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when a stem ends in the single-vowel + single-consonant shape
 * whose final consonant DOUBLES before -ing/-ed (rat → ratting,
 * hop → hopping, fin → finned). A printed form like "rating" can
 * therefore not come from such a stem — it must come from the stem
 * plus a silent e (rate → rating, fine → fines) — so when both the
 * bare stem and the stem+e form are known words, the +e form is the
 * real lemma and must be tried first. (Stems ending in a digraph or
 * cluster — sing, read, watch — never double, so their bare stem
 * keeps priority.)
 */
function stemDoubles(stem: string): boolean {
  if (stem.length < 2) return false;
  const last = stem.charAt(stem.length - 1);
  const prev = stem.charAt(stem.length - 2);
  const before = stem.charAt(stem.length - 3);
  if (!"bcdfghjklmnpqrstvz".includes(last)) return false;
  if (!"aeiou".includes(prev)) return false;
  if (before && "aeiou".includes(before)) return false;
  return true;
}

// Irregular verb forms no suffix rule can undo. This first table is
// checked BEFORE the word itself: bore / bound / drunk are bank words
// in their own right （钻孔 / 一定会 / 醉的）, but where the book's
// sentences use these forms as bear / bind / drink's past forms, the
// word's own entry teaches the wrong meaning. (The conflicting uses
// are protected: they are the sentences' own blanks, whose entries
// always win in sentenceVocab, and the popup prefers the blank hint.)
const IRREGULAR_FIRST: Record<string, string> = {
  bore: "bear",
  bound: "bind",
  drunk: "drink",
};

// The rest of the irregular table, checked right after the word
// itself — these forms are not bank words, so nothing is shadowed.
// Two audit entries are deliberately NOT here: bit and ground. In
// this book "bit" is the noun 一点儿 in 5 of its 6 sentences and
// "ground" is 地面 in all 23 of its sentences (and ground is not
// even a bank lemma), so mapping them to bite / grind would teach
// far more wrong meanings than it fixes.
const IRREGULAR_FORMS: Record<string, string> = {
  bred: "breed",
  built: "build",
  caught: "catch",
  forgotten: "forget",
  chose: "choose",
  chosen: "choose",
  crept: "creep",
  drew: "draw",
  drawn: "draw",
  fed: "feed",
  felt: "feel",
  laid: "lay",
  meant: "mean",
  sank: "sink",
  shook: "shake",
  slid: "slide",
  spent: "spend",
  stole: "steal",
  stolen: "steal",
  struck: "strike",
  swept: "sweep",
  swore: "swear",
  thrown: "throw",
  understood: "understand",
  woven: "weave",
};

// Printed forms whose honest lemma the suffix rules reach only after
// a wrong stop (hoping → hop, riding → rid). hope / ride are not bank
// lemmas, so these words are simply never quizzed as the wrong word;
// the popup still finds them in the bundled dictionary.
const STEM_EXCEPTIONS: Record<string, string> = {
  hoping: "hope",
  hoped: "hope",
  riding: "ride",
  dying: "die",
};

/**
 * Candidate lemmas for one token, most-exact first.
 */
function stemCandidates(token: string): string[] {
  // Never strip these: clothes → clothe would teach 穿衣 for 衣服.
  if (token === "clothes") return [token];
  const cands: string[] = [];
  const push = (s: string) => {
    if (s.length >= 2 && !cands.includes(s)) cands.push(s);
  };
  // Exceptions outrank even the word itself: the bundled dictionary's
  // own "hoping" entry carries hop's gloss （跳跃；蛇麻草）, so the
  // printed form must not win over the exception lemma.
  const exc = STEM_EXCEPTIONS[token];
  if (exc) {
    push(exc);
    push(token);
    return cands;
  }
  const irrFirst = IRREGULAR_FIRST[token];
  if (irrFirst) push(irrFirst);
  push(token);
  const irr = IRREGULAR_FORMS[token];
  if (irr) push(irr);
  if (token.endsWith("ies") && token.length > 3) {
    push(`${token.slice(0, -3)}y`);
  }
  if (token.endsWith("ied") && token.length > 4) {
    push(`${token.slice(0, -3)}y`);
  }
  if (
    token.endsWith("ier") &&
    token.length > 4 &&
    !token.endsWith("ifier") &&
    !token.endsWith("plier")
  ) {
    // prettier → pretty; purifier / supplier keep their own entry.
    push(`${token.slice(0, -3)}y`);
  }
  if (token.endsWith("iest") && token.length > 5) {
    push(`${token.slice(0, -4)}y`);
  }
  if (token.endsWith("ly") && token.length > 5) {
    if (token.endsWith("ily")) push(`${token.slice(0, -3)}y`);
    push(token.slice(0, -2));
    // -le adjectives drop the e for -ly (gentle → gently,
    // simple → simply): restore it when an l precedes the y.
    if (token.charAt(token.length - 2) === "l") {
      push(`${token.slice(0, -1)}e`);
    }
  }
  if (token.endsWith("ing") && token.length > 4) {
    const base = token.slice(0, -3);
    if (token.endsWith("ying") && token.length > 4) {
      // dying → die, lying → lie: the -ie form comes before +e,
      // never after it (dying must not resolve to dye).
      push(base);
      push(`${token.slice(0, -4)}ie`);
      push(`${base}e`);
    } else if (stemDoubles(base)) {
      push(`${base}e`);
      push(base);
    } else {
      push(base);
      push(`${base}e`);
    }
    if (base.length > 1 && base[base.length - 1] === base[base.length - 2]) {
      push(base.slice(0, -1));
    }
  }
  if (token.endsWith("ed") && token.length > 3) {
    const base = token.slice(0, -2);
    if (stemDoubles(base)) {
      push(`${base}e`);
      push(base);
    } else {
      push(base);
      push(`${base}e`);
    }
    push(token.slice(0, -1));
    if (base.length > 1 && base[base.length - 1] === base[base.length - 2]) {
      push(base.slice(0, -1));
    }
  }
  if (token.endsWith("es") && token.length > 2) {
    const base = token.slice(0, -2);
    if (stemDoubles(base)) {
      // fines → fine before fin, stripes → stripe before strip.
      push(token.slice(0, -1));
      push(base);
    } else {
      push(base);
      push(token.slice(0, -1));
    }
  }
  if (token.endsWith("s") && token.length > 1) push(token.slice(0, -1));
  return cands;
}

// ---------------------------------------------------------------------------
// Marked-word form families. A word the learner added to the wrong-
// word book must be quizzed again wherever it reappears — in ANY of
// its forms — until he removes it. That guarantee used to break on
// the stored lemma's shape: a mark is stored under whatever form the
// resolver returned, and the bundled dictionary keys some inflected
// forms separately, so the book holds rows like "smaller", "forms",
// "slanted", "infected", "tolerably". The sentence matcher only ever
// reduces a TOKEN toward its base (stemCandidates), so a stored
// "smaller" could never meet a later "small", "forms" never met
// "form", and "breed" was not even listed in its own first sentence
// because "bred" reduced nowhere. markedMatchKeys therefore maps a
// stored lemma to every key under which a later occurrence may be
// looked up: the stored form itself, its stem reductions, its
// verified comparative base (smaller → small), and that base's own
// compared forms (so a base-form mark "small" also meets "smaller"
// and "smallest", whose token reductions reach nothing). A
// comparative base is trusted only when a word list actually
// carries it, suppletive comparisons (better → good) are never
// derived by stripping, and compared forms are generated only for
// adjectives — form must never claim "former".
// ---------------------------------------------------------------------------

const COMPARATIVE_BLOCK = new Set([
  "better",
  "best",
  "worse",
  "worst",
  "more",
  "most",
  "less",
  "least",
  "further",
  "farther",
  "furthest",
  "farthest",
]);

/** Verified comparative bases of a word (smaller → small), if any. */
function comparativeBases(word: string): string[] {
  if (COMPARATIVE_BLOCK.has(word)) return [];
  const out: string[] = [];
  for (const suffix of ["est", "er"] as const) {
    if (!word.endsWith(suffix) || word.length <= suffix.length + 2) {
      continue;
    }
    const stem = word.slice(0, -suffix.length);
    const variants = [stem, `${stem}e`];
    if (
      stem.length > 1 &&
      stem.charAt(stem.length - 1) === stem.charAt(stem.length - 2)
    ) {
      variants.push(stem.slice(0, -1));
    }
    for (const v of variants) {
      if (
        v.length >= 3 &&
        (VOCAB_INDEX.has(v) || DICT_INDEX.has(v)) &&
        !out.includes(v)
      ) {
        out.push(v);
      }
    }
  }
  return out;
}

function markedMatchKeys(lemma: string, pos?: string): string[] {
  const key = lemma.trim().toLowerCase();
  if (!key) return [];
  // Phrases match through the phrase machinery under their own key.
  if (/[\s-]/.test(key)) return [key];
  const reductions = stemCandidates(key);
  const compBases = comparativeBases(key);
  const keys = new Set<string>([key, ...reductions, ...compBases]);
  // The canonical base: the first reduced form a word list carries
  // (forms → form, tolerably → tolerable, smaller → small).
  const base =
    [...reductions, ...compBases].find(
      (c) => c !== key && (VOCAB_INDEX.has(c) || DICT_INDEX.has(c)),
    ) ?? key;
  // Compared forms of the base, so the family is symmetric: a mark
  // stored as "small" is found under "smaller" too, and a mark
  // stored as "smaller" under "smallest". Adjectives only (the
  // stored row's pos, else the base's own list pos), or when the
  // stored form was itself a verified comparative.
  const basePos =
    pos ??
    VOCAB_INDEX.get(base)?.pos ??
    DICT_INDEX.get(base)?.pos ??
    "";
  if (compBases.length > 0 || basePos.includes("adj")) {
    keys.add(`${base}er`);
    keys.add(`${base}est`);
    if (stemDoubles(base)) {
      const last = base.charAt(base.length - 1);
      keys.add(`${base}${last}er`);
      keys.add(`${base}${last}est`);
    }
  }
  return [...keys];
}

// ---------------------------------------------------------------------------
// 词组 (phrasal verbs & fixed verb phrases): a phrase like "run away"
// or "held in" is ONE learning unit — its meaning is not the verb's
// meaning, so it is detected, listed, quizzed, marked and booked as a
// whole, never as its first word alone. The list below was curated
// against the book itself: every phrase that occurs in the bundled
// sentences was checked occurrence by occurrence, and phrases whose
// book occurrences use a different sense (give up = 出产 here, go on,
// get up, act on…) were dropped rather than taught wrong. Phrases
// that never occur in the book stay for imported/future sentences.
// Matching: the verb may be inflected (ran → run, held → hold via
// the phrase-only irregular table below — the audited word stemmer
// is not touched); the tail must follow contiguously, or, for
// separable phrases, after an object of 1–3 tokens (filters them
// out, holds his feelings in). Gap matches are conservative: no
// conjunctions/prepositions/adverbs inside the gap, no other phrase
// verb inside it, and the particle must not be followed by a
// determiner (then it is a preposition opening a phrase of its own:
// held their spears in a line). Contiguous matches are found before
// any gap match, so a genuine neighbour (look up) is never stolen by
// an earlier verb's gap (makes people look up).
// ---------------------------------------------------------------------------

interface PhraseSpec {
  key: string;
  tail: string[];
  separable: boolean;
  entry: VocabEntry;
}

/** [phrase, Chinese gloss, separable] — see the curation note above. */
const PHRASE_LIST: Array<[string, string, boolean]> = [
  ["belong to", "属于", false],
  ["blow up", "爆炸；发火", false],
  ["block off", "封锁；遮挡", true],
  ["block up", "堵塞，堵住", true],
  ["break down", "出故障；崩溃；分解", false],
  ["break out", "爆发；逃出", false],
  ["bring about", "导致，引起", false],
  ["bring in", "引进；赚得", true],
  ["bring up", "提出；抚养", true],
  ["build up", "积累；增强；使强壮", true],
  ["carry on", "继续", false],
  ["carry out", "执行；进行", false],
  ["catch up", "赶上，追上", false],
  ["catch up with", "赶上，追上", false],
  ["check in", "办理入住登记", false],
  ["come across", "偶然遇到", false],
  ["come back", "回来", false],
  ["come from", "来自，源于", false],
  ["come in", "进来；进入；（钱）到账", false],
  ["come out", "出来；发布，出版", false],
  ["come up with", "想出，提出", false],
  ["contribute to", "促成；有助于", false],
  ["cut down", "砍倒；减少", true],
  ["cut off", "切断；中断", true],
  ["deal with", "处理，应对", false],
  ["depend on", "取决于；依靠", false],
  ["die down", "平息；逐渐减弱", false],
  ["doze off", "打瞌睡", false],
  ["drag on", "拖延，拖沓地持续", false],
  ["drop off", "放下；睡着", true],
  ["drop out", "退学；退出", false],
  ["end up", "最终，结果", false],
  ["fall behind", "落后", false],
  ["fall down", "跌倒；倒塌", false],
  ["fall off", "跌落；减少", false],
  ["feed on", "以…为食", false],
  ["figure out", "弄清楚；想出", true],
  ["fill in", "填写；填补", true],
  ["filter out", "过滤掉，滤除", true],
  ["find out", "查明，发现", false],
  ["focus on", "专注于，集中于", false],
  ["get along with", "与…相处融洽", false],
  ["get away", "逃脱；离开", false],
  ["get back", "返回；取回", false],
  ["get off", "下车；离开", false],
  ["get on", "上车；进展", false],
  ["get over", "克服；恢复", false],
  ["get rid of", "摆脱；除去", false],
  ["get through", "通过；完成；度过", false],
  ["go away", "离开；消失", false],
  ["go back", "返回", false],
  ["go out", "出去；出门；熄灭", false],
  ["go through", "经历；穿过", false],
  ["grow out of", "起源于，产生于", false],
  ["grow up", "长大", false],
  ["hand in", "上交", false],
  ["hold back", "抑制；阻碍", true],
  ["hold in", "抑制（感情）；固定住", true],
  ["hold on", "坚持；抓紧；等一等", false],
  ["hold on to", "紧紧抓住", false],
  ["hold up", "支撑；举起", true],
  ["kick off", "开始", false],
  ["lay out", "展开，摆开；呈现", true],
  ["lead to", "导致；通向", false],
  ["let down", "使失望", true],
  ["look after", "照顾", false],
  ["look down on", "轻视，看不起", false],
  ["look for", "寻找", false],
  ["look forward to", "期待，盼望", false],
  ["look into", "调查", false],
  ["look up", "查阅；抬头看", true],
  ["make up", "组成；编造", true],
  ["move on", "继续前进", false],
  ["pay back", "偿还；报复", true],
  ["pay off", "还清；取得成功", true],
  ["pick on", "欺负；找茬", false],
  ["pick out", "挑出，选出", true],
  ["pick up", "捡起；接人；学会", true],
  ["pin down", "压制；使不能动弹", true],
  ["point out", "指出", true],
  ["pull on", "穿上，套上", false],
  ["pull out", "拔出，抽出", true],
  ["put aside", "留出，攒下；搁置", true],
  ["put off", "推迟，拖延", true],
  ["put on", "穿上；戴上", true],
  ["put up with", "忍受", false],
  ["rely on", "依赖，依靠", true],
  ["result in", "导致，结果是", false],
  ["run away", "逃跑，逃离", false],
  ["run into", "偶然遇到；撞上；流入", false],
  ["set out", "出发；着手；列出", false],
  ["set up", "建立，设立", true],
  ["show off", "炫耀", true],
  ["show up", "出现；显现", false],
  ["sign in", "登录；签到", false],
  ["sign up", "注册；报名", false],
  ["sort out", "解决；整理", true],
  ["speed up", "加速", true],
  ["split into", "分成，分为", false],
  ["split off", "分离，分开", false],
  ["stay up", "熬夜，不睡", false],
  ["suffer from", "患病；遭受", false],
  ["take hold", "立足；扎根；开始生效", false],
  ["take off", "脱下；起飞；扣除；休假", true],
  ["take on", "承担；接受；雇用", true],
  ["take over", "接管；接任", true],
  ["take up", "开始从事；占用", true],
  ["throw away", "扔掉，丢弃", true],
  ["throw off", "打乱；摆脱；脱落", true],
  ["turn away", "转身离开", false],
  ["turn back", "返回；往回走", false],
  ["turn into", "变成；变为", false],
  ["turn out", "结果是；证明是；生产，出产", false],
  ["turn over", "翻转，翻面", true],
  ["turn up", "出现；到达", false],
  ["try on", "试穿", true],
  ["try out", "试用，试验", true],
  ["turn down", "拒绝；调小", true],
  ["wake up", "醒来", false],
  ["warm up", "热身；变暖", true],
  ["work on", "致力于；从事", false],
  ["work out", "锻炼；解决；计算出", true],
  ["write down", "写下，记下", true],
];

const PHRASE_INDEX: Map<string, PhraseSpec> = (() => {
  const map = new Map<string, PhraseSpec>();
  for (const [phrase, mean, separable] of PHRASE_LIST) {
    const parts = phrase.split(" ");
    map.set(phrase, {
      key: phrase,
      tail: parts.slice(1),
      separable,
      entry: { lemma: phrase, pos: "phr. v.", mean, ph: "" },
    });
  }
  return map;
})();

const PHRASES_BY_VERB: Map<string, PhraseSpec[]> = (() => {
  const map = new Map<string, PhraseSpec[]>();
  for (const spec of PHRASE_INDEX.values()) {
    const verb = spec.key.split(" ")[0] as string;
    const list = map.get(verb) ?? [];
    list.push(spec);
    map.set(verb, list);
  }
  for (const list of map.values()) {
    list.sort(
      (a, b) => b.tail.length - a.tail.length || b.key.length - a.key.length,
    );
  }
  return map;
})();

const PHRASE_VERBS: ReadonlySet<string> = new Set(PHRASES_BY_VERB.keys());

// Irregular verb forms the word stemmer doesn't undo, needed so an
// inflected phrase verb still finds its canonical phrase (held →
// hold, ran → run). Phrase matching only; single-word resolution
// keeps using the audited tables above.
const PHRASE_IRREGULAR: Record<string, string> = {
  became: "become",
  began: "begin",
  begun: "begin",
  blew: "blow",
  blown: "blow",
  bore: "bear",
  bound: "bind",
  broke: "break",
  broken: "break",
  brought: "bring",
  burnt: "burn",
  came: "come",
  dealt: "deal",
  drank: "drink",
  dreamt: "dream",
  drew: "draw",
  driven: "drive",
  drove: "drive",
  drunk: "drink",
  fell: "fall",
  fallen: "fall",
  fled: "flee",
  flew: "fly",
  flung: "fling",
  flown: "fly",
  forgot: "forget",
  forgotten: "forget",
  froze: "freeze",
  frozen: "freeze",
  gave: "give",
  given: "give",
  gone: "go",
  got: "get",
  gotten: "get",
  grew: "grow",
  grown: "grow",
  held: "hold",
  hid: "hide",
  hidden: "hide",
  hung: "hang",
  kept: "keep",
  knew: "know",
  known: "know",
  learnt: "learn",
  led: "lead",
  left: "leave",
  lent: "lend",
  lit: "light",
  lost: "lose",
  made: "make",
  paid: "pay",
  ran: "run",
  rose: "rise",
  risen: "rise",
  sang: "sing",
  sat: "sit",
  sent: "send",
  shot: "shoot",
  slept: "sleep",
  sold: "sell",
  spoke: "speak",
  spoken: "speak",
  stood: "stand",
  stuck: "stick",
  sung: "sing",
  swam: "swim",
  swung: "swing",
  swum: "swim",
  taken: "take",
  threw: "throw",
  thrown: "throw",
  told: "tell",
  took: "take",
  tore: "tear",
  torn: "tear",
  thought: "think",
  went: "go",
  wept: "weep",
  woke: "wake",
  woken: "wake",
  won: "win",
  wore: "wear",
  worn: "wear",
  wrote: "write",
  written: "write",
};

/** Verb candidates for phrase matching: the audited stemmer plus the
 *  phrase-only irregular table. */
function phraseVerbCandidates(token: string): string[] {
  const irr = PHRASE_IRREGULAR[token];
  const cands = stemCandidates(token);
  return irr && !cands.includes(irr) ? [irr, ...cands] : cands;
}

// ---------------------------------------------------------------------------
// 构造词组 (meaning carried by a whole construction, not by any single
// word in it): the learner's rule is 能记词组的记词组 — wherever the
// meaning lives in a phrase, the phrase is the unit: highlighted as
// one span, quizzed on the PHRASE's meaning, stored in the wrong-word
// book as the whole phrase. Three families beyond verb phrases:
//
// 1. Relative anchors: "the stage at which …" — a 熟词 (stage) whose
//    everyday meaning （舞台） actively misleads; the construction
//    "the NOUN PREP which" is what pins the sense （……的阶段）. The
//    noun set is curated to nouns that head this construction in
//    reading passages and question stems; the gloss is the noun's
//    construction sense in the frame "……的X". The pattern never
//    occurs in the book itself (0 "prep + which" in 2,537 sentences)
//    — it lives in imported reading material, which is exactly where
//    the learner met it. A blank sitting inside an anchor's span is
//    NOT asked as a single word (see toSentence): the phrase is
//    asked instead.
// 2. be-collocations: "become vulnerable to", "be resistant to" —
//    adjective + preposition units whose meaning (and the prep that
//    completes it) is lost when the adjective is asked alone. The
//    lead-in (be / become, any inflection, one optional adverb) is
//    part of the printed span; the canonical lemma normalises the
//    lead-in to "be".
// 3. Fixed phrases: contiguous function-word chunks that reading
//    stems lean on — "reference to" (3× in the imported elm stems),
//    "as soon as", "because of", "over time"… Each entry was checked
//    against the bundled book + imported sentences.
// All three families become ordinary vocab entries (pos "phr."), so
// highlighting, the 6-way quiz, marking and the wrong-word book treat
// them exactly like verb phrases.
// ---------------------------------------------------------------------------

const ANCHOR_NOUN_GLOSSES: Record<string, string> = {
  stage: "……的阶段",
  point: "……的时刻；……的地步",
  rate: "……的速度；……的比率",
  speed: "……的速度",
  extent: "……的程度",
  degree: "……的程度",
  level: "……的水平；……的程度",
  way: "……的方式",
  manner: "……的方式",
  "process": "……的过程",
  period: "……的时期",
  time: "……的时候",
  moment: "……的时刻",
  place: "……的地方",
  case: "……的情况",
  situation: "……的情况",
  context: "……的背景；……的语境",
  scale: "……的规模",
  size: "……的大小",
  age: "……的年龄",
};

const ANCHOR_PREPS: ReadonlySet<string> = new Set([
  "at", "to", "in", "by", "from", "during", "for", "with", "on",
]);

const ANCHOR_ARTICLES: ReadonlySet<string> = new Set(["the", "a", "an"]);

export interface AnchorConstruction {
  start: number;
  end: number;
  /** Canonical lemma, e.g. "the stage at which" (article "the",
   *  singular noun, the printed preposition). */
  lemma: string;
  mean: string;
}

/** Finds every "the NOUN PREP which" anchor construction in a text. */
function findAnchorConstructions(en: string): AnchorConstruction[] {
  const lower = en.toLowerCase();
  interface Tok {
    text: string;
    start: number;
    end: number;
  }
  const toks: Tok[] = [];
  const tokRe = /[a-z]+(?:'[a-z]+)?/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokRe.exec(lower)) !== null) {
    toks.push({ text: tm[0], start: tm.index, end: tm.index + tm[0].length });
  }
  const out: AnchorConstruction[] = [];
  for (let i = 0; i + 3 < toks.length; i += 1) {
    const art = toks[i] as Tok;
    const nounTok = toks[i + 1] as Tok;
    const prepTok = toks[i + 2] as Tok;
    const whichTok = toks[i + 3] as Tok;
    if (!ANCHOR_ARTICLES.has(art.text)) continue;
    if (!ANCHOR_PREPS.has(prepTok.text)) continue;
    if (whichTok.text !== "which") continue;
    // The four tokens must be consecutive words (only spaces between
    // them) — a comma or other text in between breaks the frame.
    if (
      en.slice(art.end, nounTok.start).trim() !== "" ||
      en.slice(nounTok.end, prepTok.start).trim() !== "" ||
      en.slice(prepTok.end, whichTok.start).trim() !== ""
    ) {
      continue;
    }
    const noun = nounTok.text.endsWith("s")
      ? nounTok.text.slice(0, -1)
      : nounTok.text;
    const mean = ANCHOR_NOUN_GLOSSES[noun];
    if (!mean) continue;
    out.push({
      start: art.start,
      end: whichTok.end,
      lemma: `the ${noun} ${prepTok.text} which`,
      mean,
    });
  }
  return out;
}

/** [adjective, preposition, gloss] — canonical lemma "be ADJ PREP". */
const BE_COLLOCATIONS: Array<[string, string, string]> = [
  ["vulnerable", "to", "易受……伤害；易感染"],
  ["susceptible", "to", "易受……影响；易感染"],
  ["resistant", "to", "对……有抗性；耐受"],
  ["tolerant", "of", "对……有耐受性"],
  ["sensitive", "to", "对……敏感"],
  ["aware", "of", "意识到；了解"],
  ["aware", "that", "意识到"],
  ["prone", "to", "易于……；有……的倾向"],
  ["subject", "to", "受……影响；遭受"],
  ["exposed", "to", "暴露于；接触到"],
  ["destined", "for", "注定用于；开往"],
  ["based", "on", "以……为基础"],
  ["derived", "from", "源自；来自"],
];

const BE_COLLO_INDEX: Map<string, { lemma: string; entry: VocabEntry }> =
  (() => {
    const map = new Map<string, { lemma: string; entry: VocabEntry }>();
    for (const [adj, prep, mean] of BE_COLLOCATIONS) {
      const lemma = `be ${adj} ${prep}`;
      map.set(`${adj} ${prep}`, {
        lemma,
        entry: { lemma, pos: "phr.", mean, ph: "" },
      });
    }
    return map;
  })();

const BE_LEADS: ReadonlySet<string> = new Set([
  "be", "am", "is", "are", "was", "were", "been", "being",
  "become", "becomes", "became", "becoming",
]);

/** One optional adverb may sit between the lead-in and the adjective
 *  ("being either resistant to", "be relatively sensitive to"). */
const BE_GAP_ADVERBS: ReadonlySet<string> = new Set([
  "either", "also", "just", "more", "most", "very", "relatively",
  "highly", "particularly", "generally", "especially",
]);

/** [phrase, gloss] — contiguous token sequences, pos "phr.". */
const FIXED_PHRASES: Array<[string, string]> = [
  ["reference to", "提到；提及"],
  ["as soon as", "一……就……"],
  ["because of", "因为，由于"],
  ["due to", "由于，因为"],
  ["over time", "随着时间的推移"],
  ["in the form of", "以……的形式"],
  ["in the aftermath", "在此之后；事后"],
  ["the vast majority of", "绝大多数"],
  ["the number of", "……的数量"],
  ["a number of", "许多，若干"],
  ["a difference of opinion", "意见分歧"],
  ["a close second", "紧随其后（第二名）"],
];

const FIXED_PHRASE_INDEX: Map<string, VocabEntry> = (() => {
  const map = new Map<string, VocabEntry>();
  for (const [phrase, mean] of FIXED_PHRASES) {
    map.set(phrase, { lemma: phrase, pos: "phr.", mean, ph: "" });
  }
  return map;
})();

const FIXED_BY_FIRST: Map<string, Array<{ parts: string[]; entry: VocabEntry }>> =
  (() => {
    const map = new Map<
      string,
      Array<{ parts: string[]; entry: VocabEntry }>
    >();
    for (const [phrase, mean] of FIXED_PHRASES) {
      const parts = phrase.split(" ");
      const first = parts[0] as string;
      const list = map.get(first) ?? [];
      list.push({
        parts,
        entry: { lemma: phrase, pos: "phr.", mean, ph: "" },
      });
      map.set(first, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.parts.length - a.parts.length);
    }
    return map;
  })();

/**
 * Resolves a printed multi-word unit from the construction families
 * (anchor constructions, be-collocations, fixed phrases) to its
 * canonical entry — used when the learner taps/marks such a phrase,
 * whose canonical form may differ from the printed one ("become
 * vulnerable to" → "be vulnerable to", "the stages at which" →
 * "the stage at which"). Returns undefined for anything else.
 */
function resolveConstructionEntry(phrase: string): VocabEntry | undefined {
  const norm = phrase.trim().toLowerCase().replace(/\s+/g, " ");
  const fixed = FIXED_PHRASE_INDEX.get(norm);
  if (fixed) return fixed;
  const anchor = /^((?:the|a|an) [a-z]+ (?:at|to|in|by|from|during|for|with|on) which)$/.exec(
    norm,
  );
  if (anchor) {
    // Re-run the finder on the phrase itself so canonicalisation
    // (article, singular noun) shares one implementation.
    const found = findAnchorConstructions(norm);
    const hit = found[0];
    if (hit) {
      return { lemma: hit.lemma, pos: "phr.", mean: hit.mean, ph: "" };
    }
    return undefined;
  }
  const be = /^([a-z]+) ([a-z]+) ([a-z]+)$/.exec(norm);
  if (be && BE_LEADS.has(be[1] as string)) {
    const hit = BE_COLLO_INDEX.get(`${be[2]} ${be[3]}`);
    if (hit) return hit.entry;
  }
  return undefined;
}

// Words that may not sit inside a separable phrase's gap: anything
// that turns "verb … particle" into verb + object + a separate
// prepositional/adverbial phrase (carries a laptop when out, work
// and an overcoat out, cut straight down).
const PHRASE_GAP_BLOCK: ReadonlySet<string> = new Set([
  "about", "after", "also", "and", "as", "at", "away", "back",
  "before", "but", "by", "down", "for", "from", "here", "if", "in",
  "into", "just", "not", "of", "off", "on", "or", "out", "over",
  "right", "so", "straight", "than", "then", "there", "through",
  "to", "under", "up", "well", "when", "while", "with",
]);

const PHRASE_DETERMINERS: ReadonlySet<string> = new Set([
  "a", "an", "the", "this", "that", "these", "those",
]);

// ---------------------------------------------------------------------------
// 熟词生义 sense resolutions (senses.json): for the ~44 bank lemmas
// that carry more than one printed sense, the sense each in-sentence
// occurrence actually uses, classified occurrence by occurrence over
// the whole book (77 occurrences in 75 sentences). sentenceVocab
// applies the resolved sense as the word's entry for that sentence,
// so a meaning quiz asking "在这句里是什么意思" takes the sense the
// sentence uses as its correct answer — never another sense of the
// same word (the means = 意思是 case, where the quiz demanded 平均）.
// The table also carries imported-sentence occurrences reviewed by
// hand (host as the verb 为……提供栖息地 in "They will host
// wildlife", never the noun 主人东道主 the bank prints first), and
// toSentence lets a resolution override even a stored blank's sense
// (picture the verb 想象， stored as the noun 图画）. Occurrences
// not in the table fall back to the bank's first sense with
// own-sense distractors disabled (see buildVocabQuiz).
// ---------------------------------------------------------------------------

const SENSES: Map<string, Map<string, { pos: string; mean: string }>> =
  (() => {
    const map = new Map<string, Map<string, { pos: string; mean: string }>>();
    const source = sensesJson as unknown as Record<
      string,
      Record<string, { pos: string; mean: string }>
    >;
    for (const [sid, perLemma] of Object.entries(source)) {
      const inner = new Map<string, { pos: string; mean: string }>();
      for (const [lemma, sense] of Object.entries(perLemma)) {
        inner.set(lemma.trim().toLowerCase(), sense);
      }
      map.set(sid, inner);
    }
    return map;
  })();

function sentenceVocab(
  en: string,
  blanks: Blank[],
  extra?: ReadonlyMap<string, VocabEntry>,
  sid?: string,
): VocabWord[] {
  const lower = en.toLowerCase();
  interface Hit {
    entry: VocabEntry;
    blanked: boolean;
    pos: number;
    surface: string;
    /** The shown sense is the sense this sentence actually uses
     *  (a blank's own entry, or a senses.json resolution). */
    resolved: boolean;
  }
  const byLemma = new Map<string, Hit>();
  // Proper-noun spans of this sentence: a non-blanked hit that
  // overlaps one sits inside a name (Peter Bourne, the National Elm
  // Collection, Brighton, Britain…) and is never listed or quizzed —
  // names are recognised as names, not learned as words. Blanked
  // hits are exempt here: toSentence already dropped name blanks,
  // and what remains follows the book.
  const nameSpans = properSpans(en);
  const add = (
    key: string,
    entry: VocabEntry,
    blanked: boolean,
    pos: number,
    surface: string,
    resolved = false,
  ) => {
    // A multi-word unit from `extra` (a phrase the learner picked
    // himself, or an imported sentence's core phrase) is exempt
    // from the name-span guard: a framework phrase's variable
    // middle can itself be a name (between the Americas and
    // Europe) without making the FRAME a name.
    const learnerUnit = !!extra?.has(key) && /[\s-]/.test(key);
    if (
      !blanked &&
      !learnerUnit &&
      pos !== Number.MAX_SAFE_INTEGER &&
      nameSpans.some(([a, b]) => pos < b && a < pos + surface.length)
    ) {
      return;
    }
    // 按句定意， applied centrally: a sense resolution on file for
    // this sentence replaces the entry's sense for EVERY hit kind
    // — single words, verb phrases, fixed phrases, blanks — so the
    // word list, the popup and the quiz all show the meaning the
    // word actually carries in this sentence, never a dictionary
    // first sense. The other senses stay available as altSenses.
    const sense = sid ? SENSES.get(sid)?.get(key) : undefined;
    const effEntry: VocabEntry = sense
      ? {
          lemma: entry.lemma,
          pos: sense.pos,
          mean: sense.mean,
          ph: entry.ph,
        }
      : entry;
    const effResolved = resolved || sense !== undefined;
    const prev = byLemma.get(key);
    if (!prev) {
      byLemma.set(key, {
        entry: effEntry,
        blanked,
        pos,
        surface,
        resolved: effResolved,
      });
      return;
    }
    // The sentence's own blank entry is authoritative for this sentence.
    if (blanked && !prev.blanked) {
      prev.blanked = true;
      prev.entry = effEntry;
      prev.resolved = true;
    }
    if (effResolved) prev.resolved = true;
    if (pos < prev.pos) {
      prev.pos = pos;
      prev.surface = surface;
    }
  };

  // Verb phrases first of all, so their tokens don't also match on
  // their own: a phrase is one unit with its own meaning (held in is
  // not hold + in). Two passes — contiguous matches everywhere first,
  // then separable gap matches over what is left unclaimed.
  const phraseSpans: Array<[number, number]> = [];
  const phraseHitKeys = new Set<string>();
  {
    interface Tok {
      text: string;
      start: number;
      end: number;
      hyphen: boolean;
    }
    const toks: Tok[] = [];
    const tokRe = /[a-z]+(?:'[a-z]+)?/g;
    let tm0: RegExpExecArray | null;
    while ((tm0 = tokRe.exec(lower)) !== null) {
      toks.push({
        text: tm0[0],
        start: tm0.index,
        end: tm0.index + tm0[0].length,
        hyphen: tm0.index > 0 && lower.charAt(tm0.index - 1) === "-",
      });
    }
    const claimed = toks.map(() => false);
    // Construction phrases claim their spans before anything else:
    // an anchor construction ("the stage at which"), a be-collocation
    // ("become vulnerable to") or a fixed phrase ("reference to") is
    // one unit — its tokens are never also matched as single words.
    const claimUnit = (
      fromTok: number,
      toTok: number,
      key: string,
      entry: VocabEntry,
    ) => {
      const startTok = toks[fromTok] as Tok;
      const endTok = toks[toTok] as Tok;
      add(
        key,
        entry,
        false,
        startTok.start,
        en.slice(startTok.start, endTok.end),
      );
      phraseHitKeys.add(key);
      phraseSpans.push([startTok.start, endTok.end]);
      for (let j = fromTok; j <= toTok; j += 1) claimed[j] = true;
    };
    // 1. Anchor constructions (char spans from the shared finder).
    for (const c of findAnchorConstructions(en)) {
      const idxs: number[] = [];
      for (let j = 0; j < toks.length; j += 1) {
        const t = toks[j] as Tok;
        if (t.start >= c.start && t.end <= c.end) idxs.push(j);
      }
      const first = idxs[0];
      const last = idxs[idxs.length - 1];
      if (first === undefined || last === undefined) continue;
      if (idxs.some((j) => claimed[j])) continue;
      claimUnit(first, last, c.lemma, {
        lemma: c.lemma,
        pos: "phr.",
        mean: c.mean,
        ph: "",
      });
    }
    // 2. be-collocations: lead-in (+ one optional adverb) + adj + prep.
    for (let i = 0; i < toks.length; i += 1) {
      const t = toks[i] as Tok;
      if (claimed[i] || t.hyphen || !BE_LEADS.has(t.text)) continue;
      let j = i + 1;
      const adv = toks[j];
      if (adv && !claimed[j] && BE_GAP_ADVERBS.has(adv.text)) j += 1;
      const adj = toks[j];
      const prep = toks[j + 1];
      if (
        !adj ||
        !prep ||
        claimed[j] ||
        claimed[j + 1] ||
        adj.hyphen ||
        prep.hyphen
      ) {
        continue;
      }
      const hit = BE_COLLO_INDEX.get(`${adj.text} ${prep.text}`);
      if (!hit) continue;
      claimUnit(i, j + 1, hit.lemma, hit.entry);
    }
    // 3. Fixed phrases: exact contiguous token sequences.
    for (let i = 0; i < toks.length; i += 1) {
      const t = toks[i] as Tok;
      if (claimed[i] || t.hyphen) continue;
      for (const spec of FIXED_BY_FIRST.get(t.text) ?? []) {
        let ok = true;
        for (let k = 0; k < spec.parts.length; k += 1) {
          const tk = toks[i + k];
          if (!tk || claimed[i + k] || tk.hyphen || tk.text !== spec.parts[k]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        claimUnit(i, i + spec.parts.length - 1, spec.entry.lemma, spec.entry);
        break;
      }
    }
    // Marked phrases stored earlier (custom entries) join the match
    // with their stored gloss; the built-in list wins on overlap.
    const extraByVerb = new Map<string, PhraseSpec[]>();
    if (extra) {
      for (const [key, entry] of extra) {
        if (!/[\s-]/.test(key)) continue;
        if (PHRASE_INDEX.has(key) || VOCAB_INDEX.has(key)) continue;
        const parts = key.split(/[\s-]+/).filter(Boolean);
        const verb = parts[0];
        if (!verb || parts.length < 2) continue;
        const list = extraByVerb.get(verb) ?? [];
        list.push({ key, tail: parts.slice(1), separable: true, entry });
        extraByVerb.set(verb, list);
      }
    }
    const verbOf = (t: Tok): string[] => {
      let tok = t.text;
      if (tok.endsWith("'s")) tok = tok.slice(0, -2);
      else if (tok.endsWith("'")) tok = tok.slice(0, -1);
      return phraseVerbCandidates(tok);
    };
    const specsAt = (i: number): PhraseSpec[] => {
      const byKey = new Map<string, PhraseSpec>();
      for (const verb of verbOf(toks[i] as Tok)) {
        for (const spec of PHRASES_BY_VERB.get(verb) ?? []) {
          byKey.set(spec.key, spec);
        }
        for (const spec of extraByVerb.get(verb) ?? []) {
          if (!byKey.has(spec.key)) byKey.set(spec.key, spec);
        }
      }
      return [...byKey.values()].sort(
        (a, b) => b.tail.length - a.tail.length || b.key.length - a.key.length,
      );
    };
    const tailAt = (from: number, tail: string[]): boolean =>
      tail.every((w, k) => {
        const t = toks[from + k];
        return t !== undefined && !t.hyphen && t.text === w;
      });
    const tryMatch = (
      i: number,
      mode: "contig" | "gap",
    ): { spec: PhraseSpec; end: number } | null => {
      for (const spec of specsAt(i)) {
        if (mode === "contig") {
          if (tailAt(i + 1, spec.tail)) return { spec, end: i + spec.tail.length };
          continue;
        }
        if (!spec.separable) continue;
        for (let gap = 1; gap <= 3; gap += 1) {
          let ok = true;
          for (let g = 0; g < gap; g += 1) {
            const t = toks[i + 1 + g];
            if (
              !t ||
              t.hyphen ||
              claimed[i + 1 + g] ||
              PHRASE_GAP_BLOCK.has(t.text) ||
              verbOf(t).some((v) => PHRASE_VERBS.has(v))
            ) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          const tailStart = i + 1 + gap;
          for (let k = 0; k < spec.tail.length; k += 1) {
            if (claimed[tailStart + k]) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          if (!tailAt(tailStart, spec.tail)) continue;
          const after = toks[tailStart + spec.tail.length];
          if (after && PHRASE_DETERMINERS.has(after.text)) continue;
          return { spec, end: tailStart + spec.tail.length - 1 };
        }
      }
      return null;
    };
    for (const mode of ["contig", "gap"] as const) {
      for (let i = 0; i < toks.length; i += 1) {
        if (claimed[i] || (toks[i] as Tok).hyphen) continue;
        const m = tryMatch(i, mode);
        if (!m) continue;
        const startTok = toks[i] as Tok;
        const endTok = toks[m.end] as Tok;
        add(
          m.spec.key,
          m.spec.entry,
          false,
          startTok.start,
          en.slice(startTok.start, endTok.end),
        );
        phraseHitKeys.add(m.spec.key);
        phraseSpans.push([startTok.start, endTok.end]);
        for (let j = i; j <= m.end; j += 1) claimed[j] = true;
      }
    }
  }
  const phraseKeys = extra
    ? [
        ...MULTIWORD_LEMMAS,
        ...[...extra.keys()].filter((k) => /[\s-]/.test(k)),
      ]
    : MULTIWORD_LEMMAS;
  for (const key of phraseKeys) {
    const entry = VOCAB_INDEX.get(key) ?? extra?.get(key);
    if (!entry) continue;
    const pattern = key
      .split(/[\s-]+/)
      .map(escapeRegExpServer)
      .join("[\\s-]+");
    const re = new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) {
      const mStart = m.index;
      const mEnd = m.index + m[0].length;
      // A span a verb phrase already claimed is that phrase's unit.
      if (phraseSpans.some(([a, b]) => mStart < b && a < mEnd)) {
        continue;
      }
      add(key, entry, false, mStart, en.slice(mStart, mEnd));
      phraseSpans.push([mStart, mEnd]);
    }
  }
  const inPhrase = (i: number) =>
    phraseSpans.some(([a, b]) => i >= a && i < b);

  const tokenRe = /[a-z]+(?:'[a-z]+)?/g;
  const tokens = [...lower.matchAll(tokenRe)];
  const cleanToken = (raw: string): string => {
    let t = raw;
    if (t.endsWith("'s")) t = t.slice(0, -2);
    else if (t.endsWith("'")) t = t.slice(0, -1);
    return t;
  };
  for (let ti = 0; ti < tokens.length; ti += 1) {
    const tm = tokens[ti];
    if (!tm || tm.index === undefined) continue;
    if (inPhrase(tm.index)) continue;
    const token = cleanToken(tm[0]);
    for (const cand of stemCandidates(token)) {
      const entry = VOCAB_INDEX.get(cand) ?? extra?.get(cand);
      if (entry) {
        // 熟词生义： when the sense table resolved this occurrence,
        // the resolved sense IS the word's entry for this sentence —
        // quizzes ask it, the word list shows it, the other senses
        // move to altSenses.
        const resolvedSense = sid ? SENSES.get(sid)?.get(cand) : undefined;
        // Modal override: the bank's only entries for can / might
        // are content senses (can = 罐头， might = 力量）, but in
        // running text both are almost always the modal auxiliary.
        // Showing 罐头 for "the line you can see" is the same
        // wrong-sense failure as a dictionary-first-sense display,
        // so unless the neighbours mark the content use (a can
        // of…, his might), the modal sense is this occurrence's
        // entry — in the list, the popup and the quiz alike.
        let modalEntry: VocabEntry | undefined;
        if (
          !resolvedSense &&
          (cand === "can" || cand === "might") &&
          VOCAB_INDEX.get(cand) === entry
        ) {
          const prevWord =
            ti > 0 ? cleanToken(tokens[ti - 1]?.[0] ?? "") : "";
          const nextWord =
            ti < tokens.length - 1
              ? cleanToken(tokens[ti + 1]?.[0] ?? "")
              : "";
          const contentUse =
            cand === "can"
              ? ["a", "an", "the", "this", "that", "one", "each", "every", "another"].includes(prevWord) ||
                nextWord === "of"
              : ["his", "her", "their", "its", "my", "our", "your", "the", "all"].includes(prevWord) ||
                nextWord === "of";
          if (!contentUse) {
            modalEntry = {
              lemma: entry.lemma,
              pos: "aux.",
              mean: cand === "can" ? "能；可以" : "可能；也许",
              ph: entry.ph,
            };
          }
        }
        add(
          cand,
          resolvedSense
            ? {
                lemma: entry.lemma,
                pos: resolvedSense.pos,
                mean: resolvedSense.mean,
                ph: entry.ph,
              }
            : (modalEntry ?? entry),
          false,
          tm.index,
          en.slice(tm.index, tm.index + tm[0].length),
          resolvedSense !== undefined || modalEntry !== undefined,
        );
        break;
      }
    }
  }

  // The sentence's own blanks always count, positioned at their
  // printed form. Each blank is located independently (see
  // locateBlankSpans): stored blank order is not always sentence
  // order, and a forward cursor would lose the earlier words.
  const locatedBlanks = locateBlankSpans(en, blanks);
  blanks.forEach((b, bi) => {
    const key = b.lemma.trim().toLowerCase();
    if (!key) return;
    const span = locatedBlanks[bi];
    add(
      key,
      { lemma: b.lemma, pos: b.pos, mean: b.mean, ph: b.ph },
      true,
      span ? span.start : Number.MAX_SAFE_INTEGER,
      span ? en.slice(span.start, span.end) : b.answer,
      true,
    );
  });

  // A blank's own entry is authoritative for its occurrence: when a
  // token match at the very same spot resolved to a DIFFERENT lemma
  // (the noun "bore" in "The lecture was a bore" matches bear via the
  // irregular table), drop the token hit — that occurrence is already
  // asked as the blank it is, with the book's own sense.
  const blankSpots = new Set(
    [...byLemma.values()]
      .filter((h) => h.blanked && h.pos !== Number.MAX_SAFE_INTEGER)
      .map((h) => `${h.pos}:${h.surface.toLowerCase()}`),
  );
  for (const [key, h] of byLemma) {
    if (
      !h.blanked &&
      blankSpots.has(`${h.pos}:${h.surface.toLowerCase()}`)
    ) {
      byLemma.delete(key);
    }
  }

  // A verb phrase whose span overlaps one of the sentence's own
  // blanks is not asked separately: the blank already tests that
  // stretch of the sentence, with the book's own entry.
  const blankSpans = [...byLemma.values()]
    .filter((h) => h.blanked && h.pos !== Number.MAX_SAFE_INTEGER)
    .map((h) => [h.pos, h.pos + h.surface.length] as [number, number]);
  if (blankSpans.length > 0) {
    for (const key of phraseHitKeys) {
      const h = byLemma.get(key);
      if (!h || h.blanked) continue;
      const end = h.pos + h.surface.length;
      if (blankSpans.some(([a, b]) => h.pos < b && a < end)) {
        byLemma.delete(key);
      }
    }
    // A single-word hit sitting inside one of the sentence's own
    // blank spans is part of that blank's unit, never a separate
    // word: the "right" of a blanked "right on our doorstep", the
    // "relative" of a blanked "relatively small" and the "nature"
    // of a blanked "give nature time" must not be listed or quizzed
    // on their own — the blank already asks that stretch of the
    // sentence, with its own sense.
    for (const [key, h] of byLemma) {
      if (h.blanked) continue;
      const end = h.pos + h.surface.length;
      if (blankSpans.some(([a, b]) => h.pos >= a && end <= b)) {
        byLemma.delete(key);
      }
    }
  }

  return [...byLemma.values()]
    .sort((a, b) => a.pos - b.pos)
    .map((h) => ({
      ...h.entry,
      blanked: h.blanked,
      surface: h.surface,
      at: h.pos === Number.MAX_SAFE_INTEGER ? -1 : h.pos,
      senseResolved: h.resolved,
      altSenses: (
        VOCAB_ALTS.get(h.entry.lemma.trim().toLowerCase()) ?? []
      ).filter(
        (a) => !(a.pos === h.entry.pos && a.mean === h.entry.mean),
      ),
    }));
}

// ---------------------------------------------------------------------------
// Multiple-choice options for each blank: the answer plus 3 distractors
// drawn from the same chapter's blanks in the bank (same part of speech
// first), excluding the target word itself and any word that appears in
// this sentence (another blank, or a matched vocab word — either could
// make a second option defensible). Selection and order are seeded by
// sid + blank index, so a sentence's options never reshuffle between
// loads or re-renders.
// ---------------------------------------------------------------------------

interface PoolBlank {
  answer: string;
  lemma: string;
  pos: string;
  mean: string;
  ph: string;
  subset: string;
}

const CHAPTER_POOL: Map<string, PoolBlank[]> = (() => {
  const map = new Map<string, PoolBlank[]>();
  const source = bank.sentences as Array<{
    chapter: string;
    subset: string;
    blanks: Blank[];
  }>;
  for (const s of source) {
    const list = map.get(s.chapter) ?? [];
    for (const b of s.blanks) {
      list.push({
        answer: b.answer,
        lemma: b.lemma,
        pos: b.pos,
        mean: b.mean,
        ph: b.ph,
        subset: s.subset,
      });
    }
    map.set(s.chapter, list);
  }
  return map;
})();

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], rand: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i] as T;
    arr[i] = arr[j] as T;
    arr[j] = tmp;
  }
  return arr;
}

function blankChoices(
  sid: string,
  chapter: string,
  blanks: Blank[],
  vocabLemmas: ReadonlySet<string>,
): ChoiceOption[][] {
  const chapterPool = CHAPTER_POOL.get(chapter) ?? [];
  // Imported sentences (chapter "ext") have no pool in the bank — their
  // distractors come from the whole bank instead of their own chapter.
  const pool = chapterPool.length >= 10 ? chapterPool : GLOBAL_POOL;
  return blanks.map((blank, i) => {
    const rand = mulberry32(hashSeed(`${sid}#${i}`));
    const answerKey = blank.answer.trim().toLowerCase();
    const lemmaKey = blank.lemma.trim().toLowerCase();
    const seen = new Set<string>([answerKey]);
    const usable = pool.filter((p) => {
      const aKey = p.answer.trim().toLowerCase();
      const lKey = p.lemma.trim().toLowerCase();
      if (!aKey || aKey === answerKey || lKey === lemmaKey) return false;
      if (vocabLemmas.has(lKey)) return false;
      if (seen.has(aKey)) return false;
      seen.add(aKey);
      return true;
    });
    const samePos = usable.filter((p) => p.pos === blank.pos);
    const rest = usable.filter((p) => p.pos !== blank.pos);
    const picked: ChoiceOption[] = [];
    for (const cand of [...shuffled(samePos, rand), ...shuffled(rest, rand)]) {
      if (picked.length >= 3) break;
      picked.push({
        text: cand.answer,
        lemma: cand.lemma,
        pos: cand.pos,
        mean: cand.mean,
        ph: cand.ph,
      });
    }
    const answerOption: ChoiceOption = {
      text: blank.answer,
      lemma: blank.lemma,
      pos: blank.pos,
      mean: blank.mean,
      ph: blank.ph,
    };
    return shuffled([answerOption, ...picked], rand);
  });
}

// ---------------------------------------------------------------------------
// Meaning options for 看句认词 mode: each target word gets a 6-way choice
// of Chinese meanings — its own plus 5 distractors that are picked to be
// confusable, never random fillers:
//   tier 1 · the same word's OTHER senses as printed elsewhere in the
//            bank (44 lemmas carry a second, different meaning);
//   tier 2 · near meanings of other words — gloss overlap with the
//            target's meaning (shared gloss segments, Chinese bigrams
//            and characters) plus word-family members (react/reaction),
//            most similar first; at least one near pick prefers a
//            different part of speech, so the learner must use the
//            word's role in this sentence to rule it out;
//   tier 3 · the same semantic field: same subset, then same chapter,
//            then same part of speech — related words, not strangers.
// A candidate is always rejected when it could actually pass as the
// target's meaning (identical text, containment, or every one of its
// gloss segments already inside the target's meaning) — close is the
// point, defensible is not. Words appearing in this sentence are
// excluded. Seeded by sid + blank index, so options are stable.
// ---------------------------------------------------------------------------

const GLOBAL_POOL: PoolBlank[] = (() => {
  const list: PoolBlank[] = [];
  const source = bank.sentences as Array<{
    subset: string;
    blanks: Blank[];
  }>;
  for (const s of source) {
    for (const b of s.blanks) {
      list.push({
        answer: b.answer,
        lemma: b.lemma,
        pos: b.pos,
        mean: b.mean,
        ph: b.ph,
        subset: s.subset,
      });
    }
  }
  return list;
})();

function meaningSegments(mean: string): string[] {
  return mean
    .split(/[；;、，,／/·]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function chineseBigrams(text: string): Set<string> {
  const clean = text.replace(/[^一-鿿]/g, "");
  const set = new Set<string>();
  for (let i = 0; i + 1 < clean.length; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

/** How close two Chinese meanings read: shared gloss segments weigh
 *  most, then shared Chinese bigrams, then shared single characters
 *  (catches pairs like 监督/监管 that share no bigram). */
function meaningSimilarity(a: string, b: string): number {
  const segsB = new Set(meaningSegments(b));
  let sharedSegs = 0;
  for (const s of meaningSegments(a)) {
    if (segsB.has(s)) sharedSegs += 1;
  }
  const gramsB = chineseBigrams(b);
  let sharedGrams = 0;
  for (const g of chineseBigrams(a)) {
    if (gramsB.has(g)) sharedGrams += 1;
  }
  const charsB = new Set(b.replace(/[^一-鿿]/g, ""));
  let sharedChars = 0;
  for (const c of new Set(a.replace(/[^一-鿿]/g, ""))) {
    if (charsB.has(c)) sharedChars += 1;
  }
  return sharedSegs * 3 + sharedGrams + sharedChars * 0.5;
}

/**
 * True only when two picked distractors are near-identical to each
 * other (same text, containment, or one gloss-segment set inside the
 * other). Near picks may share ground with each other — both are wrong
 * anyway — but duplicates would look broken.
 */
function meaningsClash(a: string, b: string): boolean {
  const na = a.trim();
  const nb = b.trim();
  if (!na || !nb) return true;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  const segsA = new Set(meaningSegments(na));
  const segsB = new Set(meaningSegments(nb));
  if (segsA.size === 0 || segsB.size === 0) return false;
  return (
    [...segsA].every((s) => segsB.has(s)) ||
    [...segsB].every((s) => segsA.has(s))
  );
}

/**
 * True when two meanings share a whole gloss segment （提高， 改善，
 * 获得， 理解…). A distractor that shares one is not confusable, it
 * is indistinguishable: the answer's own gloss contains that very
 * word, so the learner has no honest way to rule the distractor out
 * (upgrade's 使升级；提高，改善 vs 提高，增强 vs 改善，改进）. A full-book
 * audit put 526 of 3,674 words in this collision class, 84% of them
 * across different chapters — so this check compares the meanings
 * themselves, never group membership, and it also keeps the 13
 * same-gloss same-pos pairs (delicious/yummy, permit/allow…) from
 * ever distracting each other. Near picks may still share Chinese
 * bigrams or single characters with the target — close in flavour,
 * never identical in a whole core word.
 */
function sharesGlossSegment(a: string, b: string): boolean {
  const segsB = new Set(meaningSegments(b));
  if (segsB.size === 0) return false;
  return meaningSegments(a).some((s) => segsB.has(s));
}

/**
 * True when `cand` could honestly be accepted as the target's meaning:
 * identical/contained text, or every gloss segment of one side already
 * inside the other. Near distractors share SOME ground; this is all of it.
 */
function meaningDefensible(cand: string, target: string): boolean {
  const nc = cand.trim();
  const nt = target.trim();
  if (!nc || !nt || nc === nt) return true;
  if (nc.includes(nt) || nt.includes(nc)) return true;
  const candSegs = meaningSegments(nc);
  const targetSegs = meaningSegments(nt);
  if (candSegs.length === 0 || targetSegs.length === 0) return false;
  const inTarget = new Set(targetSegs);
  const inCand = new Set(candSegs);
  return (
    candSegs.every((s) => inTarget.has(s)) ||
    targetSegs.every((s) => inCand.has(s))
  );
}

/**
 * True when one gloss's Chinese text is a substring of the
 * other's — whole-string containment either way, judged on
 * Chinese characters only (punctuation and spacing ignored).
 * The learner's substring rule (2026-12-05, the focus-on
 * case): the answer was 「专注于，集中于」 and a distractor read
 * 「v. 专注于」 — the distractor's literal meaning IS part of
 * the answer's meaning, so picking it was right in meaning yet
 * marked wrong. Such a distractor is banned whatever word class
 * it wears: the same-meaning checks in the validators are gated
 * on the answer's word class (the different-class trap design),
 * but a substring of the answer is not a trap — it is the
 * answer itself, cut short. The prompt states the rule more
 * broadly (standard 5: not even a saying that CONTAINS one part
 * of the answer); the code check enforces the hard core the
 * learner specified — literal containment of the whole gloss —
 * and deliberately no more: a segment appearing inside a
 * NEGATED antonym （合理的 inside 不合理的） is a legitimate
 * English-side distractor the prompt's rule 1 asks for, and
 * segment-sharing under the answer's own word class is already
 * rejected by the same-meaning checks. The contained side must
 * carry at least 2 Chinese characters — one shared character
 * is not a "part" of a meaning.
 */
function glossSubstringClash(a: string, b: string): boolean {
  const clean = (t: string) => t.replace(/[^一-鿿]/g, "");
  const ca = clean(a);
  const cb = clean(b);
  if (!ca || !cb) return false;
  if (ca.length >= 2 && cb.includes(ca)) return true;
  if (cb.length >= 2 && ca.includes(cb)) return true;
  return false;
}

/**
 * True when two meanings are near-synonyms — close enough that a
 * learner who picks the candidate has not honestly missed the
 * target's meaning, so the candidate may never serve as a
 * different-meaning distractor. This is strictly wider than
 * sharesGlossSegment / meaningDefensible, which only see whole
 * gloss segments standing alone. The case that forced it
 * (2026-12-05): shipment's target gloss is 运送；一批运送的货物，
 * and freight — 货运；货物 v. 运送（货物） — was dealt as the
 * n. 货运 card and marked wrong. Segment equality saw nothing:
 * 货运 ≠ 运送 as segments, and freight's own 运送 hides inside the
 * longer segment 货物 v. 运送（货物）. Two extra signals catch
 * this class:
 *   1. whole-segment containment at the raw-text level — any gloss
 *      segment of either side (Chinese characters only, ≥2 chars)
 *      appearing anywhere inside the other side's text (freight's
 *      text contains shipment's 运送 verbatim);
 *   2. primary-gloss morpheme overlap — the two glosses' first
 *      segments, when both are short compounds (2–4 Chinese
 *      characters), sharing at least half of the shorter one's
 *      characters （运送 vs 货运 / 运输 share the morpheme 运 —
 *      in Chinese, near-synonym compounds are very often built on
 *      one shared morpheme with the other swapped).
 * Over-rejection is safe here: the bank holds thousands of eligible
 * distractors per word, so a candidate lost to this check is simply
 * replaced by an unrelated one; an under-rejected near-synonym is
 * an unfair question.
 */
function isNearSynonymGloss(cand: string, target: string): boolean {
  if (sharesGlossSegment(cand, target)) return true;
  if (meaningDefensible(cand, target)) return true;
  const clean = (t: string) => t.replace(/[^一-鿿]/g, "");
  const candClean = clean(cand);
  const targetClean = clean(target);
  if (!candClean || !targetClean) return false;
  for (const seg of meaningSegments(target)) {
    const s = clean(seg);
    if (s.length >= 2 && candClean.includes(s)) return true;
  }
  for (const seg of meaningSegments(cand)) {
    const s = clean(seg);
    if (s.length >= 2 && targetClean.includes(s)) return true;
  }
  const candPrimary = clean(meaningSegments(cand)[0] ?? cand);
  const targetPrimary = clean(meaningSegments(target)[0] ?? target);
  if (
    candPrimary.length >= 2 &&
    candPrimary.length <= 4 &&
    targetPrimary.length >= 2 &&
    targetPrimary.length <= 4
  ) {
    const candChars = new Set(candPrimary);
    const targetChars = new Set(targetPrimary);
    let shared = 0;
    for (const c of targetChars) {
      if (candChars.has(c)) shared += 1;
    }
    const shorter = Math.min(candChars.size, targetChars.size);
    if (shorter > 0 && shared * 2 >= shorter) return true;
  }
  return false;
}

// Inverted indexes over every bank meaning, so tier-2 near picks can be
// found across the whole book (near-synonyms rarely share a chapter).
const SEG_INDEX: Map<string, PoolBlank[]> = (() => {
  const map = new Map<string, PoolBlank[]>();
  for (const p of GLOBAL_POOL) {
    for (const seg of new Set(meaningSegments(p.mean))) {
      const list = map.get(seg) ?? [];
      list.push(p);
      map.set(seg, list);
    }
  }
  return map;
})();

const GRAM_INDEX: Map<string, PoolBlank[]> = (() => {
  const map = new Map<string, PoolBlank[]>();
  for (const p of GLOBAL_POOL) {
    for (const g of chineseBigrams(p.mean)) {
      const list = map.get(g) ?? [];
      list.push(p);
      map.set(g, list);
    }
  }
  return map;
})();

const CHAR_INDEX: Map<string, PoolBlank[]> = (() => {
  const map = new Map<string, PoolBlank[]>();
  for (const p of GLOBAL_POOL) {
    for (const c of new Set(p.mean.replace(/[^一-鿿]/g, ""))) {
      const list = map.get(c) ?? [];
      list.push(p);
      map.set(c, list);
    }
  }
  return map;
})();

/** Crude derivational stem: strips one common suffix (min stem 4). */
function lemmaStem(word: string): string {
  const w = word.trim().toLowerCase();
  const suffixes = [
    "tion", "sion", "ness", "ity", "ies", "ing", "ers", "er", "or",
    "ist", "ism", "ical", "ic", "al", "ous", "ive", "ed", "es", "s",
    "ly", "y",
  ];
  for (const suf of suffixes) {
    if (w.endsWith(suf) && w.length - suf.length >= 4) {
      return w.slice(0, w.length - suf.length);
    }
  }
  return w;
}

// Word families (react / reaction / reactive …): family members are
// classic confusables and often differ in part of speech, which is
// exactly what tier 2 wants to test.
const FAMILY_INDEX: Map<string, PoolBlank[]> = (() => {
  const map = new Map<string, PoolBlank[]>();
  for (const p of GLOBAL_POOL) {
    const key = lemmaStem(p.lemma);
    const list = map.get(key) ?? [];
    list.push(p);
    map.set(key, list);
  }
  return map;
})();

function meaningChoices(
  sid: string,
  chapter: string,
  subset: string,
  blanks: Blank[],
  vocabLemmas: ReadonlySet<string>,
  opts?: { allowOwnSenses?: boolean[] },
): MeaningOption[][] {
  const chapterPool = CHAPTER_POOL.get(chapter) ?? [];
  return blanks.map((blank, i) => {
    const rand = mulberry32(hashSeed(`${sid}#meaning#${i}`));
    const answerKey = blank.answer.trim().toLowerCase();
    const lemmaKey = blank.lemma.trim().toLowerCase();
    const picked: MeaningOption[] = [];
    const pickedTexts = new Set<string>();
    const tryPick = (text: string, lemma: string, pos: string): boolean => {
      if (picked.length >= 5) return false;
      const t = text.trim();
      if (!t || pickedTexts.has(t)) return false;
      // The hard filter: no distractor may be a near-synonym of
      // the answer — sharing a whole gloss segment is only the
      // narrowest case (see isNearSynonymGloss).
      if (isNearSynonymGloss(t, blank.mean)) return false;
      if (picked.some((p) => meaningsClash(p.text, t))) return false;
      // The learner's blacklist （黑名单）: a distractor that would
      // put both members of a pair into this question — against
      // the answer's gloss or an already-picked distractor — is
      // never dealt.
      if (
        textCompletesBlacklistPair(t, [
          blank.mean,
          ...picked.map((p) => p.text),
        ])
      ) {
        return false;
      }
      picked.push({ text: t, lemma, pos, correct: false });
      pickedTexts.add(t);
      return true;
    };

    // Tier 1: this word's other senses elsewhere in the bank. Skipped
    // for a vocab word whose in-sentence sense was NOT resolved: its
    // other senses might be the sense this sentence actually uses,
    // and offering one as a "wrong" option would punish the right
    // answer (the means = 意思是 case). Blanks always allow it —
    // the book blanked the word for the blank's own sense.
    const otherSenses =
      opts?.allowOwnSenses?.[i] === false
        ? []
        : GLOBAL_POOL.filter(
            (p) =>
              p.lemma.trim().toLowerCase() === lemmaKey &&
              p.mean.trim() !== blank.mean.trim() &&
              !meaningDefensible(p.mean, blank.mean),
          );
    for (const p of shuffled(otherSenses, rand)) {
      if (picked.length >= 2) break;
      tryPick(p.mean, p.lemma, p.pos);
    }

    // Shared candidate screen for tiers 2-3: other words only, never a
    // word that appears in this sentence, never a defensible meaning.
    // Consumed lemmas/meanings are shared across tiers so nothing repeats.
    const seenLemma = new Set<string>([lemmaKey]);
    const seenText = new Set<string>();
    const screenOne = (p: PoolBlank): boolean => {
      const aKey = p.answer.trim().toLowerCase();
      const lKey = p.lemma.trim().toLowerCase();
      if (!aKey || aKey === answerKey || seenLemma.has(lKey)) return false;
      if (vocabLemmas.has(lKey)) return false;
      const mKey = p.mean.trim();
      if (!mKey || seenText.has(mKey)) return false;
      if (meaningDefensible(mKey, blank.mean)) return false;
      seenLemma.add(lKey);
      seenText.add(mKey);
      return true;
    };

    // Tier 2: near meanings from the WHOLE bank (near-synonyms rarely
    // share a chapter). Candidates come from the inverted indexes —
    // entries sharing a gloss segment or a Chinese bigram with the
    // target's meaning, entries sharing at least two single characters,
    // and word-family members — scored by meaning similarity (family
    // members get a bonus), most similar first. The first near pick
    // prefers a different part of speech at near-level similarity, so
    // word class is genuinely tested.
    const nearByLemma = new Map<string, PoolBlank>();
    const addNear = (p: PoolBlank) => {
      const key = p.lemma.trim().toLowerCase();
      if (!nearByLemma.has(key)) nearByLemma.set(key, p);
    };
    for (const seg of new Set(meaningSegments(blank.mean))) {
      for (const p of SEG_INDEX.get(seg) ?? []) addNear(p);
    }
    for (const g of chineseBigrams(blank.mean)) {
      for (const p of GRAM_INDEX.get(g) ?? []) addNear(p);
    }
    const charHits = new Map<PoolBlank, number>();
    for (const c of new Set(blank.mean.replace(/[^一-鿿]/g, ""))) {
      for (const p of CHAR_INDEX.get(c) ?? []) {
        charHits.set(p, (charHits.get(p) ?? 0) + 1);
      }
    }
    for (const [p, hits] of charHits) {
      if (hits >= 2) addNear(p);
    }
    const targetStem = lemmaStem(blank.lemma);
    for (const p of FAMILY_INDEX.get(targetStem) ?? []) addNear(p);
    const scored = [...nearByLemma.values()]
      .filter((p) => screenOne(p))
      .map((p) => ({
        p,
        sim:
          meaningSimilarity(p.mean, blank.mean) +
          (lemmaStem(p.lemma) === targetStem ? 2 : 0),
      }))
      .filter((x) => x.sim >= 3);
    // Seeded shuffle first, then a stable sort by similarity: ties keep
    // the shuffled order, so equally-close picks still vary by sentence.
    const scoredShuffled = shuffled(scored, rand);
    scoredShuffled.sort((a, b) => b.sim - a.sim);
    const nearTarget = 3;
    if (picked.length < nearTarget && scoredShuffled.length > 0) {
      const topSim = (scoredShuffled[0] as (typeof scoredShuffled)[number]).sim;
      const diffPos = scoredShuffled.find(
        (x) => x.p.pos !== blank.pos && x.sim >= Math.max(3, topSim - 3),
      );
      if (diffPos) tryPick(diffPos.p.mean, diffPos.p.lemma, diffPos.p.pos);
    }
    for (const x of scoredShuffled) {
      if (picked.length >= nearTarget) break;
      tryPick(x.p.mean, x.p.lemma, x.p.pos);
    }

    // Tier 3: same semantic field — same subset first, then the rest of
    // the chapter, then same-pos words from the wider bank.
    const chapterCands = chapterPool.filter((p) => screenOne(p));
    const globalCands = GLOBAL_POOL.filter((p) => screenOne(p));
    const fieldOrder = [
      ...shuffled(
        chapterCands.filter((p) => p.subset === subset),
        rand,
      ),
      ...shuffled(
        chapterCands.filter((p) => p.subset !== subset),
        rand,
      ),
      ...shuffled(
        globalCands.filter((p) => p.pos === blank.pos),
        rand,
      ),
      ...shuffled(globalCands, rand),
    ];
    for (const p of fieldOrder) {
      if (picked.length >= 5) break;
      tryPick(p.mean, p.lemma, p.pos);
    }

    const answerOption: MeaningOption = {
      text: blank.mean,
      lemma: blank.lemma,
      pos: blank.pos,
      correct: true,
    };
    return shuffled([answerOption, ...picked], rand);
  });
}

// ---------------------------------------------------------------------------
// Structured meaning cards for 认词 mode — the learner's redesign of
// the 6-way quiz (2026-12-04). Every question is dealt exactly six
// cards in a fixed design:
//   group 1 · the answer (the word's in-sentence meaning under its
//             true word class) plus a trap card carrying the SAME
//             meaning under a DIFFERENT word class, so the word
//             class itself is tested — accident is n. 意外, and the
//             adj. 意外的 card is a trap, not a second answer (the
//             old generator once dealt two noun cards both reading
//             意外 and marked the "wrong" one wrong);
//   group 2 · a second meaning — the word's own other sense when it
//             may be used, else the nearest confusable meaning in
//             the bank — dealt as a pair across two word classes;
//   fillers · two further cards with unrelated meanings.
// The answer is shuffled into a random seat among the six. Every
// card is displayed in one flattened format — word class + ONE
// standard gloss (the meaning's first gloss segment, re-formed for
// the card's word class: 可能性 → 可能的, 意外的 → 意外) — so no
// card betrays itself by length or detail: the old full-gloss
// options carried a "fingerprint" （一千年，千禧年 vs 一千年） the
// learner could pattern-match instead of reading the sentence.
// Everything is plain code, no model: gloss forms are string
// transforms cross-checked against the bank's own gloss segments.
// A group whose meaning cannot be re-formed under another word
// class is replaced by unrelated-meaning fillers, and every dealt
// set is validated before it is served — exactly 6 cards, exactly
// 1 correct, no duplicates, and no second card pairing the answer's
// word class with a gloss that could honestly pass as the answer's
// meaning — regenerating with a fresh seed until a set passes.
// ---------------------------------------------------------------------------

/** One primary word class, normalised for display: "n./v." → "n.",
 *  "n" → "n.", "V" → "v.". Phrase classes keep their shape. */
function normalizeQuizPos(pos: string): string {
  const first = (pos ?? "").trim().toLowerCase().split("/")[0]?.trim() ?? "";
  if (!first) return "";
  return first.endsWith(".") ? first : `${first}.`;
}

/** The one standard gloss a card shows: the meaning's first
 *  segment, cut at an embedded second word-class marker when the
 *  bank printed two classes in one string （摄氏的 n. 摄氏温度 →
 *  摄氏的；甲板 v. 装饰 → 甲板） — 251 of the bank's 3,919 glosses
 *  have that shape, and the tail would otherwise leak onto the
 *  card as a longer, marked "fingerprint" text. */
function standardGloss(mean: string): string {
  const segs = meaningSegments(mean);
  const first = segs[0] ?? mean.trim();
  const embedded = /\s(?:n|v|adj|adv|prep|pron|num|conj|int|aux)\.\s/.exec(
    first,
  );
  if (embedded && embedded.index >= 1) {
    const head = first.slice(0, embedded.index).trim();
    if (head) return head;
  }
  return first;
}

/** The gloss's stem with its own word class's suffix removed:
 *  可能的 (adj.) → 可能, 可能性 (n.) → 可能, 迅速地 (adv.) → 迅速. */
function glossStem(gloss: string, fromPos: string): string {
  const g = gloss.trim();
  if (fromPos === "adj." && g.endsWith("的")) return g.slice(0, -1);
  if (fromPos === "n." && g.endsWith("性")) return g.slice(0, -1);
  if (fromPos === "adv." && g.endsWith("地")) return g.slice(0, -1);
  return g;
}

/**
 * Re-forms a gloss stem under another word class, in the bank's own
 * terse style: adjectives take 的 （意外 → 意外的； a 性-stem drops
 * back to its stem first, 可能 → 可能的）; nouns keep the bare stem
 * unless the bank itself prints a 性 form for it （可能 → 可能性，
 * because 可能性 is a real bank segment; 意外 → 意外， because
 * 意外性 is not); verbs and the rest keep the bare stem.
 */
function glossForPos(stem: string, origGloss: string, toPos: string): string {
  const s = stem.trim();
  if (!s) return "";
  if (toPos === "adj.") return s.endsWith("的") ? s : `${s}的`;
  if (toPos === "n.") {
    if (s.endsWith("性")) return s;
    if (origGloss.trim().endsWith("性")) return `${s}性`;
    return SEG_INDEX.has(`${s}性`) ? `${s}性` : s;
  }
  return s;
}

/** The word class a same-meaning trap card is dealt under. Null
 *  when the meaning cannot honestly change class (construction
 *  glosses like ……的阶段） — the slot then becomes a filler. */
function trapPosFor(pos: string, gloss: string): string | null {
  if (gloss.includes("…")) return null;
  switch (pos) {
    case "n.":
      return "adj.";
    case "adj.":
      return "n.";
    case "v.":
      return "adj.";
    case "adv.":
      return "adj.";
    case "phr. v.":
      return "v.";
    case "phr.":
      return "v.";
    default:
      return null;
  }
}

/** The second word class a group-2 meaning is paired across. */
function pairPosFor(pos: string): string {
  switch (pos) {
    case "n.":
      return "adj.";
    case "adj.":
      return "n.";
    case "v.":
      return "n.";
    case "adv.":
      return "adj.";
    case "phr. v.":
      return "v.";
    case "phr.":
      return "v.";
    default:
      return "adj.";
  }
}

/** A dealt card plus the design group it belongs to (0 = answer +
 *  trap, 1 = the second meaning's pair, 2+ = one group per filler).
 *  The group only matters to validation: the same displayed gloss
 *  may repeat inside one group, across word classes — never across
 *  groups, where it would read as a duplicate. */
interface DealtCard extends MeaningOption {
  group: number;
}

/**
 * Near meanings of other words, most similar first — the legacy
 * tier-2 machinery (inverted gloss indexes + word-family members,
 * scored by gloss similarity with a family bonus), screened by the
 * caller's `screenOne`.
 */
function nearMeaningCandidates(
  blank: Blank,
  screenOne: (p: PoolBlank) => boolean,
  rand: () => number,
): PoolBlank[] {
  const nearByLemma = new Map<string, PoolBlank>();
  const addNear = (p: PoolBlank) => {
    const key = p.lemma.trim().toLowerCase();
    if (!nearByLemma.has(key)) nearByLemma.set(key, p);
  };
  for (const seg of new Set(meaningSegments(blank.mean))) {
    for (const p of SEG_INDEX.get(seg) ?? []) addNear(p);
  }
  for (const g of chineseBigrams(blank.mean)) {
    for (const p of GRAM_INDEX.get(g) ?? []) addNear(p);
  }
  const charHits = new Map<PoolBlank, number>();
  for (const c of new Set(blank.mean.replace(/[^一-鿿]/g, ""))) {
    for (const p of CHAR_INDEX.get(c) ?? []) {
      charHits.set(p, (charHits.get(p) ?? 0) + 1);
    }
  }
  for (const [p, hits] of charHits) {
    if (hits >= 2) addNear(p);
  }
  const targetStem = lemmaStem(blank.lemma);
  for (const p of FAMILY_INDEX.get(targetStem) ?? []) addNear(p);
  const scored = [...nearByLemma.values()]
    .filter((p) => screenOne(p))
    .map((p) => ({
      p,
      sim:
        meaningSimilarity(p.mean, blank.mean) +
        (lemmaStem(p.lemma) === targetStem ? 2 : 0),
    }))
    .filter((x) => x.sim >= 3);
  const scoredShuffled = shuffled(scored, rand);
  scoredShuffled.sort((a, b) => b.sim - a.sim);
  return scoredShuffled.map((x) => x.p);
}

/**
 * Deals one structured card set for one blank. With `designed` the
 * two meaning groups are dealt first and fillers top the set up;
 * without it the set is the answer plus the safest unrelated
 * fillers (the regeneration loop's last resort). Returns null when
 * fewer than 6 cards could be dealt.
 */
function dealStructuredCards(
  sid: string,
  chapterPool: PoolBlank[],
  subset: string,
  blank: Blank,
  index: number,
  vocabLemmas: ReadonlySet<string>,
  allowOwn: boolean,
  attempt: number,
  designed: boolean,
): DealtCard[] | null {
  const rand = mulberry32(
    hashSeed(`${sid}#meaning#${index}#deal${attempt}`),
  );
  const targetPos = normalizeQuizPos(blank.pos);
  const answerText = standardGloss(blank.mean);
  if (!targetPos || !answerText) return null;
  const answerKey = blank.answer.trim().toLowerCase();
  const lemmaKey = blank.lemma.trim().toLowerCase();
  const cards: DealtCard[] = [
    {
      text: answerText,
      lemma: blank.lemma,
      pos: targetPos,
      correct: true,
      group: 0,
    },
  ];
  const usedKeys = new Set<string>([`${targetPos}\n${answerText}`]);
  const textGroup = new Map<string, number>([[answerText, 0]]);

  const addCard = (
    pos: string,
    text: string,
    lemma: string,
    group: number,
    sourceMean?: string,
  ): boolean => {
    const t = text.trim();
    if (!pos || !t || cards.length >= 6) return false;
    const key = `${pos}\n${t}`;
    if (usedKeys.has(key)) return false;
    // A card dealt under the answer's own word class must not carry
    // a gloss that could honestly pass as the answer's meaning —
    // that is the accident failure (two noun cards both reading
    // 意外）. Under any other word class the card is wrong by class
    // alone, which is exactly what the trap group tests.
    if (pos === targetPos) {
      if (meaningDefensible(t, blank.mean)) return false;
      if (sharesGlossSegment(t, blank.mean)) return false;
      if (
        sourceMean !== undefined &&
        (meaningDefensible(sourceMean, blank.mean) ||
          sharesGlossSegment(sourceMean, blank.mean))
      ) {
        return false;
      }
    }
    const owner = textGroup.get(t);
    if (owner !== undefined && owner !== group) return false;
    cards.push({ text: t, lemma, pos, correct: false, group });
    usedKeys.add(key);
    textGroup.set(t, group);
    return true;
  };

  // Group 1's trap: the answer's own meaning under another class.
  if (designed) {
    const trapPos = trapPosFor(targetPos, answerText);
    if (trapPos) {
      const trapText = glossForPos(
        glossStem(answerText, targetPos),
        answerText,
        trapPos,
      );
      if (trapText) addCard(trapPos, trapText, blank.lemma, 0, blank.mean);
    }
  }

  // Candidate screen shared by group 2 and the fillers: other words
  // only, never a word appearing in this sentence, never a meaning
  // that could pass as the target's or shares a whole gloss segment
  // with it. Consumed lemmas/meanings are shared so nothing repeats.
  const seenLemma = new Set<string>([lemmaKey]);
  const seenText = new Set<string>();
  const screenOne = (p: PoolBlank): boolean => {
    const aKey = p.answer.trim().toLowerCase();
    const lKey = p.lemma.trim().toLowerCase();
    if (!aKey || aKey === answerKey || seenLemma.has(lKey)) return false;
    if (vocabLemmas.has(lKey)) return false;
    const mKey = p.mean.trim();
    if (!mKey || seenText.has(mKey)) return false;
    if (meaningDefensible(mKey, blank.mean)) return false;
    if (sharesGlossSegment(mKey, blank.mean)) return false;
    seenLemma.add(lKey);
    seenText.add(mKey);
    return true;
  };

  // Group 2: a second meaning dealt as a pair across two classes.
  // The word's own other sense goes first (when it may be used);
  // otherwise the nearest confusable meaning in the bank anchors
  // the pair. When no pair can be dealt, fillers take the slots.
  if (designed) {
    let anchor: PoolBlank | null = null;
    if (allowOwn) {
      const own = shuffled(
        GLOBAL_POOL.filter(
          (p) =>
            p.lemma.trim().toLowerCase() === lemmaKey &&
            p.mean.trim() !== blank.mean.trim() &&
            !meaningDefensible(p.mean, blank.mean) &&
            !sharesGlossSegment(p.mean, blank.mean),
        ),
        rand,
      );
      anchor = own[0] ?? null;
    }
    if (!anchor) {
      anchor = nearMeaningCandidates(blank, screenOne, rand)[0] ?? null;
    }
    if (anchor) {
      const aPos = normalizeQuizPos(anchor.pos);
      const aText = standardGloss(anchor.mean);
      if (aPos && aText && addCard(aPos, aText, anchor.lemma, 1, anchor.mean)) {
        const pPos = pairPosFor(aPos);
        const pText = glossForPos(glossStem(aText, aPos), aText, pPos);
        if (pText) addCard(pPos, pText, anchor.lemma, 1, anchor.mean);
      }
    }
  }

  // Fillers: unrelated meanings from the same semantic field first
  // (same subset, then the chapter), then the wider bank.
  const chapterCands = chapterPool.filter((p) => screenOne(p));
  const globalCands = GLOBAL_POOL.filter((p) => screenOne(p));
  const fieldOrder = [
    ...shuffled(
      chapterCands.filter((p) => p.subset === subset),
      rand,
    ),
    ...shuffled(
      chapterCands.filter((p) => p.subset !== subset),
      rand,
    ),
    ...shuffled(
      globalCands.filter((p) => normalizeQuizPos(p.pos) === targetPos),
      rand,
    ),
    ...shuffled(globalCands, rand),
  ];
  let fillerGroup = 2;
  for (const p of fieldOrder) {
    if (cards.length >= 6) break;
    const pPos = normalizeQuizPos(p.pos);
    const pText = standardGloss(p.mean);
    if (!pPos || !pText) continue;
    if (addCard(pPos, pText, p.lemma, fillerGroup, p.mean)) {
      fillerGroup += 1;
    }
  }
  return cards.length === 6 ? cards : null;
}

/**
 * The gate every dealt set must pass before it is served: exactly
 * 6 cards, exactly 1 correct, no duplicate card, no displayed gloss
 * repeated across design groups, and no distractor pairing the
 * answer's word class with a gloss that could honestly pass as the
 * answer's meaning (no same-meaning same-class second answer).
 */
function validateDealtCards(cards: DealtCard[], blank: Blank): boolean {
  if (cards.length !== 6) return false;
  if (cards.filter((c) => c.correct).length !== 1) return false;
  const targetPos = normalizeQuizPos(blank.pos);
  const keys = new Set<string>();
  const textGroup = new Map<string, number>();
  for (const c of cards) {
    const key = `${c.pos}\n${c.text}`;
    if (keys.has(key)) return false;
    keys.add(key);
    const g = textGroup.get(c.text);
    if (g !== undefined && g !== c.group) return false;
    textGroup.set(c.text, c.group);
    if (!c.correct && c.pos === targetPos) {
      if (meaningDefensible(c.text, blank.mean)) return false;
      if (sharesGlossSegment(c.text, blank.mean)) return false;
    }
  }
  // The learner's blacklist （黑名单）: both members of a pair in
  // one dealt set — in any two cards, whatever their classes —
  // fails the set, however it was dealt.
  if (optionsViolateBlacklist(cards)) return false;
  return true;
}

/**
 * The 认词-mode meaning quiz: structured card sets (see the design
 * note above), one per blank. A set that fails validation is
 * redealt with a fresh seed until one passes; the last resort is
 * the answer plus unrelated fillers, and beyond that the legacy
 * generator's set — a legal 6-way quiz under the old rules — so a
 * question is never left without its six cards.
 */
function structuredMeaningChoices(
  sid: string,
  chapter: string,
  subset: string,
  blanks: Blank[],
  vocabLemmas: ReadonlySet<string>,
  opts?: { allowOwnSenses?: boolean[] },
): MeaningOption[][] {
  const chapterPool = CHAPTER_POOL.get(chapter) ?? [];
  return blanks.map((blank, i) => {
    const allowOwn = opts?.allowOwnSenses?.[i] !== false;
    const finish = (cards: DealtCard[], attempt: number): MeaningOption[] => {
      const rand = mulberry32(
        hashSeed(`${sid}#meaning#${i}#deal${attempt}`),
      );
      return shuffled(
        cards.map((c) => ({
          text: c.text,
          lemma: c.lemma,
          pos: c.pos,
          correct: c.correct,
        })),
        rand,
      );
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const cards = dealStructuredCards(
        sid,
        chapterPool,
        subset,
        blank,
        i,
        vocabLemmas,
        allowOwn,
        attempt,
        true,
      );
      if (cards && validateDealtCards(cards, blank)) {
        return finish(cards, attempt);
      }
    }
    const safe = dealStructuredCards(
      sid,
      chapterPool,
      subset,
      blank,
      i,
      vocabLemmas,
      allowOwn,
      99,
      false,
    );
    if (safe && validateDealtCards(safe, blank)) return finish(safe, 99);
    return (
      meaningChoices(sid, chapter, subset, [blank], vocabLemmas, opts)[0] ?? [
        {
          text: blank.mean,
          lemma: blank.lemma,
          pos: blank.pos,
          correct: true,
        },
      ]
    );
  });
}

/** Today (or an offset from today) as YYYY-MM-DD in Asia/Shanghai. */
function shanghaiDate(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00+08:00`);
  d.setTime(d.getTime() + days * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

const DEFAULT_DAILY_NEW = 20;

/**
 * Group size for the new-sentence channel: a session hands out at least
 * this many sentences, topping today's plan remainder up with the next
 * never-practised sentences in book order. The daily count is a floor,
 * never a cap — the channel is unlimited.
 */
const BATCH_SIZE = 20;

async function getDailyNewCount(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "daily_new_count"));
  const raw = rows[0]?.value;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 1 && n <= 200 ? n : DEFAULT_DAILY_NEW;
}

// ---------------------------------------------------------------------------
// Resume position: where the learner stopped mid-session (channel,
// mode, the exact sentence on screen, its position in the group),
// saved on every sentence change so reopening the board can offer
// 继续上次 at that very sentence instead of starting cold. Stored as
// JSON in the settings table; an empty sid clears it.
// ---------------------------------------------------------------------------

const RESUME_KEY = "resume_v1";

interface ResumeRecord {
  kind: "new" | "review" | "custom";
  mode: "fill" | "recall";
  /** Which of the two practice entries the session belongs to;
   *  absent in records saved before the entries were split. */
  focus?: "words" | "chunks";
  sid: string;
  sids?: string[];
  position: number;
  total: number;
  title: string;
}

async function readResume(ctx: Ctx): Promise<ResumeRecord | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, RESUME_KEY));
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ResumeRecord>;
    if (
      (parsed.kind === "new" ||
        parsed.kind === "review" ||
        parsed.kind === "custom") &&
      (parsed.mode === "fill" || parsed.mode === "recall") &&
      typeof parsed.sid === "string" &&
      parsed.sid.length > 0 &&
      typeof parsed.position === "number" &&
      typeof parsed.total === "number"
    ) {
      return {
        kind: parsed.kind,
        mode: parsed.mode,
        focus:
          parsed.focus === "chunks" || parsed.focus === "words"
            ? parsed.focus
            : undefined,
        sid: parsed.sid,
        sids: Array.isArray(parsed.sids)
          ? parsed.sids.filter((s): s is string => typeof s === "string")
          : undefined,
        position: parsed.position,
        total: parsed.total,
        title: typeof parsed.title === "string" ? parsed.title : "",
      };
    }
  } catch {
    // A corrupt record is no record.
  }
  return null;
}

/**
 * Writes today's daily_plan rows when they don't exist yet and returns them.
 * New = next never-practised sentences with blanks, in book order.
 * Review = learning sentences whose due date has arrived, most overdue
 * first, then most-wrong first. Idempotent per date.
 */
async function ensureTodayPlan(
  ctx: Ctx,
  date: string,
): Promise<{ newSids: string[]; reviewSids: string[] }> {
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.dailyPlan)
    .where(eq(schema.dailyPlan.date, date));
  const newRow = existing.find((r) => r.kind === "new");
  const reviewRow = existing.find((r) => r.kind === "review");
  if (newRow && reviewRow) {
    return await prunePlanSids(ctx, date, {
      newSids: JSON.parse(newRow.sids) as string[],
      reviewSids: JSON.parse(reviewRow.sids) as string[],
    });
  }

  const statements: BatchItem<"sqlite">[] = [];
  let newSids: string[] = newRow ? (JSON.parse(newRow.sids) as string[]) : [];
  let reviewSids: string[] = reviewRow
    ? (JSON.parse(reviewRow.sids) as string[])
    : [];

  if (!newRow) {
    const limit = await getDailyNewCount(ctx);
    const rows = await db
      .select({ sid: schema.sentences.sid })
      .from(schema.sentences)
      .leftJoin(
        schema.sentenceProgress,
        eq(schema.sentenceProgress.sid, schema.sentences.sid),
      )
      .where(
        and(
          sql`json_array_length(${schema.sentences.blanks}) > 0`,
          sql`${schema.sentenceProgress.sid} IS NULL`,
        ),
      )
      .orderBy(asc(schema.sentences.ord))
      .limit(limit);
    newSids = rows.map((r) => r.sid);
    statements.push(
      db
        .insert(schema.dailyPlan)
        .values({ date, kind: "new", sids: JSON.stringify(newSids) }),
    );
  }

  if (!reviewRow) {
    const rows = await db
      .select({
        sid: schema.sentenceProgress.sid,
        dueDate: schema.sentenceProgress.dueDate,
        wrongBlanks: schema.sentenceProgress.wrongBlanks,
      })
      .from(schema.sentenceProgress)
      .where(
        and(
          eq(schema.sentenceProgress.status, "learning"),
          lte(schema.sentenceProgress.dueDate, date),
        ),
      );
    rows.sort((a, b) => {
      const da = a.dueDate ?? "";
      const dbb = b.dueDate ?? "";
      if (da !== dbb) return da < dbb ? -1 : 1;
      return b.wrongBlanks - a.wrongBlanks;
    });
    reviewSids = rows.map((r) => r.sid);
    statements.push(
      db
        .insert(schema.dailyPlan)
        .values({ date, kind: "review", sids: JSON.stringify(reviewSids) }),
    );
  }

  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return await prunePlanSids(ctx, date, { newSids, reviewSids });
}

/**
 * Drops plan sids whose sentence row no longer exists (e.g. an imported
 * sentence deleted after the morning plan was written) and persists the
 * pruned lists. A dead sid can never be practised or checked, so leaving
 * it in the plan would inflate the remaining counts forever — and, for
 * the review plan, keep the new-sentence channel locked behind a review
 * set that loads as empty.
 */
async function prunePlanSids(
  ctx: Ctx,
  date: string,
  plan: { newSids: string[]; reviewSids: string[] },
): Promise<{ newSids: string[]; reviewSids: string[] }> {
  const all = [...plan.newSids, ...plan.reviewSids];
  if (all.length === 0) return plan;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ sid: schema.sentences.sid })
    .from(schema.sentences)
    .where(inArray(schema.sentences.sid, all));
  const alive = new Set(rows.map((r) => r.sid));
  const newSids = plan.newSids.filter((sid) => alive.has(sid));
  const reviewSids = plan.reviewSids.filter((sid) => alive.has(sid));
  const statements: BatchItem<"sqlite">[] = [];
  if (newSids.length !== plan.newSids.length) {
    statements.push(
      db
        .update(schema.dailyPlan)
        .set({ sids: JSON.stringify(newSids) })
        .where(
          and(
            eq(schema.dailyPlan.date, date),
            eq(schema.dailyPlan.kind, "new"),
          ),
        ),
    );
  }
  if (reviewSids.length !== plan.reviewSids.length) {
    statements.push(
      db
        .update(schema.dailyPlan)
        .set({ sids: JSON.stringify(reviewSids) })
        .where(
          and(
            eq(schema.dailyPlan.date, date),
            eq(schema.dailyPlan.kind, "review"),
          ),
        ),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return { newSids, reviewSids };
}

/**
 * The sids among `sids` that have a first-try attempt recorded
 * today, split by question kind: word attempts (blankIndex ≥ -1 —
 * blanks and vocab meaning quizzes) versus chunk attempts
 * (blankIndex -2). The two practice entries complete
 * independently: a sentence practised in the chunk entry today is
 * NOT done for the word entry, and vice versa.
 */
async function attemptedSidSetsToday(
  ctx: Ctx,
  sids: string[],
  date: string,
): Promise<{ word: Set<string>; chunk: Set<string> }> {
  const word = new Set<string>();
  const chunk = new Set<string>();
  if (sids.length === 0) return { word, chunk };
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      sid: schema.attempts.sid,
      blankIndex: schema.attempts.blankIndex,
    })
    .from(schema.attempts)
    .where(
      and(
        inArray(schema.attempts.sid, sids),
        eq(schema.attempts.planDate, date),
        eq(schema.attempts.firstTry, 1),
      ),
    )
    .groupBy(schema.attempts.sid, schema.attempts.blankIndex);
  for (const r of rows) {
    if (r.blankIndex === -2) chunk.add(r.sid);
    else word.add(r.sid);
  }
  return { word, chunk };
}

/**
 * The sids among `sids` that count as checked today: their
 * progress row says they were seen today. There is ONE practice
 * entry now — a pass asks the sentence's chunk questions and word
 * questions together, in items order — so any recorded pass
 * consumes the sentence for the day, whatever mix of questions it
 * happened to hold (a chunks-only sentence leaves only chunk
 * attempts and is still done; likewise a words-only one). (Before
 * the entries merged, a chunk-only pass deliberately did NOT
 * check a sentence for the word entry; that distinction is gone
 * with the separate entries.)
 */
async function wordCheckedSids(
  ctx: Ctx,
  sids: string[],
  date: string,
): Promise<Set<string>> {
  if (sids.length === 0) return new Set();
  const db = ctx.db<typeof schema>();
  const done = await db
    .select({ sid: schema.sentenceProgress.sid })
    .from(schema.sentenceProgress)
    .where(
      and(
        inArray(schema.sentenceProgress.sid, sids),
        eq(schema.sentenceProgress.lastSeenDate, date),
      ),
    );
  return new Set(done.map((r) => r.sid));
}

/** How many of a plan's sids have NOT been checked today yet —
 *  word-entry semantics (see wordCheckedSids): this drives the
 *  word channels' remaining counts and the review-first lock. */
async function planRemaining(
  ctx: Ctx,
  sids: string[],
  date: string,
): Promise<number> {
  if (sids.length === 0) return 0;
  const checked = await wordCheckedSids(ctx, sids, date);
  return sids.length - checked.size;
}

/**
 * Sentences holding at least one SERVABLE chunk (a stored chunk
 * that passes the content-word floor), among the given candidates
 * — or, with no candidates, across the whole chunk_sets table.
 * Returns the sid set the chunk entry can actually ask about.
 */
async function chunkReadySids(
  ctx: Ctx,
  candidates?: string[],
): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows =
    candidates === undefined
      ? await db
          .select({
            sid: schema.chunkSets.sid,
            chunks: schema.chunkSets.chunks,
          })
          .from(schema.chunkSets)
      : candidates.length === 0
        ? []
        : await db
            .select({
              sid: schema.chunkSets.sid,
              chunks: schema.chunkSets.chunks,
            })
            .from(schema.chunkSets)
            .where(inArray(schema.chunkSets.sid, candidates));
  const ready = new Set<string>();
  for (const r of rows) {
    const servable = parseChunkEntries(r.chunks).some(
      (c) => chunkContentWordCount(c.text) >= 2,
    );
    if (servable) ready.add(r.sid);
  }
  return ready;
}

/** Every sid that has EVER had a first-try chunk attempt — the
 *  chunk entry's new channel serves only sentences whose chunks
 *  were never practised, in plan order first, then book order. */
async function chunkAttemptedEverSids(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ sid: schema.attempts.sid })
    .from(schema.attempts)
    .where(
      and(
        eq(schema.attempts.blankIndex, -2),
        eq(schema.attempts.firstTry, 1),
      ),
    )
    .groupBy(schema.attempts.sid);
  return new Set(rows.map((r) => r.sid));
}

/** All chunk-ready sids (see chunkReadySids) in book order — the
 *  chunk entry's new channel walks this list after today's plan. */
async function chunkReadySidsInBookOrder(ctx: Ctx): Promise<string[]> {
  const ready = await chunkReadySids(ctx);
  if (ready.size === 0) return [];
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ sid: schema.sentences.sid })
    .from(schema.sentences)
    .where(inArray(schema.sentences.sid, [...ready]))
    .orderBy(asc(schema.sentences.ord));
  return rows.map((r) => r.sid);
}

/** The next never-practised sentences in book order, skipping `exclude`. */
async function nextNewSids(
  ctx: Ctx,
  exclude: string[],
  limit: number,
): Promise<string[]> {
  if (limit <= 0) return [];
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ sid: schema.sentences.sid })
    .from(schema.sentences)
    .leftJoin(
      schema.sentenceProgress,
      eq(schema.sentenceProgress.sid, schema.sentences.sid),
    )
    .where(
      and(
        sql`json_array_length(${schema.sentences.blanks}) > 0`,
        sql`${schema.sentenceProgress.sid} IS NULL`,
      ),
    )
    .orderBy(asc(schema.sentences.ord))
    .limit(limit + exclude.length);
  const skip = new Set(exclude);
  return rows
    .map((r) => r.sid)
    .filter((sid) => !skip.has(sid))
    .slice(0, limit);
}

/**
 * Core-entry resolution for one sentence under a soft deadline. A
 * first-time resolution goes through the free dictionary APIs and,
 * for words both miss, a model lookup — a single such word measured
 * at ~19s, and a sentence can need several in sequence. Without a
 * bound, one slow word holds the whole session hostage: the external
 * -sentence group (84 sentences in one request) sat on 正在准备这一
 * 组句子… for over a minute in the browser and never finished on
 * the phone at all. When the deadline wins, the sentence loads with
 * its cache-only core entries (that one word simply isn't quizzed
 * this time); the abandoned resolution keeps running in the
 * background and its cache write still lands, so the word is
 * instant — and asked — on the next load.
 */
const CORE_RESOLVE_DEADLINE_MS = 10_000;

async function loadCoreEntriesBounded(
  ctx: Ctx,
  row: SentenceRow,
  lookups: ReadonlyMap<string, VocabEntry>,
): Promise<VocabEntry[]> {
  if (row.chapter !== EXT_CHAPTER) return [];
  const full = loadCoreEntries(ctx, row, { resolveMissing: true, lookups });
  // The race may abandon `full`; never let its rejection go unhandled.
  full.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CORE_RESOLVE_DEADLINE_MS);
  });
  const raced = await Promise.race([full, deadline]);
  if (timer) clearTimeout(timer);
  if (raced) return raced;
  return await loadCoreEntries(ctx, row, { resolveMissing: false, lookups });
}

/**
 * The 认词去重上限 set: every lemma + in-sentence meaning that has
 * already been answered correctly on the first try RECALL_CAP_CORRECT
 * times (the first correct answer plus the 2 further appearances the
 * learner allows). Attempts don't store the meaning they asked, so
 * each historical first-try correct attempt is re-attributed to the
 * meaning its own sentence asks for it — the blank's own gloss for
 * blank attempts (blankIndex ≥ 0, resolved through toSentence so
 * sense resolutions and blank filtering line up with what the
 * session actually asked), the sentence's vocab entry for meaning
 * quizzes (blankIndex −1). Attempts don't store the practice mode
 * either, so correct answers from either mode count toward the cap;
 * what the cap governs is only which questions RECALL mode asks.
 * Wrong answers are never counted here — they keep the word in the
 * wrong-word book and the review ladder, untouched.
 */
async function loadRecallCappedKeys(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const capped = new Set<string>();
  const rows = await db
    .select()
    .from(schema.attempts)
    .where(
      and(eq(schema.attempts.firstTry, 1), eq(schema.attempts.correct, 1)),
    );
  if (rows.length === 0) return capped;
  const sids = [...new Set(rows.map((r) => r.sid))];
  const srows = await db
    .select()
    .from(schema.sentences)
    .where(inArray(schema.sentences.sid, sids));
  if (srows.length === 0) return capped;
  const markedRows = await loadMarkedRows(ctx);
  const lookups = await loadLookupCache(ctx);
  // Corrections change a word's in-sentence meaning, and the cap
  // key IS lemma + meaning — derive with them so a corrected word
  // is capped under the same key serving will use.
  const correctionsBySid = await loadAllCorrections(ctx);
  const bySid = new Map<string, ReturnType<typeof toSentence>>();
  for (const sr of srows) {
    const core =
      sr.chapter === EXT_CHAPTER
        ? await loadCoreEntries(ctx, sr, {
            resolveMissing: false,
            lookups,
          })
        : undefined;
    bySid.set(
      sr.sid,
      toSentence(sr, markedRows, core, undefined, false, {
        corrections: correctionsBySid.get(sr.sid),
      }),
    );
  }
  const counts = new Map<string, number>();
  for (const a of rows) {
    const s = bySid.get(a.sid);
    if (!s) continue;
    // Chunk attempts (blankIndex -2) are not word questions: a
    // chunk's text can coincide with a phrase lemma, but its
    // correct answers must never count toward a WORD's cap.
    if (a.blankIndex === -2) continue;
    let mean: string | undefined;
    if (a.blankIndex >= 0) {
      mean = s.blanks[a.blankIndex]?.mean;
    } else {
      const key = a.lemma.trim().toLowerCase();
      mean =
        s.vocab.find(
          (v) => !v.blanked && v.lemma.trim().toLowerCase() === key,
        )?.mean ??
        s.vocab.find((v) => v.lemma.trim().toLowerCase() === key)?.mean;
    }
    if (!mean) continue;
    const k = recallCapKey(a.lemma, mean);
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    if (n >= RECALL_CAP_CORRECT) capped.add(k);
  }
  return capped;
}

async function loadSentences(
  ctx: Ctx,
  sids: string[],
  markedRows?: MarkedRow[],
  recallMode = false,
): Promise<ReturnType<typeof toSentence>[]> {
  if (sids.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.sentences)
    .where(inArray(schema.sentences.sid, sids));
  const bySid = new Map(rows.map((r) => [r.sid, r]));
  // Core-word entries for imported sentences are resolved here,
  // where ctx is available (toSentence itself stays pure): the
  // bundled dictionary, or an in-context lookup for a core word no
  // word list glosses (description). Resolutions run per sentence
  // in parallel and are cached in word_lookups, so a word costs one
  // lookup the first time it is ever needed.
  const lookups = await loadLookupCache(ctx);
  const coreBySid = new Map<string, VocabEntry[]>();
  await Promise.all(
    rows.map(async (row) => {
      coreBySid.set(row.sid, await loadCoreEntriesBounded(ctx, row, lookups));
    }),
  );
  // 认词去重上限： computed once per session load, and applied only
  // to sentences that will be practised as recognition — the whole
  // session in recall mode, plus external sentences in any session
  // (they always render the recall card). Fill-mode sentences get no
  // cap set, so their questions are exactly as before.
  const needsCap =
    recallMode || rows.some((r) => r.chapter === EXT_CHAPTER);
  const cappedKeys = needsCap ? await loadRecallCappedKeys(ctx) : null;
  // The learner's lists ride into derivation: his blacklist
  // refreshes the picker cache, his corrections override glosses
  // per sentence, his whitelist words are always asked.
  await loadBlacklistPairs(ctx);
  const correctionsBySid = await loadAllCorrections(ctx);
  const whitelist = await loadWhitelistItems(ctx);
  const sentences = sids.flatMap((sid) => {
    const row = bySid.get(sid);
    if (!row) return [];
    const capApplies =
      cappedKeys !== null && (recallMode || row.chapter === EXT_CHAPTER);
    // The structured 6-card design applies to exactly the sentences
    // that will be practised as recognition — the same set the cap
    // governs. Fill-mode sentences keep the legacy meaning quizzes.
    const structuredQuiz = recallMode || row.chapter === EXT_CHAPTER;
    return [
      toSentence(
        row,
        markedRows,
        coreBySid.get(row.sid),
        capApplies ? cappedKeys : undefined,
        structuredQuiz,
        sentenceListsFor(correctionsBySid, whitelist, row.sid),
      ),
    ];
  });
  // Attach the learner's own notes: word notes follow the word (keyed
  // by lemma), so a sentence carries the notes of exactly the words
  // it contains; the sentence note is keyed by sid.
  if (sentences.length > 0) {
    const wordNoteRows = await db.select().from(schema.wordNotes);
    const noteByLemma = new Map(
      wordNoteRows.map((r) => [r.lemma.trim().toLowerCase(), r.note]),
    );
    const sentenceNoteRows = await db
      .select()
      .from(schema.sentenceNotes)
      .where(
        inArray(
          schema.sentenceNotes.sid,
          sentences.map((s) => s.sid),
        ),
      );
    const noteBySid = new Map(sentenceNoteRows.map((r) => [r.sid, r.note]));
    for (const s of sentences) {
      const lemmas = new Set<string>([
        ...s.vocab.map((v) => v.lemma.trim().toLowerCase()),
        ...s.blanks.map((b) => b.lemma.trim().toLowerCase()),
      ]);
      const notes: Record<string, string> = {};
      for (const lemma of lemmas) {
        const note = noteByLemma.get(lemma);
        if (note) notes[lemma] = note;
      }
      s.wordNotes = notes;
      s.sentenceNote = noteBySid.get(s.sid) ?? null;
    }
  }
  // Spark-model cards, when a prepared set exists for the sentence,
  // replace the rule-generated recognition cards quiz by quiz. A
  // quiz the model set doesn't cover keeps its rule cards, so a
  // session never waits on generation.
  await overlayModelCards(ctx, sentences, recallMode);
  // Chunk recognition （语块）: ONE unified entry — a sentence's
  // chunk quizzes are attached TOGETHER with its word quizzes and
  // asked in one pass, in items order. The coverage dedupe still
  // applies: a word that appears inside a chunk is not quizzed as
  // a single word, whatever its source （真经 blank, in-sentence
  // word, marked word) — recognition-mode blank questions covered
  // by a chunk join recallSkipBlanks (the same not-asked channel
  // the repetition cap uses); fill-mode blank boxes follow the
  // book exactly and are untouched. A sentence whose chunks are
  // not generated yet — or whose segmentation failed — simply
  // carries no chunk coverage and is served with all its words.
  await attachChunkQuizzes(
    ctx,
    sentences,
    recallMode,
    whitelist.filter((w) => w.kind === "chunk"),
  );
  // Sentences without a chunk row can still carry the stored
  // items order on their card row (the two stores mirror it).
  const missingOrder = sentences.filter((s) => s.itemOrder.length === 0);
  if (missingOrder.length > 0) {
    const cardRows = await db
      .select({
        sid: schema.cardSets.sid,
        itemOrder: schema.cardSets.itemOrder,
      })
      .from(schema.cardSets)
      .where(
        inArray(
          schema.cardSets.sid,
          missingOrder.map((s) => s.sid),
        ),
      );
    const orderBySid = new Map(cardRows.map((r) => [r.sid, r.itemOrder]));
    for (const s of missingOrder) {
      const raw = orderBySid.get(s.sid);
      if (!raw) continue;
      try {
        const order = JSON.parse(raw) as unknown;
        if (Array.isArray(order)) {
          s.itemOrder = order.filter(
            (x): x is string => typeof x === "string",
          );
        }
      } catch {
        // Corrupt order: position order takes over.
      }
    }
  }
  return sentences;
}

// ---------------------------------------------------------------------------
// Spark-model recognition cards （星火认词卡）
//
// Recognition mode's 6-way meaning quizzes are generated by the
// iFlytek Spark model (spark-x2.6, the user's own connection — the
// API key never appears in this artifact; calls go out through the
// connector helper, which draws the key from the user's vault) and
// prepared AHEAD of practice by a background generator task, so the
// learner never waits on the model (~45s per quiz). Scheduling is
// plain code, the model only writes cards — the generator is a CPU
// with three queues:
//
//   review pool · today's due review sentences, prepared first,
//                 target 10 ready sentences. Practice can start
//                 with 1-2 ready; the rest generate while he answers.
//   new + ext   · prepared only once the review pool is full (or
//                 no review sentences remain), target 5 ready
//                 combined, in new-channel order (external first).
//
// Prepared sets live in card_sets, one row per sentence, and are
// discarded PER POOL, PER BATCH: a batch's rows are deleted only
// when every sentence of that batch has been answered; another
// pool's cards are never touched by one pool finishing. A sentence
// practised again later is regenerated from scratch (fresh answer
// positions), never re-served its old cards.
//
// Every model set passes code validation before it is stored (see
// validateSparkCards): the model writes only the 5 distractors —
// the answer card is built by code from the word's known
// in-sentence gloss, so it can never be misplaced or misworded —
// and the combined set is checked in two steps (no distractor may
// be or near-duplicate the answer under its word class, no
// blacklisted pair; then structure: 5 labeled distractors, A/B
// groups present, no duplicates, at most two cards per meaning
// and only across different word classes, at least one distractor
// the same length as the answer), then shuffled by code. A set
// that fails is regenerated once; a second failure drops the
// quiz, and serving falls back to the rule-generated cards for
// it — the learner is never left waiting or cardless.
// Fill mode is untouched: it never reads card_sets.
// ---------------------------------------------------------------------------

interface CardQuizPlan {
  key: string;
  word: string;
  lemma: string;
  pos: string;
  mean: string;
  tries: number;
}

const CARDGEN_REVIEW_TARGET = 10;
const CARDGEN_NEWEXT_TARGET = 5;
const CARDGEN_MAX_SENTENCES_PER_TASK = 3;
const CARDGEN_MAX_QUIZZES_PER_TASK = 20;
const CARDGEN_SPAWN_COOLDOWN_MS = 45 * 60_000;
const CARDGEN_CAPCACHE_TTL_MS = 15 * 60_000;
const CARDGEN_SETTING_SPAWN = "cardgen_spawn_v1";
const CARDGEN_SETTING_BACKOFF = "cardgen_backoff_v1";
const CARDGEN_SETTING_CAPCACHE = "cardgen_capcache_v1";
// Meaning-authority backfill state: the sids whose stored card
// sets have been examined by queueMeaningBackfill (clean, or
// queued for regeneration). A sid lands here exactly once — a
// set generated under the new rules is never queued again, even
// when the model's answer happens to equal the bank gloss.
const CARDGEN_SETTING_BACKFILL = "cardgen_meaning_backfill_v1";
// How many old sentences one scheduler pass may queue for
// regeneration: the backfill is a slow background drip, never a
// bulk rerun (the learner's ruling, 2026-12-05).
const BACKFILL_PER_TICK = 2;

async function getSettingValue(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key));
  return rows[0]?.value ?? null;
}

async function setSettingValue(
  ctx: Ctx,
  key: string,
  value: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value },
    });
}

/** The quizzes a sentence's recognition mode asks, as generation
 *  plans: every asked blank (cap-skipped blanks excluded — they are
 *  not asked) plus every vocab meaning quiz. The model only writes
 *  content (its first line flags the correct answer); the answer's
 *  seat is decided by code shuffling the validated set at save
 *  time, so position randomness never depends on the model. */
function planQuizzesFor(
  sentence: ReturnType<typeof toSentence>,
): CardQuizPlan[] {
  const out: CardQuizPlan[] = [];
  const seen = new Set<string>();
  const push = (p: Omit<CardQuizPlan, "tries">) => {
    if (seen.has(p.key)) return;
    seen.add(p.key);
    out.push({
      ...p,
      tries: 0,
    });
  };
  sentence.blanks.forEach((b, i) => {
    if (sentence.recallSkipBlanks.includes(i)) return;
    push({
      key: `b:${i}`,
      word: b.answer,
      lemma: b.lemma,
      pos: b.pos,
      mean: b.mean,
    });
  });
  for (const q of sentence.vocabQuizzes) {
    push({
      key: `v:${q.lemma.trim().toLowerCase()}`,
      word: q.surface,
      lemma: q.lemma,
      pos: q.pos,
      mean: q.mean,
    });
  }
  return out;
}

function parseCardPlan(raw: string): CardQuizPlan[] {
  try {
    const parsed = JSON.parse(raw) as Array<Partial<CardQuizPlan>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((p) =>
      typeof p.key === "string" &&
      typeof p.word === "string" &&
      typeof p.lemma === "string" &&
      typeof p.mean === "string"
        ? [
            {
              key: p.key,
              word: p.word,
              lemma: p.lemma,
              pos: typeof p.pos === "string" ? p.pos : "",
              mean: p.mean,
              tries: typeof p.tries === "number" ? p.tries : 0,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

/** Parses a stored cards JSON into quiz key -> validated options.
 *  A stored set is re-checked on the way out (6 cards, exactly one
 *  correct) so a corrupt row can never reach the page. */
function parseStoredCards(
  raw: string,
): Map<string, MeaningOption[]> {
  const out = new Map<string, MeaningOption[]>();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return out;
    for (const [k, v] of Object.entries(parsed)) {
      const r = z.array(meaningOptionSchema).safeParse(v);
      if (
        r.success &&
        r.data.length === 6 &&
        r.data.filter((o) => o.correct).length === 1
      ) {
        out.set(k, r.data);
      }
    }
  } catch {
    // A corrupt cards payload is no cards.
  }
  return out;
}

/**
 * Overlays prepared Spark cards onto session sentences, quiz by
 * quiz, for exactly the sentences that will be practised as
 * recognition (the whole session in recall mode, plus external
 * sentences in any session). Quizzes without a stored model set
 * keep the rule-generated cards computed by toSentence.
 */
async function overlayModelCards(
  ctx: Ctx,
  sentences: ReturnType<typeof toSentence>[],
  recallMode: boolean,
): Promise<void> {
  const targets = sentences.filter(
    (s) => recallMode || s.chapter === EXT_CHAPTER,
  );
  if (targets.length === 0) return;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.cardSets)
    .where(
      and(
        inArray(
          schema.cardSets.sid,
          targets.map((s) => s.sid),
        ),
        eq(schema.cardSets.status, "ready"),
        eq(schema.cardSets.done, 0),
      ),
    );
  if (rows.length === 0) return;
  const bySid = new Map<string, Map<string, MeaningOption[]>>();
  for (const r of rows) {
    const m = parseStoredCards(r.cards);
    if (m.size > 0) bySid.set(r.sid, m);
  }
  for (const s of targets) {
    const m = bySid.get(s.sid);
    if (!m) continue;
    // A stored set that violates the learner's blacklist （黑名单）
    // — a pair he may have added after the set was stored — is
    // never served; the quiz keeps its rule-generated cards. The
    // substring rule （子串规则） gates serving the same way: a
    // set stored before it existed, holding a distractor that is
    // part of the answer's meaning, is never served either.
    s.meaningChoices = s.meaningChoices.map((opts, i) => {
      const cards = m.get(`b:${i}`);
      return cards &&
        !optionsViolateBlacklist(cards) &&
        !optionsViolateSubstring(cards)
        ? cards
        : opts;
    });
    for (const q of s.vocabQuizzes) {
      const cards = m.get(`v:${q.lemma.trim().toLowerCase()}`);
      if (
        cards &&
        !optionsViolateBlacklist(cards) &&
        !optionsViolateSubstring(cards)
      ) {
        q.choices = cards;
      }
    }
  }
}

/** The same overlay for one on-demand quiz (getWordQuiz). */
async function overlayQuizCards(
  ctx: Ctx,
  sid: string,
  quiz: VocabQuiz,
): Promise<VocabQuiz> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.cardSets)
    .where(
      and(
        eq(schema.cardSets.sid, sid),
        eq(schema.cardSets.status, "ready"),
        eq(schema.cardSets.done, 0),
      ),
    );
  const row = rows[0];
  if (!row) return quiz;
  const cards = parseStoredCards(row.cards).get(
    `v:${quiz.lemma.trim().toLowerCase()}`,
  );
  return cards &&
    !optionsViolateBlacklist(cards) &&
    !optionsViolateSubstring(cards)
    ? { ...quiz, choices: cards }
    : quiz;
}

// ---------------------------------------------------------------------------
// Spark output validation (code, never the model): a returned set is
// stored only when every rule passes.
// ---------------------------------------------------------------------------

const SPARK_POS_SET: ReadonlySet<string> = new Set([
  "n.",
  "v.",
  "adj.",
  "adv.",
  "phr.",
  "phr. v.",
]);

/** One model output line, "n. 沼泽" -> { pos: "n.", text: "沼泽" }. */
function parseSparkLine(line: string): { pos: string; text: string } | null {
  const m = /^((?:phr\.\s*)?[a-z]+\.)\s*(.+)$/i.exec(line.trim());
  if (!m) return null;
  const pos = normalizeQuizPos((m[1] ?? "").replace(/\s+/g, " ").trim());
  if (!SPARK_POS_SET.has(pos)) return null;
  const text = (m[2] ?? "")
    .trim()
    .replace(/[。；;，,\s]+$/u, "")
    .trim();
  if (!text) return null;
  const cn = text.replace(/[^一-鿿]/g, "");
  if (cn.length < 1 || cn.length > 16) return null;
  return { pos, text };
}

function chineseCharLen(t: string): number {
  return t.replace(/[^一-鿿]/g, "").length;
}

/** A gloss's loose form: each segment with one trailing 的/性/地
 *  stripped （潮湿的 → 潮湿， 可能性 → 可能， 迅速地 → 迅速）. The
 *  model writes card-style glosses under the card's word class,
 *  while the bank's stored gloss may carry the bare stem (wet =
 *  湿；潮湿；有雨的 vs the model's adj. 潮湿的） — the answer check
 *  compares loose forms as well as raw ones, so a correct card is
 *  never rejected over its class suffix. */
function glossLooseForm(t: string): string {
  return meaningSegments(t)
    .map((s) => s.replace(/(的|性|地)$/u, ""))
    .filter((s) => s.length > 0)
    .join("；");
}

/**
 * Validates one quiz's five model distractor lines against its
 * plan (prompt v4: the model never writes the answer — code knows
 * it from the board's data and passes it in; the model returns
 * only 5 distractors with A/B/C group labels). Returns the
 * servable options — the code-built answer card plus the five
 * validated distractors, SHUFFLED BY CODE with the correct flag on
 * the answer only, so the answer's seat is code-random — or null
 * when the set breaks any rule. Validation runs in the two steps
 * the learner specified:
 *  - step 1 (answer safety): no distractor may BE the answer
 *    (same word class and same meaning as the known gloss), no
 *    distractor under the answer's word class may be a
 *    near-synonym of the answer gloss, and no blacklisted
 *    confusion pair （货运/运送， the one pair proven in testing)
 *    may appear together under one word class anywhere in the set;
 *  - step 2 (structure): exactly 5 parseable distractor lines
 *    with group labels present (A 组 at least 1 card, B 组 at
 *    least 2); no duplicated card, no duplicated gloss; meanings
 *    cluster by sameness (defensible or a shared whole segment),
 *    the answer counted in — a cluster holds at most 2 cards and
 *    never twice under the same word class （同义同词性）, so the
 *    answer's meaning may recur only as its different-class A
 *    partner; cards in different clusters must not be
 *    near-synonyms of each other UNDER THE SAME word class — a
 *    near meaning under a different class （本质 n. beside 根本
 *    adj.) is separable by class alone and is the designed trap,
 *    so it is allowed; at least one distractor's gloss is exactly
 *    as long (in Chinese characters) as the answer's, so length
 *    can't betray the answer.
 */
const SPARK_BLACKLIST_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["货运", "运送"],
];

// ---------------------------------------------------------------------------
// 黑名单 (the learner's blacklist): pairs of Chinese gloss words
// that must never appear together in one question's 6 options —
// their meanings are too close to tell apart, so a question
// holding both has no fair answer. The pairs live in the
// blacklist_pairs table (his own list, editable from the board);
// SPARK_BLACKLIST_PAIRS above is only the seed. The sync pickers
// and validators read this module cache; every async path that
// builds, validates, stores or serves options refreshes it first
// through loadBlacklistPairs. Co-occurrence is judged by gloss
// segment (meaningSegments), the same unit the validators have
// always used for the seed pair: an option "contains" a member
// when one of its gloss segments IS the member.
// ---------------------------------------------------------------------------

let blacklistPairCache: ReadonlyArray<readonly [string, string]> =
  SPARK_BLACKLIST_PAIRS;

function currentBlacklistPairs(): ReadonlyArray<readonly [string, string]> {
  return blacklistPairCache;
}

/** True when a set of options holds both members of any blacklist
 *  pair in two DIFFERENT options. (One gloss that itself contains
 *  both words as segments — a bank gloss like "货运；运送" — does
 *  not violate on its own: the unfairness the pair guards against
 *  is two options the learner must tell apart.) */
/** The matchable forms of one gloss text or pair member: its
 *  meaning segments, each also in its bare form with a trailing
 *  的/地/得 stripped （稀有的 → 稀有） — pair members are typed as
 *  bare words, while adjectival glosses in options carry the 的. */
function glossForms(text: string): Set<string> {
  const out = new Set<string>();
  for (const s of meaningSegments(text)) {
    out.add(s);
    if (s.length >= 3 && /[的地得]$/.test(s)) out.add(s.slice(0, -1));
  }
  return out;
}

function optionsViolateBlacklist(
  options: ReadonlyArray<{ text: string }>,
): boolean {
  const pairs = currentBlacklistPairs();
  if (pairs.length === 0 || options.length < 2) return false;
  const segSets = options.map((o) => glossForms(o.text));
  for (const [x, y] of pairs) {
    const xForms = glossForms(x);
    const yForms = glossForms(y);
    const xIdx = new Set<number>();
    const yIdx = new Set<number>();
    segSets.forEach((s, i) => {
      for (const f of xForms) if (s.has(f)) xIdx.add(i);
      for (const f of yForms) if (s.has(f)) yIdx.add(i);
    });
    if (xIdx.size === 0 || yIdx.size === 0) continue;
    let cross = false;
    for (const i of xIdx) {
      for (const j of yIdx) {
        if (i !== j) cross = true;
      }
    }
    if (cross) return true;
  }
  return false;
}

/** True when an option set holds a distractor whose Chinese
 *  text substring-clashes with the correct option's (see
 *  glossSubstringClash) — the serve-time twin of the save-time
 *  substring checks: a set stored before the rule existed is
 *  never served either; the quiz keeps its rule-generated cards
 *  (whose picker already rejects every such candidate through
 *  isNearSynonymGloss). */
function optionsViolateSubstring(
  options: ReadonlyArray<{ text: string; correct?: boolean }>,
): boolean {
  const answer = options.find((o) => o.correct);
  if (!answer) return false;
  return options.some(
    (o) => o !== answer && glossSubstringClash(o.text, answer.text),
  );
}

/** True when adding `text` to a question whose standing texts are
 *  `others` (the answer plus the distractors already picked) would
 *  complete a blacklist pair. Used by the rule-generated pickers,
 *  which choose distractors one at a time. */
function textCompletesBlacklistPair(
  text: string,
  others: ReadonlyArray<string>,
): boolean {
  const pairs = currentBlacklistPairs();
  if (pairs.length === 0) return false;
  const mine = glossForms(text);
  if (mine.size === 0) return false;
  const otherSegs = new Set<string>();
  for (const o of others) {
    for (const s of glossForms(o)) otherSegs.add(s);
  }
  const hits = (forms: Set<string>, set: Set<string>): boolean => {
    for (const f of forms) if (set.has(f)) return true;
    return false;
  };
  for (const [x, y] of pairs) {
    if (hits(glossForms(x), mine) && hits(glossForms(y), otherSegs)) {
      return true;
    }
    if (hits(glossForms(y), mine) && hits(glossForms(x), otherSegs)) {
      return true;
    }
  }
  return false;
}

function validateSparkCards(
  lines: string[],
  quiz: CardQuizPlan,
): MeaningOption[] | null {
  const cleaned = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (cleaned.length !== 5) return null;
  const distractors: Array<{ pos: string; text: string }> = [];
  let groupA = 0;
  let groupB = 0;
  for (const line of cleaned) {
    const m = /^([ABC])\s*组\s*[:：]\s*(.+)$/.exec(line);
    if (!m) return null;
    if (m[1] === "A") groupA += 1;
    if (m[1] === "B") groupB += 1;
    const parsed = parseSparkLine(m[2] ?? "");
    if (!parsed) return null;
    distractors.push(parsed);
  }
  if (groupA < 1 || groupB < 2) return null;
  // The answer card is built by code from the known gloss — the
  // model never writes it, so it can never be misplaced or
  // misworded.
  const isPhrase = quiz.lemma.includes(" ");
  const knownPos = normalizeQuizPos(quiz.pos);
  const answer = {
    pos:
      knownPos === "n." ||
      knownPos === "v." ||
      knownPos === "adj." ||
      knownPos === "adv." ||
      knownPos === "phr." ||
      knownPos === "phr. v."
        ? knownPos
        : isPhrase
          ? "phr."
          : "n.",
    text: quiz.mean,
  };
  const opts = [answer, ...distractors];
  const cardKeys = new Set<string>();
  const texts = new Set<string>();
  for (const o of opts) {
    const ck = `${o.pos}\n${o.text}`;
    if (cardKeys.has(ck) || texts.has(o.text)) return null;
    cardKeys.add(ck);
    texts.add(o.text);
  }
  // Step 1 (answer safety): no distractor may be the answer
  // itself (same word class, same meaning — sameness judged by
  // defensibility, a shared whole segment, or equal loose forms),
  // and none under the answer's word class may be a near-synonym
  // of the answer gloss.
  const sameMeaning = (a: string, b: string): boolean =>
    meaningDefensible(a, b) || sharesGlossSegment(a, b);
  const looseMean = glossLooseForm(quiz.mean);
  for (const o of distractors) {
    if (o.pos !== answer.pos) continue;
    if (sameMeaning(o.text, quiz.mean)) return null;
    if (
      looseMean.length >= 2 &&
      glossLooseForm(o.text) === looseMean
    ) {
      return null;
    }
    if (isNearSynonymGloss(o.text, quiz.mean)) return null;
  }
  // The substring rule （子串规则）: under EVERY word class, a
  // distractor whose Chinese text is a substring of the answer's
  // meaning — or contains it — is a
  // reject (the focus-on case: 「v. 专注于」 dealt against the
  // answer 「phr. v. 专注于，集中于」).
  for (const o of distractors) {
    if (glossSubstringClash(o.text, quiz.mean)) return null;
  }
  // Blacklisted confusion pairs: the two members of a pair must
  // never appear together in one question's options (answer
  // included, any word class) — the learner's absolute rule,
  // enforced through the shared matcher.
  if (optionsViolateBlacklist(opts)) return null;
  // Meaning clusters: same meaning = defensible either way or a
  // shared whole gloss segment.
  const parent = opts.map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    for (let guard = 0; guard < 12; guard += 1) {
      const next = parent[root];
      if (next === undefined || next === root) return root;
      root = next;
    }
    return root;
  };
  for (let i = 0; i < opts.length; i += 1) {
    for (let j = i + 1; j < opts.length; j += 1) {
      const a = opts[i];
      const b = opts[j];
      if (a && b && sameMeaning(a.text, b.text)) {
        const ri = find(i);
        const rj = find(j);
        if (ri !== rj) parent[ri] = rj;
      }
    }
  }
  const clusters = new Map<number, number[]>();
  for (let i = 0; i < opts.length; i += 1) {
    const r = find(i);
    const list = clusters.get(r) ?? [];
    list.push(i);
    clusters.set(r, list);
  }
  for (const list of clusters.values()) {
    if (list.length > 2) return null;
    const poss = new Set(list.map((i) => opts[i]?.pos));
    if (poss.size !== list.length) return null;
  }
  // Different meanings must be clearly different — under the
  // SAME word class. A near-synonym pair is only confusable when
  // the word class can't separate it （货运 vs 运送， both n.);
  // the same near meaning under a different class (answer
  // adj. 根本 vs distractor n. 本质） is told apart by the class
  // alone and is exactly the same-meaning different-class trap
  // design — allowed.
  for (let i = 0; i < opts.length; i += 1) {
    for (let j = i + 1; j < opts.length; j += 1) {
      if (find(i) === find(j)) continue;
      const a = opts[i];
      const b = opts[j];
      if (a && b && a.pos === b.pos && isNearSynonymGloss(a.text, b.text)) {
        return null;
      }
    }
  }
  // Length fingerprint: at least one distractor exactly as long as
  // the answer's gloss.
  const answerLen = chineseCharLen(answer.text);
  if (!distractors.some((o) => chineseCharLen(o.text) === answerLen)) {
    return null;
  }
  // Code owns placement: shuffle the six validated cards so the
  // answer's seat is random by construction, never by the model.
  const shuffled: MeaningOption[] = opts.map((o, i) => ({
    text: o.text,
    lemma: i === 0 ? quiz.lemma : "",
    pos: o.pos,
    correct: i === 0,
  }));
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a && b) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
}

// ---------------------------------------------------------------------------
// Prompt v4 (Jay 版， 2026-12-05 定稿） — ONE prompt for both words and
// chunks. It replaces the word prompt above (the A/B/C-group design)
// and the chunk prompt v1 further below: both proved over-fitted —
// the model followed the complex rules literally and produced worse
// cards than its own judgement. The v4 prompt is deliberately
// simple: the model finds the sentence's IELTS chunks AND words
// itself (a word inside a chunk is not repeated as a word), writes
// each item's correct meaning and 5 clearly-different confusable
// distractors, and answers with ONE JSON object — chunks may be an
// empty array and words may be an empty array when the sentence
// holds nothing at IELTS difficulty. Per sentence the generator
// task runs this prompt 10 times in parallel (spark-x2.6,
// reasoning_effort high, temperature 0.3, no max_tokens — the
// shared caller script below) and saveV4Consensus stores only
// the consensus winner (see the consensus section further below),
// which fills BOTH stores: words land in card_sets (matched to
// the sentence's planned quizzes), chunks land in chunk_sets.
// Parsing is JSON: markdown code fences are stripped first, then
// JSON.parse; a parse failure follows the same fallback as any bad
// generation — regenerate once, then drop to the rule-generated
// cards — and never blocks the learner. There is exactly ONE
// generation pipeline: the card scheduler (runCardGenTick) is the
// only spawn site, its task saves through saveV4Consensus, and
// the chunk scheduler only creates jobs for that pipeline to
// fill. The legacy save actions (saveGeneratedCards / saveChunkSet
// — and now saveV4Generation for tasks spawned before the
// consensus switch) stay published solely so an already-running
// generator task can still land its results — no scheduler, task
// message or entry calls them anymore.
// ---------------------------------------------------------------------------

// The sentence goes FIRST, before the prompt body (the body itself
// is the learner's verbatim final text): verified in the switch
// tests — with the sentence appended at the end, Spark returned
// empty chunk/word lists for simple sentences and thinner chunk
// coverage overall; sentence-first (the order the learner used in
// his own manual tests) found the expected chunks and words.
const V4_PROMPT_TEMPLATE = `{sentence}

帮我把这个句子中雅思考点的语块和单词找出来。注意你找出来的语块中包括的单词不需要再重复找。并且每个语块或单词后面生成 5 个中文干扰项。干扰项按下面的标准生成，核心是考英文意思，不考中文措辞：
1. 从英文角度设计：用意思相近的英文词（近义词、形近词）的意思做干扰项，或者用反义词的意思做干扰项——让学生错在英文词义上。好的干扰项比如：容易看错的单词的意思（例如单词 date，干扰项可以是 data 的意思“数据”）；容易认错的中文意思（例如正确答案是“沼泽”，干扰项可以是“湿地”）；字面意思和引申意思搞混（例如 frame 作动词是“组织措辞”，干扰项可以是字面意思“搭建框架”）。
2. 干扰项必须和正确答案在英文意思上明显不同，不要出和正确答案意思一样或几乎一样的干扰项——一个知道正确答案的学生要能一眼排除。
3. 禁止中文文字游戏：干扰项不能只是把正确答案的中文换字、换顺序、换近义字拼出来的。例如正确答案是“热力基础”，就不能出“热量基础”“温度基础”“基础温度”——这几个在中文里都说得通，懂英文也分不出来。也不能用同一个英文词的另一个中文意思做干扰项：例如正确答案是“热平衡”，不能出“热量天平”——天平和平衡都是 balance 的意思，学生懂 balance 是平衡也分不出来。同一个意思的两种中文说法也不能拆开，一个当正确答案、一个当干扰项：例如正确答案是“事故”，就不能出“意外事件”——两者都是 accident 的中文说法，懂 accident 也分不出来。
4. 判断标准：学生懂了这个词或语块的英文意思、又看懂了整句话之后，能不能排除这个干扰项。能排除的可以留——例如“热量基地”可以留：基地是物理上的设施，热有个基础、不是有个基地，懂意思就能排除；“热量底部”“温度底部”也可以留，base 在这里是基础、不是底部。分不出来的就不要出。语块和单词不是必须都有的：如果一个句子没有符合雅思难度的语块或单词，items 可以是空数组。不要为了凑数而把太基础的语块或单词放进来。
5. 子串禁令：干扰项的中文意思不能是正确答案中文意思的子串，正确答案也不能是干扰项的子串，干扰项也不能包含正确答案的任何一部分说法。例如正确答案是“专注于，集中于”，干扰项就不能是“专注于”“集中于”，也不能是“专注于工作”这种包含其中一部分的说法。词性不同也一样不行：正确答案是“phr. v. 专注于，集中于”时，干扰项写成“v. 专注于”同样违规——学生按意思选对了，却会被判错。

输出格式：只输出一个 JSON 对象，不要输出任何解释，不要用 markdown 代码块包裹。结构如下：
{
  "items": [
    {"kind": "chunk", "text": "语块英文原文", "meaning": "正确中文意思", "distractors": ["干扰项1", "干扰项2", "干扰项3", "干扰项4", "干扰项5"]},
    {"kind": "word", "word": "单词", "answer": "词性缩写. 中文意思", "distractors": ["词性缩写. 中文意思", "词性缩写. 中文意思", "词性缩写. 中文意思", "词性缩写. 中文意思", "词性缩写. 中文意思"]}
  ]
}
说明：items 是一个数组，语块和单词混在一起，必须按它们在句中出现的位置从前到后排列（先出现的先写）；kind 是 "chunk" 或 "word"，用来区分两种题：语块的 distractors 只写中文意思，不加词性前缀；单词的 answer 和 distractors 都写成“词性缩写. 中文意思”的格式（词性缩写只能用 n./v./adj./adv.）。每个语块和单词都必须有 5 个干扰项。`;

interface V4ChunkItem {
  text: string;
  meaning: string;
  distractors: string[];
}

interface V4WordItem {
  word: string;
  answer: string;
  distractors: string[];
}

/** One entry of the unified v4 `items` list: chunks and words
 *  mixed in ONE array, in the order they appear in the sentence
 *  (start to end). `kind` distinguishes the two question formats:
 *  chunk options are plain Chinese meanings; word options carry a
 *  word-class prefix ("n. 意思"). */
type V4Item =
  | { kind: "chunk"; text: string; meaning: string; distractors: string[] }
  | { kind: "word"; word: string; answer: string; distractors: string[] };

interface V4Output {
  /** The unified list, in returned (sentence-position) order. */
  items: V4Item[];
  /** Derived views of `items`, kept for the split storage path. */
  chunks: V4ChunkItem[];
  words: V4WordItem[];
}

function v4OutputFromItems(items: V4Item[]): V4Output {
  return {
    items,
    chunks: items.flatMap((it) =>
      it.kind === "chunk"
        ? [{ text: it.text, meaning: it.meaning, distractors: it.distractors }]
        : [],
    ),
    words: items.flatMap((it) =>
      it.kind === "word"
        ? [{ word: it.word, answer: it.answer, distractors: it.distractors }]
        : [],
    ),
  };
}

function coerceV4StringList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (t.length > 0) out.push(t);
  }
  // Five usable lines are what a card set is built from; extra
  // lines beyond the five are surplus, not a defect — the first
  // five are kept and the rest ignored (no-discard rule: imperfect
  // structure is stored, not thrown away).
  return out.length >= 5 ? out.slice(0, 5) : null;
}

/**
 * Parses one v4 model reply: strips a markdown code fence when the
 * model wrapped its JSON in one anyway, then JSON.parse, then a
 * shape check. The current format is ONE `items` array — chunks
 * and words mixed, in sentence order — where every item carries
 * its kind, its text, its correct meaning and exactly 5 non-empty
 * distractors. The array's order IS the question order; it is
 * preserved verbatim into storage (item_order) and serving.
 * A reply in the OLD format (separate `chunks` / `words` arrays —
 * a generator task spawned before this switch can still land one)
 * is converted into `items` instead of being dropped; without the
 * sentence text the two lists can only be concatenated (chunks
 * first), and storeV4Generation re-sorts the converted list by
 * real sentence position before persisting the order. One
 * malformed item (no text, no answer, fewer than five usable
 * distractor lines) is SKIPPED, never fatal: the rest of the
 * reply still parses and is stored — only a reply that is not
 * JSON at all, or carries neither an `items` array nor the legacy
 * pair, returns null, and the caller treats that exactly like a
 * generation that produced nothing (one regeneration, then the
 * rule-generated fallback), never as an error the learner sees.
 */
function parseV4Output(raw: string): V4Output | null {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = (fence[1] ?? "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as {
    items?: unknown;
    chunks?: unknown;
    words?: unknown;
  };
  const parseChunk = (c: unknown): V4Item | null => {
    if (!c || typeof c !== "object") return null;
    const item = c as {
      text?: unknown;
      meaning?: unknown;
      distractors?: unknown;
    };
    if (
      typeof item.text !== "string" ||
      item.text.trim().length === 0 ||
      typeof item.meaning !== "string" ||
      item.meaning.trim().length === 0
    ) {
      return null;
    }
    const distractors = coerceV4StringList(item.distractors);
    if (!distractors) return null;
    return {
      kind: "chunk",
      text: item.text.trim(),
      meaning: item.meaning.trim(),
      distractors,
    };
  };
  const parseWord = (w: unknown): V4Item | null => {
    if (!w || typeof w !== "object") return null;
    const item = w as {
      word?: unknown;
      answer?: unknown;
      distractors?: unknown;
    };
    if (
      typeof item.word !== "string" ||
      item.word.trim().length === 0 ||
      typeof item.answer !== "string" ||
      item.answer.trim().length === 0
    ) {
      return null;
    }
    const distractors = coerceV4StringList(item.distractors);
    if (!distractors) return null;
    return {
      kind: "word",
      word: item.word.trim(),
      answer: item.answer.trim(),
      distractors,
    };
  };
  if (Array.isArray(obj.items)) {
    const items: V4Item[] = [];
    for (const rawItem of obj.items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const kind = (rawItem as { kind?: unknown }).kind;
      const item =
        kind === "chunk"
          ? parseChunk(rawItem)
          : kind === "word"
            ? parseWord(rawItem)
            : null;
      if (!item) continue;
      items.push(item);
    }
    return v4OutputFromItems(items);
  }
  // Legacy format: { chunks: [...], words: [...] }.
  if (Array.isArray(obj.chunks) && Array.isArray(obj.words)) {
    const items: V4Item[] = [];
    for (const c of obj.chunks) {
      const item = parseChunk(c);
      if (!item) continue;
      items.push(item);
    }
    for (const w of obj.words) {
      const item = parseWord(w);
      if (!item) continue;
      items.push(item);
    }
    return v4OutputFromItems(items);
  }
  return null;
}

/** True when a raw reply used the legacy chunks/words shape (so
 *  its converted `items` order is only a concatenation and must be
 *  re-sorted by sentence position before it is persisted). */
function v4RawIsLegacy(raw: string): boolean {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = (fence[1] ?? "").trim();
  try {
    const parsed = JSON.parse(text) as { items?: unknown };
    return !Array.isArray(parsed?.items);
  } catch {
    return false;
  }
}

const V4_WORD_POS: ReadonlySet<string> = new Set([
  "n.",
  "v.",
  "adj.",
  "adv.",
]);

/**
 * The model's own answer for one v4 word item, read leniently: a
 * strict "pos. meaning" parse when the line is well-formed,
 * otherwise the whole line as the meaning (a leading recognisable
 * word-class prefix is still split off when present). Null when
 * the line carries no usable Chinese meaning at all.
 */
function parseModelAnswerLenient(
  raw: string,
): { pos: string | null; text: string } | null {
  const strict = parseSparkLine(raw);
  if (strict) return { pos: strict.pos, text: strict.text };
  const line = raw.trim();
  if (!line) return null;
  const m = /^((?:phr\.\s*)?[a-z]+\.)\s*(.*)$/i.exec(line);
  let pos: string | null = null;
  let rest = line;
  if (m) {
    const p = normalizeQuizPos((m[1] ?? "").replace(/\s+/g, " ").trim());
    if (SPARK_POS_SET.has(p)) {
      pos = p;
      rest = (m[2] ?? "").trim();
    }
  }
  const text = rest.replace(/[。；;，,\s]+$/u, "").trim();
  if (!text) return null;
  const cn = text.replace(/[^一-鿿]/g, "");
  if (cn.length < 1 || cn.length > 16) return null;
  return { pos, text };
}

/**
 * MEANING AUTHORITY (the learner's ruling, 2026-12-05): the bank
 * （真经） is no longer the authority on what a word means in a
 * sentence — the model is. The correct card of a model-generated
 * word question is the model's own in-sentence answer from the
 * v4 item (mild → the model's 「温和的」), never the bank's full
 * dictionary gloss (「温和的；不严重的」) — the builders below
 * used to receive the plan's bank gloss as the known answer,
 * which silently overwrote the model's answer on every stored
 * card. So the caller resolves the quiz's effective gloss HERE:
 * the model's answer replaces the plan's mean/pos, EXCEPT when
 * the learner himself corrected this word in this sentence — his
 * confirmed meaning outranks the model's, and the plan already
 * carries it. When the model's answer line is unusable, the plan
 * gloss stands (the item then usually fails into the standing
 * retry/rule fallback anyway).
 */
function quizWithModelAnswer(
  quiz: CardQuizPlan,
  item: V4WordItem,
  corrMap: ReadonlyMap<string, string> | undefined,
): CardQuizPlan {
  if (corrMap?.has(quiz.lemma.trim().toLowerCase())) return quiz;
  const ma = parseModelAnswerLenient(item.answer);
  if (!ma) return quiz;
  return { ...quiz, mean: ma.text, pos: ma.pos ?? quiz.pos };
}

/**
 * Validates one v4 word entry's 5 distractors against its planned
 * quiz, under the v4 prompt's own rules (no A/B/C groups, no
 * length fingerprint — the prompt never asks for them): every
 * distractor parses as "词性缩写. 中文意思" with a word-class
 * abbreviation from n./v./adj./adv.; no distractor duplicates
 * another or the answer; no distractor under the answer's word
 * class may BE the answer's meaning or a near-synonym of it (the
 * prompt's core rule — a learner who knows the answer must be able
 * to rule every distractor out at a glance); no distractor under
 * ANY word class may be a substring of the answer's meaning or
 * contain it (the substring rule); the blacklisted
 * confusion pair may not co-occur under one word class. The answer
 * card is built by code from the quiz's authoritative gloss (the
 * model's in-sentence answer, resolved by quizWithModelAnswer —
 * or the learner's correction), and placement is shuffled by code.
 */
function validateV4WordCards(
  item: V4WordItem,
  quiz: CardQuizPlan,
): MeaningOption[] | null {
  const modelAnswer = parseSparkLine(item.answer);
  if (!modelAnswer || !V4_WORD_POS.has(modelAnswer.pos)) return null;
  const distractors: Array<{ pos: string; text: string }> = [];
  for (const line of item.distractors) {
    const parsed = parseSparkLine(line);
    if (!parsed || !V4_WORD_POS.has(parsed.pos)) return null;
    distractors.push(parsed);
  }
  if (distractors.length !== 5) return null;
  const isPhrase = quiz.lemma.includes(" ");
  const knownPos = normalizeQuizPos(quiz.pos);
  const answer = {
    pos:
      knownPos === "n." ||
      knownPos === "v." ||
      knownPos === "adj." ||
      knownPos === "adv." ||
      knownPos === "phr." ||
      knownPos === "phr. v."
        ? knownPos
        : isPhrase
          ? "phr."
          : "n.",
    text: quiz.mean,
  };
  const opts = [answer, ...distractors];
  const cardKeys = new Set<string>();
  const texts = new Set<string>();
  for (const o of opts) {
    const ck = `${o.pos}\n${o.text}`;
    if (cardKeys.has(ck) || texts.has(o.text)) return null;
    cardKeys.add(ck);
    texts.add(o.text);
  }
  const sameMeaning = (a: string, b: string): boolean =>
    meaningDefensible(a, b) || sharesGlossSegment(a, b);
  const looseMean = glossLooseForm(quiz.mean);
  for (const o of distractors) {
    if (o.pos !== answer.pos) continue;
    if (sameMeaning(o.text, quiz.mean)) return null;
    if (
      looseMean.length >= 2 &&
      glossLooseForm(o.text) === looseMean
    ) {
      return null;
    }
    if (isNearSynonymGloss(o.text, quiz.mean)) return null;
  }
  // The substring rule （子串规则）: a distractor whose Chinese
  // text is a substring of the answer's — or that contains the
  // answer — is banned under EVERY
  // word class, not just the answer's own. The focus-on case
  // wore a different class (「v. 专注于」 against the answer
  // 「phr. v. 专注于，集中于」) and slipped past the checks above:
  // the learner picked the literal first half of the correct
  // meaning and was marked wrong.
  for (const o of distractors) {
    if (glossSubstringClash(o.text, quiz.mean)) return null;
  }
  // The learner's blacklist （黑名单）: both members of a pair
  // anywhere in the set — in any two options, whatever their word
  // classes — is a reject (his rule is absolute: the two never
  // share a question). The pairs are his own list (blacklist_pairs
  // table, seeded with 货运/运送）, read through the module cache.
  if (optionsViolateBlacklist(opts)) return null;
  const shuffled: MeaningOption[] = opts.map((o, i) => ({
    text: o.text,
    lemma: i === 0 ? quiz.lemma : "",
    pos: o.pos,
    correct: i === 0,
  }));
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a && b) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
}

/**
 * The no-discard build for one v4 word entry (Jay's rule,
 * 2026-12-05): when the strict validation above rejects the
 * model's set — a near-synonym slipped in under the answer's word
 * class, a distractor line that doesn't parse as "pos. meaning",
 * a blacklisted pair co-occurring — the set is still the model's
 * own work, so it is stored AS-IS instead of being retried and
 * then dropped (the old flow burned a second full generation on
 * the same sentence and still often ended with no model cards at
 * all — the elm sentence lost all 8 of its word quizzes that
 * way). Lines are read leniently: a line that parses keeps its
 * own pos and meaning; a line that doesn't is kept whole as the
 * meaning, under its own recognisable prefix pos when it has one
 * and the answer's word class otherwise. The answer card is built
 * by code from the quiz's authoritative gloss (the model's
 * in-sentence answer, resolved by quizWithModelAnswer), exactly
 * as in the strict path, and placement is shuffled by code.
 * Returns null only when
 * no servable set exists at all — a distractor whose cleaned text
 * is empty, or two options sharing one text (the board keys
 * options by text, so duplicates can neither be shown nor picked
 * apart) — and only then does the standing retry-then-drop
 * fallback apply to that one quiz.
 */
function buildV4WordCardsLenient(
  item: V4WordItem,
  quiz: CardQuizPlan,
): MeaningOption[] | null {
  const isPhrase = quiz.lemma.includes(" ");
  const knownPos = normalizeQuizPos(quiz.pos);
  const answer = {
    pos:
      knownPos === "n." ||
      knownPos === "v." ||
      knownPos === "adj." ||
      knownPos === "adv." ||
      knownPos === "phr." ||
      knownPos === "phr. v."
        ? knownPos
        : isPhrase
          ? "phr."
          : "n.",
    text: quiz.mean,
  };
  const distractors: Array<{ pos: string; text: string }> = [];
  for (const line of item.distractors) {
    const parsed = parseSparkLine(line);
    if (parsed) {
      distractors.push(parsed);
      continue;
    }
    const m = /^((?:phr\.\s*)?[a-z]+\.)\s*(.*)$/i.exec(line.trim());
    let pos = answer.pos;
    let rest = line.trim();
    if (m) {
      const p = normalizeQuizPos(
        (m[1] ?? "").replace(/\s+/g, " ").trim(),
      );
      if (SPARK_POS_SET.has(p)) pos = p;
      rest = (m[2] ?? "").trim();
    }
    const text = rest.replace(/[。；;，,\s]+$/u, "").trim();
    if (!text) return null;
    distractors.push({ pos, text });
  }
  if (distractors.length !== 5) return null;
  const texts = new Set<string>();
  for (const o of [answer, ...distractors]) {
    if (texts.has(o.text)) return null;
    texts.add(o.text);
  }
  // The quality rules even the lenient build enforces: the
  // learner's blacklist （黑名单） is absolute — a set holding both
  // members of a pair can never be served, so it is not storable
  // either; that one quiz keeps the retry/drop fallback. The
  // substring rule binds for the same reason: a distractor that
  // IS part of the answer's meaning (or contains it) can never
  // be served fairly, whatever word class it wears.
  if (optionsViolateBlacklist([answer, ...distractors])) return null;
  if (
    distractors.some((o) => glossSubstringClash(o.text, answer.text))
  ) {
    return null;
  }
  const shuffled: MeaningOption[] = [answer, ...distractors].map(
    (o, i) => ({
      text: o.text,
      lemma: i === 0 ? quiz.lemma : "",
      pos: o.pos,
      correct: i === 0,
    }),
  );
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a && b) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
}

/** Finds the planned quiz a v4 word entry belongs to: the model's
 *  word may be the lemma itself, the form printed in the sentence,
 *  or an inflected form whose stem candidates reach the lemma. */
function findQuizForV4Word(
  plan: CardQuizPlan[],
  word: string,
): CardQuizPlan | undefined {
  const w = word.trim().toLowerCase();
  if (!w) return undefined;
  const stems = new Set(stemCandidates(w));
  return plan.find((q) => {
    const lemma = q.lemma.trim().toLowerCase();
    const surface = q.word.trim().toLowerCase();
    return lemma === w || surface === w || stems.has(lemma);
  });
}

// ---------------------------------------------------------------------------
// The generator scheduler (the "CPU"): decides which sentences get
// prepared next, writes their jobs, and spawns the background task
// that calls the model. Runs from the daily plan action, from home
// and session loads (fast path when the pools are full), and from
// the periodic tickCardGenerator schedule.
// ---------------------------------------------------------------------------

/** The repetition-cap set for planning, cached briefly in settings:
 *  planning with a slightly stale cap only ever costs a generated
 *  quiz the serve-time cap then skips; the serve path always
 *  computes the cap fresh. */
async function loadCappedKeysForTick(ctx: Ctx): Promise<Set<string>> {
  const raw = await getSettingValue(ctx, CARDGEN_SETTING_CAPCACHE);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { at?: number; keys?: string[] };
      if (
        typeof parsed.at === "number" &&
        Date.now() - parsed.at < CARDGEN_CAPCACHE_TTL_MS &&
        Array.isArray(parsed.keys)
      ) {
        return new Set(parsed.keys);
      }
    } catch {
      // A corrupt cache is recomputed below.
    }
  }
  const keys = await loadRecallCappedKeys(ctx);
  await setSettingValue(
    ctx,
    CARDGEN_SETTING_CAPCACHE,
    JSON.stringify({ at: Date.now(), keys: [...keys] }),
  ).catch(() => undefined);
  return keys;
}

async function createCardJob(
  ctx: Ctx,
  sid: string,
  pool: "review" | "new" | "ext",
  batch: string,
  markedRows: MarkedRow[],
  cappedKeys: ReadonlySet<string>,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.sentences)
    .where(eq(schema.sentences.sid, sid));
  const row = rows[0];
  if (!row) return;
  // Cache-only core entries, like the recording path: a core word
  // no lookup has cached yet simply isn't in this plan — serving
  // resolves it (bounded) and its quiz falls back to rule cards
  // this round.
  const core =
    row.chapter === EXT_CHAPTER
      ? await loadCoreEntries(ctx, row, { resolveMissing: false })
      : undefined;
  // The plan is built from the same derivation serving uses:
  // corrected meanings (the model's answer constraint) and
  // whitelist words (planned like any other quiz) included.
  await loadBlacklistPairs(ctx);
  const correctionsBySid = await loadAllCorrections(ctx);
  const whitelist = await loadWhitelistItems(ctx);
  const sentence = toSentence(
    row,
    markedRows,
    core,
    cappedKeys,
    true,
    sentenceListsFor(correctionsBySid, whitelist, sid),
  );
  const plan = planQuizzesFor(sentence);
  await db
    .insert(schema.cardSets)
    .values({
      sid,
      pool,
      batch,
      plan: JSON.stringify(plan),
      cards: "{}",
      dropped: "[]",
      status: plan.length === 0 ? "ready" : "pending",
      done: 0,
      createdAt: Date.now(),
    })
    .onConflictDoNothing();
}


// The Spark API key's hard limits, as provisioned for the model:
// at most 20 calls in flight at once, and at most 1,000,000 tokens
// per minute (TPM). The whole generation design stays well inside
// both, by construction rather than by luck:
//  - concurrency: the scheduler spawns ONE generator task at a time
//    (single-flight, see runCardGenTick), the task works through
//    its sentences strictly one at a time, and per sentence it runs
//    one batch of SPARK_RUNS_PER_SENTENCE (10) parallel calls with
//    every later batch (second vote round, validation retry) also
//    sequential — so in-flight calls never exceed 10 < 20.
//  - TPM: one call costs roughly 500 prompt tokens + 1,000–3,000
//    completion tokens (reasoning included), so one 10-call batch
//    is at most ~35k tokens and a whole task (≤3 sentences, ≤3
//    batches each) at most ~315k tokens, spread over the minutes
//    the high-reasoning calls take anyway. If a call still comes
//    back 429, the task waits out the minute instead of pushing
//    (see the task message) — never burst against the cap.
const SPARK_MAX_CONCURRENCY = 20;
const SPARK_TPM_LIMIT = 1_000_000;
const SPARK_RUNS_PER_SENTENCE = 10;

const SPARK_CALLER_SCRIPT = `import json
import sys
import time

sys.path.insert(0, "/home/hatch/workspace/custom-connectors/custom.iflytek-spark/bin")
import spark

with open(sys.argv[1], encoding="utf-8") as f:
    prompt = f.read()

payload = {
    "model": "spark-x2.6",
    "messages": [{"role": "user", "content": prompt}],
    "temperature": 0.3,
    "reasoning_effort": "high",
    "stream": False,
}

status = 0
body = {}
for attempt in range(3):
    try:
        status, body = spark.call("POST", "/chat/completions", payload)
        break
    except Exception as exc:
        if attempt == 2:
            print(json.dumps({"transport_error": str(exc)}, ensure_ascii=False), file=sys.stderr)
            sys.exit(4)
        time.sleep(5)
if status != 200:
    print(json.dumps({"status": status, "error": body}, ensure_ascii=False), file=sys.stderr)
    sys.exit(3)
choices = body.get("choices") or []
text = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
print(text)
`;

/** The assignment handed to the background generator task. Per
 *  sentence the task runs the v4 prompt SPARK_RUNS_PER_SENTENCE
 *  (10) times IN PARALLEL — one batch at a time, sentences
 *  strictly one after another, so in-flight calls stay at 10,
 *  inside the key's SPARK_MAX_CONCURRENCY (20) and
 *  SPARK_TPM_LIMIT (1,000,000/min) — and hands all the raw
 *  replies to saveV4Consensus, which votes in code and stores
 *  only the winner. JSON parsing, the vote, validation,
 *  scheduling and storage rules all live in this artifact's
 *  actions, never in the task. */
function buildCardGenTaskMessage(
  assignments: Array<{
    sid: string;
    en: string;
    quizzes: CardQuizPlan[];
  }>,
): string {
  const blocks = assignments
    .map((a) => `【句子 sid=${a.sid}】\n句子：${a.en}`)
    .join("\n\n");
  return `你是一个后台出题任务，为「填空看板」（web artifact slug: tian-kong-kan-ban）的认词模式生成 6 选 1 意思卡（单词和语块都出）。只做下面这件事，不要做任何其他事，不要改任何文件（/tmp 下的临时文件除外）。

## 调模型的方法
先把下面这段脚本原样写入 /tmp/spark_call.py（调讯飞星火 spark-x2.6，高推理，密钥由连接器自己从保险库取，你不需要也不许写任何 key）：

\`\`\`python
${SPARK_CALLER_SCRIPT}\`\`\`

## API 硬上限（必须遵守）
这个 key 同时最多只能有 ${SPARK_MAX_CONCURRENCY} 个调用在跑，每分钟最多 ${SPARK_TPM_LIMIT} 个 token。所以：每句的 ${SPARK_RUNS_PER_SENTENCE} 次调用并行发（一批最多 ${SPARK_RUNS_PER_SENTENCE} 个在跑，不超上限）；句子必须一句一句串行处理，绝不能两句的批次同时跑；任何一批之间也要等上一批全部结束再发下一批。如果某个调用的 stderr 里出现 "status": 429（撞了速率上限），不要硬冲：等 60 秒再继续这一批剩下的调用。

## 提示词模板
下面模板里的 {sentence} 替换成本句英文，其余文字一字不改：

${V4_PROMPT_TEMPLATE}

## 逐句处理（按下面给的顺序，一句一句串行处理）
每一句都走同一套流程：一批 = ${SPARK_RUNS_PER_SENTENCE} 次并行调用。
1. 替换模板 → 把提示词写入 /tmp/spark_prompt.txt（整批共用同一份提示词文件）。
2. 并行跑满 ${SPARK_RUNS_PER_SENTENCE} 次：用 bash 后台任务同时启动 ${SPARK_RUNS_PER_SENTENCE} 个 \`python3 /tmp/spark_call.py /tmp/spark_prompt.txt\`，第 i 个的标准输出写到 /tmp/spark_out_i.txt、stderr 写到 /tmp/spark_err_i.txt，然后 wait 全部结束。某一次失败（退出码非 0）或输出为空，就把那一份当作空字符串，不要因为一两次失败中断整批。
3. 先扫一遍这 ${SPARK_RUNS_PER_SENTENCE} 个 stderr 文件：只要有任何一个带 "status": 401 或 403（鉴权失败），立刻调用看板动作 reportCardGenFailure，参数 { "sids": [本次任务里还没保存成功的 sid] }，然后结束整个任务，不要再调模型。如果带的是 "status": 429，先等 60 秒，再把失败的那几次重新并行跑一遍，凑齐 ${SPARK_RUNS_PER_SENTENCE} 份再往下走。
4. 把 ${SPARK_RUNS_PER_SENTENCE} 份标准输出的全文原样收集起来（不要改字、不要删行、不要自己解析或判断对错——解析、投票和校验都由看板代码做），调用看板动作 saveV4Consensus 保存这一句：参数 { "sid": "<该句 sid>", "raws": [<${SPARK_RUNS_PER_SENTENCE} 份回复全文，失败的填 "">] }（用 artifact 工具对 slug tian-kong-kan-ban 调用）。看板会自己投票，只存相似度最高的那一份。
5. 返回值里 needsMoreRuns 为 true，表示这 ${SPARK_RUNS_PER_SENTENCE} 份里没有一份可投票（全是空结果或解析失败）：再并行跑一批 ${SPARK_RUNS_PER_SENTENCE} 次（步骤 2–3 同样适用），再调用一次 saveV4Consensus，这次多带 "finalRound": true。不要跑第三批。
6. 返回值里 retryWords（单词题）、retryChunkKeys（语块）非空、chunkRetry 为 true（语块切分没出结果），表示这些题在赢的那一份里没有能存下来的内容。注意：看板现在能存就存——校验不过的卡也会照原样存下来用，这几个标记只会在赢的那一份里根本没有这道题、或内容实在没法组卡时才出现。再完整跑一批 ${SPARK_RUNS_PER_SENTENCE} 次并行 + 一次 saveV4Consensus（不带 finalRound）；如果这次保存后仍有这些标记，调用 saveV4Consensus 并把 giveUp 设为 true（{ "sid": ..., "giveUp": true }），不要再试。
7. 一句处理完再处理下一句，不要因为一句失败放弃整批：两批都空、或 giveUp 之后，看板会自动用规则版卡片兜底，不会卡住练题。

## 本次要生成的句子
${blocks}`;
}

/**
 * The task message for a correction-triggered regeneration: ONE
 * sentence, regenerated through the standing v4 consensus flow
 * (10 parallel runs, saveV4Consensus stores the winner), with the
 * learner's confirmed meanings appended to the prompt as binding
 * constraints. The plan stored for the sentence already carries
 * the corrected meanings too, so the answer cards are built from
 * them in code whatever the model answers — the constraint line
 * additionally steers the model's own answer/distractor choices.
 */
function buildCorrectionRegenTaskMessage(
  sid: string,
  en: string,
  corrections: Array<{ word: string; mean: string }>,
): string {
  const constraintLines = corrections
    .map(
      (c) =>
        `- 「${c.word}」在这句里的正确中文意思是「${c.mean}」：给它出题时 answer 必须用这个意思，干扰项不得与这个意思相同或相近。`,
    )
    .join("\n");
  const prompt = `${V4_PROMPT_TEMPLATE.replace("{sentence}", en)}

【学习者已确认的意思——出题必须以此为准】
${constraintLines}`;
  return `你是一个后台出题任务，为「填空看板」（web artifact slug: tian-kong-kan-ban）重新生成一句话的认词题。这句话里有个词的意思之前出过错，学习者已经纠正；这次重新生成必须按纠正后的意思出题。只做下面这件事，不要做任何其他事，不要改任何文件（/tmp 下的临时文件除外）。

## 调模型的方法
先把下面这段脚本原样写入 /tmp/spark_call.py（调讯飞星火 spark-x2.6，高推理，密钥由连接器自己从保险库取，你不需要也不许写任何 key）：

\`\`\`python
${SPARK_CALLER_SCRIPT}\`\`\`

## API 硬上限（必须遵守）
这个 key 同时最多只能有 ${SPARK_MAX_CONCURRENCY} 个调用在跑，每分钟最多 ${SPARK_TPM_LIMIT} 个 token。这一句的一批就是 ${SPARK_RUNS_PER_SENTENCE} 次并行调用，不超上限；如果某个调用的 stderr 里出现 "status": 429，等 60 秒再把失败的几次重新并行跑一遍，凑齐 ${SPARK_RUNS_PER_SENTENCE} 份再往下走；如果出现 "status": 401 或 403（鉴权失败），立刻调用看板动作 reportCardGenFailure，参数 { "sids": ["${sid}"] }，然后结束任务。

## 提示词（全文，含学习者确认的意思）
把下面这段原样写入 /tmp/spark_prompt.txt（一字不改）：

${prompt}

## 步骤
1. 并行跑满 ${SPARK_RUNS_PER_SENTENCE} 次：用 bash 后台任务同时启动 ${SPARK_RUNS_PER_SENTENCE} 个 \`python3 /tmp/spark_call.py /tmp/spark_prompt.txt\`，第 i 个的标准输出写到 /tmp/spark_out_i.txt、stderr 写到 /tmp/spark_err_i.txt，然后 wait 全部结束。某一次失败（退出码非 0）或输出为空，就把那一份当作空字符串。
2. 把 ${SPARK_RUNS_PER_SENTENCE} 份标准输出的全文原样收集起来（不要改字、不要删行、不要自己解析或判断对错——解析、投票和校验都由看板代码做），调用看板动作 saveV4Consensus 保存：参数 { "sid": "${sid}", "raws": [<${SPARK_RUNS_PER_SENTENCE} 份回复全文，失败的填 "">] }（用 artifact 工具对 slug tian-kong-kan-ban 调用）。看板会自己投票，只存相似度最高的那一份。
3. 返回值里 needsMoreRuns 为 true，表示这批里没有一份可投票：再并行跑一批 ${SPARK_RUNS_PER_SENTENCE} 次，再调用一次 saveV4Consensus，这次多带 "finalRound": true。不要跑第三批。
4. 返回值里 retryWords、retryChunkKeys 非空或 chunkRetry 为 true，表示有些题在赢的那一份里没有能存下来的内容：再完整跑一批 ${SPARK_RUNS_PER_SENTENCE} 次 + 一次 saveV4Consensus（不带 finalRound）；如果这次保存后仍有这些标记，调用 saveV4Consensus 并把 giveUp 设为 true（{ "sid": "${sid}", "giveUp": true }），不要再试。`;
}

/**
 * Best-effort spawn of the constrained correction regeneration
 * for ONE sentence. LAZY by design (the learner's ruling,
 * 2026-12-05): submitting a correction NEVER calls this — the
 * only caller is recordSentenceResult, after the learner has
 * finished and submitted the sentence the correction belongs to,
 * so regeneration can never interrupt an answer in progress. It
 * runs entirely in the background; the learner moves straight to
 * the next sentence. Unless the main generator is already running
 * (its spawn record is the shared single-flight slot: a live task
 * there means the pending row is regenerated by the normal
 * pipeline instead — the plan already carries the corrected
 * meaning, which is the binding constraint either way), one task
 * is spawned with the sentence's confirmed meanings as prompt
 * constraints. Any failure is swallowed: the correction already
 * applies at serve time and the periodic generator picks the
 * pending row up. Returns whether a task was spawned.
 */
async function maybeSpawnCorrectionRegen(
  ctx: Ctx,
  sid: string,
  en: string,
  corrections: Array<{ word: string; mean: string }>,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  let generatorBusy = false;
  const spawnRaw = await getSettingValue(ctx, CARDGEN_SETTING_SPAWN);
  if (spawnRaw) {
    try {
      const rec = JSON.parse(spawnRaw) as {
        at?: number;
        taskId?: string;
      };
      if (
        typeof rec.at === "number" &&
        typeof rec.taskId === "string" &&
        Date.now() - rec.at < CARDGEN_SPAWN_COOLDOWN_MS
      ) {
        try {
          const st = await ctx.agent.status(rec.taskId);
          if (st.status === "running" || st.status === "queued") {
            generatorBusy = true;
          }
        } catch {
          generatorBusy = true;
        }
      }
    } catch {
      // A corrupt spawn record never blocks regeneration.
    }
  }
  if (generatorBusy) return false;
  const corrRows =
    corrections.length > 0
      ? corrections
      : (
          await db
            .select()
            .from(schema.meaningCorrections)
            .where(eq(schema.meaningCorrections.sid, sid))
        ).map((r) => ({ word: r.lemma, mean: r.mean }));
  if (corrRows.length === 0) return false;
  try {
    const res = await ctx.agent.spawnTask(
      buildCorrectionRegenTaskMessage(sid, en, corrRows),
      {
        expectsAction: "saveV4Consensus",
        dedupeKey: `spark-correction-regen-${sid}`,
      },
    );
    if (res.ok) {
      await setSettingValue(
        ctx,
        CARDGEN_SETTING_SPAWN,
        JSON.stringify({ at: Date.now(), taskId: res.taskId }),
      );
      return true;
    }
  } catch {
    // Best-effort only — see the doc comment above.
  }
  return false;
}

/**
 * True when a stored correct card's text is the bank's full
 * dictionary gloss rather than a model's in-sentence answer: an
 * exact match, or a loose-form match on a multi-sense gloss (the
 * model's answer is the ONE sense the sentence uses; the bank's
 * entry joins several senses with ； — mild's 「温和的；不严重的」
 * against the model's 「温和的」).
 */
function glossIsDictionaryAnswer(text: string, bankMean: string): boolean {
  const t = text.trim();
  const b = bankMean.trim();
  if (!t || !b) return false;
  if (t === b) return true;
  if (meaningSegments(b).length < 2) return false;
  return glossLooseForm(t) === glossLooseForm(b);
}

/**
 * MEANING-AUTHORITY BACKFILL （老题回炉， the learner's ruling,
 * 2026-12-05): the meaning-authority change (the model is the
 * authority on what a word means in a sentence; the bank's full
 * dictionary gloss is never an answer) originally applied only
 * to NEW generations — card sets stored before it still carry
 * the dictionary gloss as their correct card, and quizzes the
 * old discard rule dropped still serve the rule-generated cards
 * built on that gloss. This pass retires those old sets
 * gradually, in the background: each scheduler pass examines a
 * few ready sets, and a set whose dictionary-answered quizzes
 * are found is reopened for exactly those quizzes (their stored
 * cards cleared, their drop entries lifted, their tries reset) —
 * the sentence then flows through the standing v4 consensus
 * pipeline like any pending job, and the winner is stored under
 * the model's in-sentence answer (a learner correction still
 * outranks it; the coverage check and whitelist run on the save
 * as usual). Only the question content changes: attempts,
 * progress, the wrong-word book, plans and statistics are never
 * touched.
 *
 * The drip is deliberately slow and guarded:
 *  - at most BACKFILL_PER_TICK sentences are queued per pass,
 *    and nothing is queued while the Spark API is backed off;
 *  - protected sids are never touched: the open session's
 *    sentences (the resume record names them — a sentence he is
 *    practising is never swapped under him; once he submits it
 *    its row is done and discarded with its batch, so its next
 *    preparation is new-rule anyway) and anything already
 *    answered today;
 *  - every examined sid is recorded in CARDGEN_SETTING_BACKFILL
 *    and never examined again: a clean set stays clean, and a
 *    regenerated set whose model answer coincides with the bank
 *    gloss is not mistaken for an old one.
 *
 * Detection, per quiz of a ready, unanswered set: skip words the
 * learner corrected (his meaning rules that sentence, and the
 * correction flow owns its regeneration); a stored card whose
 * correct option IS the gloss a fresh derivation assigns the
 * word (the bank's entry, exactly what the old builders wrote)
 * is dictionary-answered; a dropped quiz whose stored plan
 * still carries that gloss is dictionary-answered too, because
 * serving falls back to rule cards built on it. A quiz the
 * fresh derivation no longer asks cannot be judged and is left
 * as it stands.
 */
async function queueMeaningBackfill(
  ctx: Ctx,
  protectedSids: ReadonlySet<string>,
): Promise<number> {
  const db = ctx.db<typeof schema>();
  // While the Spark API is backed off, leave the old cards in
  // place: clearing them now would only lengthen the window in
  // which serving falls back to the rule-generated cards.
  const backoffRaw = await getSettingValue(ctx, CARDGEN_SETTING_BACKOFF);
  const backoffUntil = backoffRaw ? Number(backoffRaw) : 0;
  if (Number.isFinite(backoffUntil) && Date.now() < backoffUntil) {
    return 0;
  }

  let doneSids: string[] = [];
  const markerRaw = await getSettingValue(ctx, CARDGEN_SETTING_BACKFILL);
  if (markerRaw) {
    try {
      const parsed = JSON.parse(markerRaw) as unknown;
      if (Array.isArray(parsed)) {
        doneSids = parsed.filter(
          (x): x is string => typeof x === "string",
        );
      }
    } catch {
      doneSids = [];
    }
  }
  const doneSet = new Set(doneSids);

  const rows = (
    await db
      .select()
      .from(schema.cardSets)
      .where(
        and(
          eq(schema.cardSets.status, "ready"),
          eq(schema.cardSets.done, 0),
        ),
      )
  )
    .filter((r) => !doneSet.has(r.sid) && !protectedSids.has(r.sid))
    .sort((a, b) => {
      const rank = (p: string): number =>
        p === "review" ? 0 : p === "ext" ? 1 : 2;
      return rank(a.pool) - rank(b.pool) || a.createdAt - b.createdAt;
    });
  if (rows.length === 0) return 0;

  const markedRows = await loadMarkedRows(ctx);
  const correctionsBySid = await loadAllCorrections(ctx);
  const whitelist = await loadWhitelistItems(ctx);

  let queued = 0;
  let markerDirty = false;
  for (const row of rows) {
    if (queued >= BACKFILL_PER_TICK) break;
    const srows = await db
      .select()
      .from(schema.sentences)
      .where(eq(schema.sentences.sid, row.sid));
    const srow = srows[0];
    if (!srow) continue;
    const core =
      srow.chapter === EXT_CHAPTER
        ? await loadCoreEntries(ctx, srow, { resolveMissing: false })
        : undefined;
    const sentence = toSentence(
      srow,
      markedRows,
      core,
      undefined,
      true,
      sentenceListsFor(correctionsBySid, whitelist, row.sid),
    );
    const freshByKey = new Map(
      planQuizzesFor(sentence).map((q) => [q.key, q] as const),
    );
    const corrMap = correctionsBySid.get(row.sid);
    const plan = parseCardPlan(row.plan);
    const cards = parseStoredCards(row.cards);
    let dropped: string[] = [];
    try {
      const d = JSON.parse(row.dropped) as unknown;
      if (Array.isArray(d)) {
        dropped = d.filter((x): x is string => typeof x === "string");
      }
    } catch {
      dropped = [];
    }
    const droppedSet = new Set(dropped);
    const polluted: string[] = [];
    for (const quiz of plan) {
      if (corrMap?.has(quiz.lemma.trim().toLowerCase())) continue;
      const fresh = freshByKey.get(quiz.key);
      if (!fresh) continue;
      const stored = cards.get(quiz.key);
      if (stored) {
        const correct = stored.find((o) => o.correct);
        if (correct && glossIsDictionaryAnswer(correct.text, fresh.mean)) {
          polluted.push(quiz.key);
        }
      } else if (
        droppedSet.has(quiz.key) &&
        quiz.mean.trim() === fresh.mean.trim()
      ) {
        polluted.push(quiz.key);
      }
    }
    // Examined: this sid's stored set counts as new-rule from
    // here on, whether it was already clean or has just been
    // queued — it is never examined or queued twice.
    doneSet.add(row.sid);
    doneSids.push(row.sid);
    markerDirty = true;
    if (polluted.length === 0) continue;
    const pollutedSet = new Set(polluted);
    const cardsJson: Record<string, MeaningOption[]> = {};
    for (const [k, v] of cards) {
      if (!pollutedSet.has(k)) cardsJson[k] = v;
    }
    const keptDropped = dropped.filter((k) => !pollutedSet.has(k));
    const newPlan = plan.map((q) =>
      pollutedSet.has(q.key) ? { ...q, tries: 0 } : q,
    );
    await db
      .update(schema.cardSets)
      .set({
        plan: JSON.stringify(newPlan),
        cards: JSON.stringify(cardsJson),
        dropped: JSON.stringify(keptDropped),
        status: "pending",
      })
      .where(eq(schema.cardSets.sid, row.sid));
    queued += 1;
  }
  if (markerDirty) {
    await setSettingValue(
      ctx,
      CARDGEN_SETTING_BACKFILL,
      JSON.stringify(doneSids),
    ).catch(() => undefined);
  }
  return queued;
}

interface CardGenTickResult {
  reviewFilled: number;
  newExtFilled: number;
  pendingSentences: number;
  spawned: boolean;
}

/**
 * One scheduler pass. Review pool first: while today's unchecked
 * review sentences lack prepared sets, only review jobs are
 * created (target 10 ready-or-generating). Once the review pool is
 * full — or no review sentences remain — the new + external
 * channels share a target of 5, filled in new-channel order
 * (external sentences sit ahead of the book there, as everywhere).
 * Then the meaning-authority backfill queues up to two pre-rule
 * card sets for regeneration (never a sentence he is practising
 * or about to practise — see queueMeaningBackfill). Finally, when
 * pending quizzes exist and no generator task is already
 * running, one background task is spawned for the next few
 * sentences (review first, then external, then new).
 */
async function runCardGenTick(
  ctx: Ctx,
  allowSpawn: boolean,
): Promise<CardGenTickResult> {
  const db = ctx.db<typeof schema>();
  const date = shanghaiDate();
  const plan = await ensureTodayPlan(ctx, date);

  // Housekeeping: a prepared set for a sentence that no longer
  // exists (a deleted import) is dropped, whatever its batch —
  // the sentence can never be answered, so its batch must not be
  // held open by it.
  const existing = await db.select().from(schema.cardSets);
  if (existing.length > 0) {
    const alive = await db
      .select({ sid: schema.sentences.sid })
      .from(schema.sentences)
      .where(
        inArray(
          schema.sentences.sid,
          existing.map((r) => r.sid),
        ),
      );
    const aliveSet = new Set(alive.map((r) => r.sid));
    for (const r of existing) {
      if (!aliveSet.has(r.sid)) {
        await db
          .delete(schema.cardSets)
          .where(eq(schema.cardSets.sid, r.sid));
      }
    }
  }
  const rows = await db.select().from(schema.cardSets);
  const liveBySid = new Map(
    rows.filter((r) => r.done === 0).map((r) => [r.sid, r]),
  );

  const planSids = [...plan.reviewSids, ...plan.newSids];
  const checkedToday = new Set<string>();
  if (planSids.length > 0) {
    const doneRows = await db
      .select({ sid: schema.sentenceProgress.sid })
      .from(schema.sentenceProgress)
      .where(
        and(
          inArray(schema.sentenceProgress.sid, planSids),
          eq(schema.sentenceProgress.lastSeenDate, date),
        ),
      );
    for (const r of doneRows) checkedToday.add(r.sid);
  }
  const reviewCandidates = plan.reviewSids.filter(
    (sid) => !checkedToday.has(sid),
  );
  const extraNew = await nextNewSids(ctx, plan.newSids, 60);
  const newOrder = [
    ...plan.newSids.filter((sid) => !checkedToday.has(sid)),
    ...extraNew,
  ];

  // A done set whose sentence is a candidate again is stale: its
  // cards were already answered once, and a re-practice always
  // regenerates. Deleting just that row shrinks its old batch —
  // the batch's other rows are still discarded together when
  // their sentences are answered.
  const candidateSet = new Set([...reviewCandidates, ...newOrder]);
  for (const r of rows) {
    if (r.done === 1 && candidateSet.has(r.sid)) {
      await db
        .delete(schema.cardSets)
        .where(eq(schema.cardSets.sid, r.sid));
    }
  }

  const stamp = `${date}-${Date.now().toString(36)}`;
  let reviewFilled = reviewCandidates.filter((sid) =>
    liveBySid.has(sid),
  ).length;
  let newExtFilled = newOrder.filter((sid) => liveBySid.has(sid)).length;
  const reviewTarget = Math.min(
    CARDGEN_REVIEW_TARGET,
    reviewCandidates.length,
  );

  if (reviewFilled < reviewTarget) {
    const markedRows = await loadMarkedRows(ctx);
    const cappedKeys = await loadCappedKeysForTick(ctx);
    const batch = `review-${stamp}`;
    for (const sid of reviewCandidates) {
      if (reviewFilled >= reviewTarget) break;
      if (liveBySid.has(sid)) continue;
      await createCardJob(ctx, sid, "review", batch, markedRows, cappedKeys);
      reviewFilled += 1;
    }
  } else if (newExtFilled < CARDGEN_NEWEXT_TARGET) {
    const markedRows = await loadMarkedRows(ctx);
    const cappedKeys = await loadCappedKeysForTick(ctx);
    const chapterRows = await db
      .select({
        sid: schema.sentences.sid,
        chapter: schema.sentences.chapter,
      })
      .from(schema.sentences)
      .where(inArray(schema.sentences.sid, newOrder));
    const chapterBySid = new Map(chapterRows.map((r) => [r.sid, r.chapter]));
    for (const sid of newOrder) {
      if (newExtFilled >= CARDGEN_NEWEXT_TARGET) break;
      if (liveBySid.has(sid)) continue;
      const pool = chapterBySid.get(sid) === EXT_CHAPTER ? "ext" : "new";
      await createCardJob(
        ctx,
        sid,
        pool,
        `${pool}-${stamp}`,
        markedRows,
        cappedKeys,
      );
      newExtFilled += 1;
    }
  }

  // Meaning-authority backfill: queue a few pre-rule card sets
  // for regeneration (see queueMeaningBackfill). The protected
  // set is what he is practising right now — the open session's
  // sentences, which the resume record names — plus today's
  // answered sentences (theirs are done rows, discarded with
  // their batch; the guard is belt and braces). Runs before the
  // spawn below so a set queued here joins this pass's
  // generator assignments.
  if (allowSpawn) {
    const protectedSids = new Set<string>([...checkedToday]);
    const resume = await readResume(ctx).catch(() => null);
    if (resume) {
      protectedSids.add(resume.sid);
      for (const s of resume.sids ?? []) protectedSids.add(s);
    }
    await queueMeaningBackfill(ctx, protectedSids).catch(() => 0);
  }

  // Spawn one generator task for the oldest pending work when the
  // previous task is done (or long gone) and no API backoff is in
  // effect. Single-flight by dedupeKey as a second line of defence.
  // This is the ONLY generator spawn in the artifact: since the v4
  // switch there is exactly one generation pipeline — the task
  // spawned here runs the v4 prompt 10 times in parallel per
  // sentence and saveV4Consensus stores the consensus winner,
  // filling BOTH stores (card_sets and chunk_sets) — so pending
  // chunk work counts as spawn-worthy here too, and chunk-only
  // sentences join the assignments below. The tick itself makes
  // NO model calls (it only creates jobs and spawns), so 10x
  // generation cannot slow or time out a tick; and the spawn
  // stays single-flight (spawn record + live status check +
  // dedupeKey below), so two generator tasks — and their call
  // batches — never overlap.
  let spawned = false;
  const pendingRows = await db
    .select()
    .from(schema.cardSets)
    .where(eq(schema.cardSets.status, "pending"));
  const pendingChunkRows = await db
    .select()
    .from(schema.chunkSets)
    .where(eq(schema.chunkSets.status, "pending"));
  if (
    allowSpawn &&
    (pendingRows.length > 0 || pendingChunkRows.length > 0)
  ) {
    const poolRank = (p: string): number =>
      p === "review" ? 0 : p === "ext" ? 1 : 2;
    const sorted = [...pendingRows].sort(
      (a, b) =>
        poolRank(a.pool) - poolRank(b.pool) || a.createdAt - b.createdAt,
    );
    const assignments: Array<{
      sid: string;
      en: string;
      quizzes: CardQuizPlan[];
    }> = [];
    let quizTotal = 0;
    for (const r of sorted) {
      if (assignments.length >= CARDGEN_MAX_SENTENCES_PER_TASK) break;
      const planList = parseCardPlan(r.plan);
      const cards = parseStoredCards(r.cards);
      let dropped: string[] = [];
      try {
        const d = JSON.parse(r.dropped) as unknown;
        if (Array.isArray(d)) {
          dropped = d.filter((x): x is string => typeof x === "string");
        }
      } catch {
        dropped = [];
      }
      const droppedSet = new Set(dropped);
      const remaining = planList.filter(
        (q) => !cards.has(q.key) && !droppedSet.has(q.key),
      );
      if (remaining.length === 0) continue;
      if (
        assignments.length > 0 &&
        quizTotal + remaining.length > CARDGEN_MAX_QUIZZES_PER_TASK
      ) {
        break;
      }
      assignments.push({ sid: r.sid, en: "", quizzes: remaining });
      quizTotal += remaining.length;
    }
    // Chunk-only sentences ride the same task: they carry no word
    // quizzes of their own here, but the sentence's consensus
    // winner fills their chunk_sets row through saveV4Consensus
    // (which also settles any of their word quizzes the winning
    // reply happens to cover).
    if (assignments.length < CARDGEN_MAX_SENTENCES_PER_TASK) {
      const assignedSids = new Set(assignments.map((a) => a.sid));
      const chunkOnly = [...pendingChunkRows]
        .filter((r) => !assignedSids.has(r.sid))
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const r of chunkOnly) {
        if (assignments.length >= CARDGEN_MAX_SENTENCES_PER_TASK) break;
        assignments.push({ sid: r.sid, en: "", quizzes: [] });
      }
    }
    if (assignments.length > 0) {
      const backoffRaw = await getSettingValue(ctx, CARDGEN_SETTING_BACKOFF);
      const backoffUntil = backoffRaw ? Number(backoffRaw) : 0;
      if (!Number.isFinite(backoffUntil) || Date.now() >= backoffUntil) {
        let maySpawn = true;
        const spawnRaw = await getSettingValue(ctx, CARDGEN_SETTING_SPAWN);
        if (spawnRaw) {
          try {
            const rec = JSON.parse(spawnRaw) as {
              at?: number;
              taskId?: string;
            };
            if (
              typeof rec.at === "number" &&
              typeof rec.taskId === "string" &&
              Date.now() - rec.at < CARDGEN_SPAWN_COOLDOWN_MS
            ) {
              try {
                const st = await ctx.agent.status(rec.taskId);
                if (st.status === "running" || st.status === "queued") {
                  maySpawn = false;
                }
              } catch {
                maySpawn = false;
              }
            }
          } catch {
            // A corrupt spawn record never blocks generation.
          }
        }
        if (maySpawn) {
          const srows = await db
            .select({
              sid: schema.sentences.sid,
              en: schema.sentences.en,
            })
            .from(schema.sentences)
            .where(
              inArray(
                schema.sentences.sid,
                assignments.map((a) => a.sid),
              ),
            );
          const enBySid = new Map(srows.map((r) => [r.sid, r.en]));
          for (const a of assignments) a.en = enBySid.get(a.sid) ?? "";
          const ready = assignments.filter((a) => a.en.length > 0);
          if (ready.length > 0) {
            try {
              const res = await ctx.agent.spawnTask(
                buildCardGenTaskMessage(ready),
                {
                  expectsAction: "saveV4Consensus",
                  dedupeKey: "spark-card-generator",
                },
              );
              if (res.ok) {
                spawned = true;
                await setSettingValue(
                  ctx,
                  CARDGEN_SETTING_SPAWN,
                  JSON.stringify({ at: Date.now(), taskId: res.taskId }),
                );
              }
            } catch {
              // Spawning is best-effort: pools simply stay pending
              // and the next tick (or the periodic schedule) retries.
            }
          }
        }
      }
    }
  }

  // Report the fills as they actually stand after this pass (job
  // creation is insert-or-ignore, so counting rows is the truth).
  const finalRows = await db.select().from(schema.cardSets);
  const finalLive = new Set(
    finalRows.filter((r) => r.done === 0).map((r) => r.sid),
  );
  return {
    reviewFilled: reviewCandidates.filter((sid) => finalLive.has(sid))
      .length,
    newExtFilled: newOrder.filter((sid) => finalLive.has(sid)).length,
    pendingSentences: pendingRows.length,
    spawned,
  };
}

/** The tick, run from read paths: any failure is swallowed so home
 *  and session loads can never be broken by the generator. */
async function tickCardGenQuietly(ctx: Ctx): Promise<void> {
  try {
    await runCardGenTick(ctx, true);
  } catch {
    // Generation is background work; the board comes first.
  }
}

// ---------------------------------------------------------------------------
// Chunk recognition （语块识别）
//
// Chunks and words are practised TOGETHER (the learner's rule,
// settled 2026-12-05 after a short-lived split into two entries):
// one JSON — one `items` list — is one question set. A sentence is
// shown whole, then its chunk questions and word questions are
// asked in one pass in the items' order (mixed, sentence start to
// end). `kind` only distinguishes the option formats: chunk
// options are plain Chinese meanings, word options carry a
// word-class prefix.
//
// The Spark model (spark-x2.6, the same vault-drawn key and the
// same no-max_tokens caller script as the word cards) prepares
// chunks in the background under the unified v4 prompt (see
// V4_PROMPT_TEMPLATE above): one call per sentence finds its
// IELTS chunks and words together and returns them as one JSON
// object — chunks with plain Chinese meanings and 5 plain-Chinese
// distractors (no word-class prefixes anywhere: a chunk is a
// phrase, not a word, so a prefix is meaningless and leaks the
// answer), every distractor clearly different in meaning from
// the answer and from each other. Code validates the whole set
// (segmentation must be real sentence text with at least two
// content words; distractors pass validateChunkCards), then
// combines, shuffles and judges — the model's job is content
// only, every mechanical decision is code's. Prepared chunks live
// in chunk_sets, one row per sentence; a sentence whose chunks are
// not ready yet — or whose segmentation failed — is served with
// words only and never waits. Chunk rows generated before the v4
// prompt are wiped once by the scheduler and regenerated (see
// CHUNKGEN_SETTING_RESET_V3 in runChunkGenTick).
//
// Coverage dedupe (the learner's rule): a word that appears inside
// ANY chunk of its sentence is not quizzed as a single word — the
// chunk already covers it. The rule is source-blind （真经 blank,
// in-sentence word and marked word alike) and span-based: the
// word's printed occurrence inside a chunk span drops its vocab
// meaning quiz, and in recognition mode its blank meaning question
// is skipped through recallSkipBlanks. Fill-mode blank boxes
// follow the book exactly and are untouched. The dedupe is applied
// when a WORD session is served (the chunk questions themselves
// are not attached there); in a chunk session only the chunk
// questions are attached.
// ---------------------------------------------------------------------------

interface ChunkEntry {
  key: string;
  text: string;
  mean: string;
  at: number;
  tries: number;
}

function chunkKeyOf(text: string): string {
  return `c:${text.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

/** First whole-word, case-insensitive offset of a chunk text in
 *  the sentence, -1 when it cannot be located as printed words. */
function locateChunkSpan(en: string, text: string): number {
  const needle = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!needle) return -1;
  const lower = en.toLowerCase();
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at === -1) return -1;
    const before = at > 0 ? (lower[at - 1] ?? " ") : " ";
    const after =
      at + needle.length < lower.length
        ? (lower[at + needle.length] ?? " ")
        : " ";
    if (!/[a-z]/.test(before) && !/[a-z]/.test(after)) return at;
    from = at + 1;
  }
}

function parseChunkEntries(raw: string): ChunkEntry[] {
  try {
    const parsed = JSON.parse(raw) as Array<Partial<ChunkEntry>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((p) =>
      typeof p.key === "string" &&
      typeof p.text === "string" &&
      typeof p.mean === "string" &&
      typeof p.at === "number"
        ? [
            {
              key: p.key,
              text: p.text,
              mean: p.mean,
              at: p.at,
              tries: typeof p.tries === "number" ? p.tries : 0,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

/**
 * Closed-class words that carry no chunk meaning of their own
 * (articles, pronouns, possessives, demonstratives, be-forms and
 * the purest relation words). A chunk must hold at least TWO
 * content words outside this set: "The problem" (only `problem`)
 * and "he suggests" (only `suggests`) are one content word wearing
 * dressing — a single word with an article or a pronoun subject is
 * not a meaning-whole phrase, and the learner ruled such basic
 * fragments are never worth a question. Phrasal-verb particles
 * (away, up, out, off…) deliberately count as content: "run away"
 * is a real chunk. The prompt judges IELTS difficulty beyond this
 * floor; this is only the mechanical minimum, applied identically
 * at generation time and again when serving stored rows.
 */
const CHUNK_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "of", "and", "or", "but", "nor",
  "he", "she", "it", "they", "we", "you", "i",
  "his", "her", "its", "their", "our", "your", "my",
  "him", "them", "us", "me",
  "this", "that", "these", "those",
  "is", "are", "was", "were", "be", "been", "being", "am",
]);

function chunkContentWordCount(text: string): number {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-z]+|[^a-z']+$/g, ""))
    .filter((w) => w.length > 0 && !CHUNK_FUNCTION_WORDS.has(w)).length;
}

/**
 * Code validation of one model segmentation: every accepted chunk
 * must be a real, locatable run of the sentence's own words (2–10
 * words, no punctuation shells), hold at least two content words,
 * carry a concise Chinese whole meaning, and not overlap an
 * already-accepted chunk (the longest wins a contested span).
 * Returns the accepted chunks in sentence order; an empty result
 * means the segmentation is unusable and the caller retries or
 * gives up — the sentence is never blocked.
 */
function validateChunkSegmentation(
  en: string,
  rawList: Array<{ text: string; mean: string }>,
): ChunkEntry[] {
  const candidates: Array<{
    text: string;
    mean: string;
    at: number;
    len: number;
  }> = [];
  const seenKeys = new Set<string>();
  for (const raw of rawList) {
    const text = raw.text
      .trim()
      .replace(/\s+/g, " ")
      .replace(/^[;,.!?:"“”'‘’]+|[;,.!?:"“”'‘’]+$/g, "")
      .trim();
    const mean = raw.mean.trim();
    const words = text.split(" ").filter(Boolean);
    if (words.length < 2 || words.length > 10) continue;
    if (chunkContentWordCount(text) < 2) continue;
    if (!/^[A-Za-z][A-Za-z'’-]*$/.test(words[0] ?? "")) continue;
    if (!words.every((w) => /^[A-Za-z][A-Za-z'’.-]*$/.test(w))) continue;
    const cnLen = chineseCharLen(mean);
    if (cnLen < 2 || mean.length > 30) continue;
    const key = chunkKeyOf(text);
    if (seenKeys.has(key)) continue;
    const at = locateChunkSpan(en, text);
    if (at < 0) continue;
    seenKeys.add(key);
    candidates.push({
      text: en.slice(at, at + text.length),
      mean,
      at,
      len: text.length,
    });
  }
  candidates.sort((a, b) => b.len - a.len);
  const accepted: typeof candidates = [];
  for (const c of candidates) {
    if (
      accepted.some((a) => c.at < a.at + a.len && a.at < c.at + c.len)
    ) {
      continue;
    }
    accepted.push(c);
    if (accepted.length >= 8) break;
  }
  accepted.sort((a, b) => a.at - b.at);
  return accepted.map((c) => ({
    key: chunkKeyOf(c.text),
    text: c.text,
    mean: c.mean,
    at: c.at,
    tries: 0,
  }));
}

/**
 * True when two CHUNK meanings are too close to coexist in one
 * question: one could honestly pass as the other (identical,
 * contained, or every gloss segment of one side inside the other),
 * they share a whole gloss segment, their loose forms are equal
 * (a mere rewording — 问题 vs 这个问题 is caught by containment:
 * the longer text literally contains the shorter), or one side's
 * whole Chinese text is a substring of the other's, punctuation
 * aside (the substring rule — 专注于 against the answer
 * 专注于，集中于）.
 * Chunk options
 * carry no word class, so NOTHING may separate two options except
 * a clearly different meaning — the word cards' wider
 * isNearSynonymGloss morpheme prong is deliberately NOT used here:
 * it would reject the chunk prompt's own designed confusables
 * （扇形沙地 vs 扇形水域 share the morphemes 扇形 yet are plainly
 * different concepts, exactly the near-but-different angle the
 * chunk prompt asks for).
 */
function chunkMeaningsClash(a: string, b: string): boolean {
  if (meaningDefensible(a, b)) return true;
  if (sharesGlossSegment(a, b)) return true;
  if (glossSubstringClash(a, b)) return true;
  const la = glossLooseForm(a);
  const lb = glossLooseForm(b);
  return la.length > 0 && la === lb;
}

const CHUNK_POS_PREFIX =
  /^(?:phr\.|n\.|v\.|adj\.|adv\.|prep\.|conj\.|pron\.|aux\.)\s*/i;

/**
 * Validates one chunk's five model distractor lines under the
 * CHUNK rules (never the word rules): distractors are plain
 * Chinese meanings — a word-class prefix on any line rejects the
 * set outright; no distractor may clash with the chunk's known
 * meaning or with another distractor (chunkMeaningsClash, applied
 * to EVERY pair, since no word class separates chunk options).
 * Returns
 * the six servable options — every one with an empty pos, the
 * answer built by code from the stored meaning, placement
 * shuffled by code — or null when the set breaks any rule.
 */
function validateChunkCards(
  lines: string[],
  mean: string,
  lemma: string,
): MeaningOption[] | null {
  const cleaned = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (cleaned.length !== 5) return null;
  const distractors: string[] = [];
  for (const line of cleaned) {
    if (CHUNK_POS_PREFIX.test(line)) return null;
    const text = line.replace(/[。；;，,\s]+$/u, "").trim();
    if (!text) return null;
    const cn = text.replace(/[^一-鿿]/g, "");
    if (cn.length < 1 || cn.length > 16) return null;
    distractors.push(text);
  }
  const texts = [mean, ...distractors];
  if (new Set(texts).size !== texts.length) return null;
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      const a = texts[i];
      const b = texts[j];
      if (a && b && chunkMeaningsClash(a, b)) return null;
    }
  }
  // The learner's blacklist （黑名单） binds chunk questions too:
  // both members of a pair in one set is a reject.
  if (optionsViolateBlacklist(texts.map((text) => ({ text })))) {
    return null;
  }
  // (No length-fingerprint rule since the v4 prompt switch: the
  // prompt never asks for a same-length distractor, so requiring
  // one would drop good v4 sets for a rule the model never saw.)
  const shuffled: MeaningOption[] = [
    { text: mean, lemma, pos: "", correct: true },
    ...distractors.map((t) => ({
      text: t,
      lemma: "",
      pos: "",
      correct: false,
    })),
  ];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a && b) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
}

/**
 * The no-discard build for one chunk's card set (Jay's rule,
 * 2026-12-05 — the chunk twin of buildV4WordCardsLenient): when
 * the strict chunk validation rejects the model's lines — a
 * word-class prefix on a line, two meanings that clash, an
 * over-long gloss — the lines are stored AS-IS instead of being
 * retried and then dropped. A leading word-class prefix is
 * stripped (chunk options never carry one), trailing punctuation
 * is cleaned, and the answer card is built by code from the
 * chunk's stored meaning with placement shuffled by code, exactly
 * as in the strict path. Returns null only when no servable set
 * exists at all — a line that cleans down to nothing, or two
 * options sharing one text — and only then does the standing
 * retry-then-drop fallback apply to that one chunk.
 */
function buildChunkCardsLenient(
  lines: string[],
  mean: string,
  lemma: string,
): MeaningOption[] | null {
  const cleaned = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (cleaned.length !== 5) return null;
  const distractors: string[] = [];
  for (const line of cleaned) {
    const text = line
      .replace(CHUNK_POS_PREFIX, "")
      .replace(/[。；;，,\s]+$/u, "")
      .trim();
    if (!text) return null;
    distractors.push(text);
  }
  const texts = [mean, ...distractors];
  if (new Set(texts).size !== texts.length) return null;
  // The blacklist （黑名单） binds here too, as in the word build:
  // a set holding both members of a pair is not storable. The
  // substring rule binds for the same reason: a distractor that
  // is part of the chunk's meaning (or contains it) can never be
  // served fairly.
  if (optionsViolateBlacklist(texts.map((text) => ({ text })))) {
    return null;
  }
  if (distractors.some((t) => glossSubstringClash(t, mean))) {
    return null;
  }
  const shuffled: MeaningOption[] = [
    { text: mean, lemma, pos: "", correct: true },
    ...distractors.map((t) => ({
      text: t,
      lemma: "",
      pos: "",
      correct: false,
    })),
  ];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a && b) {
      shuffled[i] = b;
      shuffled[j] = a;
    }
  }
  return shuffled;
}

/**
 * Parses the chunk prompt v1 output blocks:
 *   语块：<chunk text>
 *   意思：<whole Chinese meaning>
 *   干扰项：
 *   - <distractor 1>
 *   … (5 bullets)
 * Tolerant of full/half-width colons and bullet variants; a block
 * is kept when it names a chunk and a meaning — the distractor
 * count and quality are validateChunkCards' job, not the parser's.
 */
interface RawChunkBlock {
  text: string;
  mean: string;
  distractors: string[];
}

function parseChunkBlocks(lines: string[]): RawChunkBlock[] {
  const blocks: RawChunkBlock[] = [];
  let current: RawChunkBlock | null = null;
  let inDistractors = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const chunkHead = /^语块\s*[:：]\s*(.+)$/.exec(line);
    if (chunkHead) {
      current = { text: (chunkHead[1] ?? "").trim(), mean: "", distractors: [] };
      blocks.push(current);
      inDistractors = false;
      continue;
    }
    const meanLine = /^意思\s*[:：]\s*(.+)$/.exec(line);
    if (meanLine && current) {
      current.mean = (meanLine[1] ?? "").trim();
      inDistractors = false;
      continue;
    }
    if (/^干扰项\s*[:：]?\s*$/.test(line)) {
      inDistractors = true;
      continue;
    }
    if (current && inDistractors) {
      const text = line.replace(/^[-－•·]\s*/, "").trim();
      if (text) current.distractors.push(text);
    }
  }
  return blocks.filter((b) => b.text && b.mean);
}

/**
 * The last-mile check on a STORED chunk card set before it is
 * served: six cards, exactly one correct, the correct card IS the
 * chunk's stored meaning, no empty or duplicated text. Structure
 * first — since the no-discard rule (2026-12-05) a set whose
 * distractor meanings clash is still the model's set and is
 * served as stored; quality no longer gates serving, only
 * presentability does — with two fairness exceptions that DO
 * gate serving below: the blacklist and the substring rule.
 * A set that fails is never served — the quiz falls back to
 * rule-generated cards for this load.
 * (Sets written by either chunk builder pass by construction;
 * this guards rows written any other way.)
 */
function chunkCardsServable(
  options: MeaningOption[],
  mean: string,
): boolean {
  if (options.length !== 6) return false;
  const correct = options.filter((o) => o.correct);
  if (correct.length !== 1) return false;
  if ((correct[0]?.text ?? "").trim() !== mean.trim()) return false;
  const texts = options.map((o) => o.text.trim());
  if (texts.some((t) => !t)) return false;
  if (new Set(texts).size !== texts.length) return false;
  // The learner's blacklist （黑名单） is a serve-time invariant
  // too: a pair he added after this set was stored still keeps the
  // two words out of one question — the set falls back to the
  // rule-generated cards for this load.
  if (optionsViolateBlacklist(options)) return false;
  // The substring rule （子串规则） is a serve-time invariant the
  // same way: a stored set whose distractor is part of the
  // chunk's meaning (or contains it) predates the rule or slipped
  // in before it — it is not served either.
  if (optionsViolateSubstring(options)) return false;
  return true;
}

/** Rule-generated fallback cards for a chunk whose model card set
 *  is not ready (or was dropped, or failed the serve-time check):
 *  the LEGACY tiered distractor machinery — never the structured
 *  word-card design, whose same-meaning different-word-class trap
 *  is exactly what chunk questions must not contain. The legacy
 *  picker already rejects any distractor that is a near-synonym of
 *  the answer or clashes with another distractor, so its sets obey
 *  the chunk rule that every option's meaning is clearly different.
 *  Every option's pos is stripped: chunk options show the Chinese
 *  meaning only. */
function buildChunkFallbackChoices(
  sid: string,
  chapter: string,
  subset: string,
  chunk: ChunkEntry,
  surface: string,
  vocabLemmas: ReadonlySet<string>,
): MeaningOption[] {
  const pseudo: Blank = {
    answer: surface,
    lemma: chunk.text,
    pos: "phr.",
    mean: chunk.mean,
    ph: "",
    pg: "",
  };
  const quizSid = `${sid}#chunk#${chunk.key}`;
  const options = meaningChoices(
    quizSid,
    chapter,
    subset,
    [pseudo],
    vocabLemmas,
  )[0];
  const base =
    options ?? [{ text: chunk.mean, lemma: chunk.text, pos: "", correct: true }];
  return base.map((o) => ({ ...o, pos: "" }));
}

/**
 * Attaches prepared chunks to session sentences and applies the
 * coverage dedupe (see the section note). There is ONE practice
 * entry now: a sentence's chunk quizzes AND word quizzes are
 * attached together and asked in one pass, in the stored items
 * order (sentence position order). The dedupe still applies:
 * vocab quizzes whose word's printed span overlaps a chunk span
 * are dropped (the chunk already asks that stretch as one unit),
 * and — for recognition-effective sentences — blank questions
 * whose span overlaps a chunk span join recallSkipBlanks. Served
 * chunks pass the same guards whatever their row's vintage: the
 * content-word floor, the stored-card servability check (a
 * failing set falls back to rule cards), and every option's pos
 * stripped — chunk options show meanings only (the `kind` split:
 * chunk options are plain Chinese, word options carry 词性）.
 */
async function attachChunkQuizzes(
  ctx: Ctx,
  sentences: ReturnType<typeof toSentence>[],
  recallMode: boolean,
  whitelistChunks: ReadonlyArray<WhitelistRow> = [],
): Promise<void> {
  if (sentences.length === 0) return;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.chunkSets)
    .where(
      inArray(
        schema.chunkSets.sid,
        sentences.map((s) => s.sid),
      ),
    );
  if (rows.length === 0 && whitelistChunks.length === 0) return;
  const bySid = new Map(rows.map((r) => [r.sid, r]));
  for (const s of sentences) {
    const row = bySid.get(s.sid);
    const storedChunks = row
      ? parseChunkEntries(row.chunks).filter(
          (c) => chunkContentWordCount(c.text) >= 2,
        )
      : [];
    // Whitelist chunks （白名单语块）: a chunk he asked to be
    // examined joins this sentence's quizzes whenever its text is
    // locatable here and no stored chunk already covers it. It
    // carries no model cards — the rule-generated fallback below
    // deals its question, with his stored meaning as the answer.
    const extras: ChunkEntry[] = [];
    for (const w of whitelistChunks) {
      const text = w.text.trim().replace(/\s+/g, " ");
      if (!text || !w.mean) continue;
      const key = chunkKeyOf(text);
      if (storedChunks.some((c) => c.key === key)) continue;
      if (extras.some((c) => c.key === key)) continue;
      const at = locateChunkSpan(s.en, text);
      if (at < 0) continue;
      extras.push({
        key,
        text: s.en.slice(at, at + text.length),
        mean: w.mean,
        at,
        tries: 0,
      });
    }
    const chunks = [...storedChunks, ...extras].sort(
      (a, b) => a.at - b.at,
    );
    if (chunks.length === 0) continue;
    const cards = row
      ? parseStoredCards(row.cards)
      : new Map<string, MeaningOption[]>();
    const vocabLemmas = new Set<string>([
      ...s.vocab.map((v) => v.lemma.trim().toLowerCase()),
      ...s.blanks.map((b) => b.lemma.trim().toLowerCase()),
    ]);
    s.chunkQuizzes = chunks.map((c) => {
      const surface = s.en.slice(c.at, c.at + c.text.length) || c.text;
      const stored = cards.get(c.key);
      return {
        key: c.key,
        lemma: c.text.trim().toLowerCase().replace(/\s+/g, " "),
        text: surface,
        mean: c.mean,
        at: c.at,
        choices:
          stored && chunkCardsServable(stored, c.mean)
            ? stored.map((o) => ({ ...o, pos: "" }))
            : buildChunkFallbackChoices(
                s.sid,
                s.chapter,
                s.subset,
                c,
                surface,
                vocabLemmas,
              ),
      };
    });
    // The stored unified items order rides along (chunk row first;
    // the card row's copy is attached in loadSentences when this
    // row carries none).
    if (row) {
      try {
        const order = JSON.parse(row.itemOrder) as unknown;
        if (Array.isArray(order)) {
          s.itemOrder = order.filter(
            (x): x is string => typeof x === "string",
          );
        }
      } catch {
        // A corrupt order is no order — position order takes over.
      }
    }
    const spans = chunks.map((c) => ({
      start: c.at,
      end: c.at + c.text.length,
    }));
    const overlaps = (start: number, end: number): boolean =>
      spans.some((sp) => start < sp.end && sp.start < end);
    const entryByLemma = new Map(
      s.vocab
        .filter((v) => !v.blanked)
        .map((v) => [v.lemma.trim().toLowerCase(), v] as const),
    );
    s.vocabQuizzes = s.vocabQuizzes.filter((q) => {
      const e = entryByLemma.get(q.lemma.trim().toLowerCase());
      if (!e || e.at < 0 || e.surface.length === 0) return true;
      return !overlaps(e.at, e.at + e.surface.length);
    });
    if (recallMode || s.chapter === EXT_CHAPTER) {
      const located = locateBlankSpans(s.en, s.blanks);
      const skip = new Set(s.recallSkipBlanks);
      s.blanks.forEach((_, i) => {
        const span = located[i];
        if (span && overlaps(span.start, span.end)) skip.add(i);
      });
      s.recallSkipBlanks = [...skip].sort((a, b) => a - b);
    }
  }
}

// ---------------------------------------------------------------------------
// The chunk job scheduler: same pool shape as the card scheduler
// (review pool first, target 10 covered sentences; then new +
// external, target 5). It only creates chunk jobs and tidies
// finished ones — it NEVER spawns a generator task. Since the v4
// switch there is one generation pipeline: the card scheduler's
// task generates each sentence by 10-run consensus voting and
// saveV4Consensus fills chunk_sets alongside card_sets, so
// pending chunk rows are picked up by the card tick (it merges
// chunk-only sentences into its own assignments). Jobs are also
// created lazily for any
// sentence a session actually loads, so a practised sentence is
// segmented soon after it is first practised.
// ---------------------------------------------------------------------------

const CHUNKGEN_REVIEW_TARGET = 10;
const CHUNKGEN_NEWEXT_TARGET = 5;
const CHUNKGEN_SETTING_SPAWN = "chunkgen_spawn_v1";
const CHUNKGEN_SETTING_BACKOFF = "chunkgen_backoff_v1";
// One-time reset marker for the chunk prompt v1 switch (2026-12-05):
// chunk rows generated under the old flow — segmentation with no
// IELTS-difficulty filter, distractor cards written by the WORD
// prompt — are deleted once and regenerated under the chunk rules.
// chunk_sets is a generated cache (like card_sets), never learner
// data: attempts, progress and marked words are untouched.
const CHUNKGEN_SETTING_RESET_V2 = "chunkgen_prompt_reset_v2";
// One-time reset marker for the v4 prompt switch (2026-12-05):
// chunk rows generated under the chunk prompt v1 are deleted once
// and regenerated from the unified v4 JSON output. chunk_sets is
// a generated cache, never learner data — attempts, progress,
// marked words and card_sets are untouched.
const CHUNKGEN_SETTING_RESET_V3 = "chunkgen_prompt_reset_v3";

async function createChunkJob(ctx: Ctx, sid: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.chunkSets)
    .values({
      sid,
      chunks: "[]",
      cards: "{}",
      dropped: "[]",
      status: "pending",
      segTries: 0,
      createdAt: Date.now(),
    })
    .onConflictDoNothing();
}

/** Jobs for sentences a session is about to practise, so their
 *  chunks start generating even when the sentence reached the
 *  board outside the daily plan (wrong-book retry, external set). */
async function ensureChunkJobs(ctx: Ctx, sids: string[]): Promise<void> {
  if (sids.length === 0) return;
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select({ sid: schema.chunkSets.sid })
    .from(schema.chunkSets)
    .where(inArray(schema.chunkSets.sid, sids));
  const have = new Set(existing.map((r) => r.sid));
  for (const sid of sids) {
    if (!have.has(sid)) await createChunkJob(ctx, sid);
  }
}

// (The chunk prompt v1 that used to live here was replaced on
// 2026-12-05 by the unified v4 prompt — see V4_PROMPT_TEMPLATE
// above: one call per sentence now segments the chunks AND picks
// the words, and returns both as one JSON object.)

interface ChunkGenTickResult {
  reviewFilled: number;
  newExtFilled: number;
  pendingSentences: number;
  spawned: boolean;
}

/**
 * One scheduler pass for chunk jobs. Review candidates first
 * (target 10 sentences holding a chunk row), then the new +
 * external order (target 5) once the review pool is covered. A
 * sentence counts as covered when it holds ANY chunk row — ready,
 * pending or failed (a failed segmentation is terminal: the
 * sentence is skipped, never retried by the scheduler). This pass
 * spawns NOTHING: generation belongs to the single v4 pipeline in
 * runCardGenTick, whose task fills chunk_sets through
 * saveV4Consensus — this pass only creates the jobs and marks
 * rows that are already complete in everything but name.
 */
async function runChunkGenTick(ctx: Ctx): Promise<ChunkGenTickResult> {
  const db = ctx.db<typeof schema>();
  const date = shanghaiDate();

  // One-time reset for the chunk prompt v1 switch: every chunk row
  // written by the old two-stage flow (word-prompt distractor
  // cards, unfiltered basic chunks like "The problem") is wiped,
  // along with the old spawn/backoff state, so the whole pool
  // regenerates under the chunk rules. Runs exactly once — the
  // flag lives in settings — and never touches learner data.
  const resetDone = await getSettingValue(ctx, CHUNKGEN_SETTING_RESET_V2);
  if (!resetDone) {
    await db.delete(schema.chunkSets);
    await db
      .delete(schema.settings)
      .where(
        inArray(schema.settings.key, [
          CHUNKGEN_SETTING_SPAWN,
          CHUNKGEN_SETTING_BACKOFF,
        ]),
      );
    await setSettingValue(ctx, CHUNKGEN_SETTING_RESET_V2, "1");
  }

  // One-time reset for the v4 prompt switch: chunk rows written
  // under the chunk prompt v1 are wiped once (with the spawn /
  // backoff state) so the pool regenerates from v4 JSON output.
  const resetV3Done = await getSettingValue(ctx, CHUNKGEN_SETTING_RESET_V3);
  if (!resetV3Done) {
    await db.delete(schema.chunkSets);
    await db
      .delete(schema.settings)
      .where(
        inArray(schema.settings.key, [
          CHUNKGEN_SETTING_SPAWN,
          CHUNKGEN_SETTING_BACKOFF,
        ]),
      );
    await setSettingValue(ctx, CHUNKGEN_SETTING_RESET_V3, "1");
  }

  const plan = await ensureTodayPlan(ctx, date);

  // Housekeeping: a chunk row for a deleted sentence is dropped.
  const existing = await db.select().from(schema.chunkSets);
  if (existing.length > 0) {
    const alive = await db
      .select({ sid: schema.sentences.sid })
      .from(schema.sentences)
      .where(
        inArray(
          schema.sentences.sid,
          existing.map((r) => r.sid),
        ),
      );
    const aliveSet = new Set(alive.map((r) => r.sid));
    for (const r of existing) {
      if (!aliveSet.has(r.sid)) {
        await db
          .delete(schema.chunkSets)
          .where(eq(schema.chunkSets.sid, r.sid));
      }
    }
  }
  const rows = await db.select().from(schema.chunkSets);
  const covered = new Set(rows.map((r) => r.sid));

  const planSids = [...plan.reviewSids, ...plan.newSids];
  const checkedToday = new Set<string>();
  if (planSids.length > 0) {
    const doneRows = await db
      .select({ sid: schema.sentenceProgress.sid })
      .from(schema.sentenceProgress)
      .where(
        and(
          inArray(schema.sentenceProgress.sid, planSids),
          eq(schema.sentenceProgress.lastSeenDate, date),
        ),
      );
    for (const r of doneRows) checkedToday.add(r.sid);
  }
  const reviewCandidates = plan.reviewSids.filter(
    (sid) => !checkedToday.has(sid),
  );
  const extraNew = await nextNewSids(ctx, plan.newSids, 60);
  const newOrder = [
    ...plan.newSids.filter((sid) => !checkedToday.has(sid)),
    ...extraNew,
  ];

  let reviewFilled = reviewCandidates.filter((sid) =>
    covered.has(sid),
  ).length;
  let newExtFilled = newOrder.filter((sid) => covered.has(sid)).length;
  const reviewTarget = Math.min(
    CHUNKGEN_REVIEW_TARGET,
    reviewCandidates.length,
  );
  if (reviewFilled < reviewTarget) {
    for (const sid of reviewCandidates) {
      if (reviewFilled >= reviewTarget) break;
      if (covered.has(sid)) continue;
      await createChunkJob(ctx, sid);
      covered.add(sid);
      reviewFilled += 1;
    }
  } else if (newExtFilled < CHUNKGEN_NEWEXT_TARGET) {
    for (const sid of newOrder) {
      if (newExtFilled >= CHUNKGEN_NEWEXT_TARGET) break;
      if (covered.has(sid)) continue;
      await createChunkJob(ctx, sid);
      covered.add(sid);
      newExtFilled += 1;
    }
  }

  // Housekeeping only — NO spawn here (see the pass docstring):
  // a pending row whose chunks already all hold cards (or are
  // dropped) is complete in everything but name, so mark it ready
  // instead of leaving it for a model call. Every other pending
  // row is generated by the card scheduler's single v4 task.
  const pendingRows = (await db
    .select()
    .from(schema.chunkSets)
    .where(eq(schema.chunkSets.status, "pending")))
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const r of pendingRows) {
    const chunks = parseChunkEntries(r.chunks);
    if (chunks.length === 0) continue;
    const cards = parseStoredCards(r.cards);
    let dropped: string[] = [];
    try {
      const d = JSON.parse(r.dropped) as unknown;
      if (Array.isArray(d)) {
        dropped = d.filter((x): x is string => typeof x === "string");
      }
    } catch {
      dropped = [];
    }
    const droppedSet = new Set(dropped);
    if (chunks.every((c) => cards.has(c.key) || droppedSet.has(c.key))) {
      await db
        .update(schema.chunkSets)
        .set({ status: "ready" })
        .where(eq(schema.chunkSets.sid, r.sid));
    }
  }

  const finalRows = await db.select().from(schema.chunkSets);
  const finalCovered = new Set(finalRows.map((r) => r.sid));
  return {
    reviewFilled: reviewCandidates.filter((sid) => finalCovered.has(sid))
      .length,
    newExtFilled: newOrder.filter((sid) => finalCovered.has(sid)).length,
    pendingSentences: pendingRows.length,
    spawned: false,
  };
}

/** The chunk tick, run from read paths: failures are swallowed so
 *  home and session loads can never be broken by the generator. */
async function tickChunkGenQuietly(ctx: Ctx): Promise<void> {
  try {
    await runChunkGenTick(ctx);
  } catch {
    // Generation is background work; the board comes first.
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const okResponse = z.object({ ok: z.literal(true) });

const markWordResponse = z.object({
  ok: z.literal(true),
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
  custom: z.boolean(),
  fromDict: z.boolean(),
  // Model review of a learner-picked phrase (markPhrase only):
  // suspect=true means the picked words probably do NOT form a real
  // phrase; the row is stored flagged so the learner can confirm or
  // delete it instead of silently learning a wrong unit.
  suspect: z.boolean(),
  suspectReason: z.string(),
});

const lookupWordResponse = z.object({
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
  custom: z.boolean(),
  fromDict: z.boolean(),
  marked: z.boolean(),
  // The learner's own note on this word, when he has written one
  // (notes follow the word, keyed by its canonical lemma).
  note: z.string().nullable(),
  // Other senses of the same lemma elsewhere in the bank, when the
  // resolved entry is a bank word with more than one printed sense.
  altSenses: z.array(z.object({ pos: z.string(), mean: z.string() })),
});

const wordLookupSchema = z.object({
  lemma: z.string(),
  pos: z.string(),
  mean: z.string(),
  ph: z.string(),
});

/**
 * Resolves a tapped word to its bank entry, if it is one of the bank's
 * words in any printed form: the token itself or one of its stemmed
 * candidates (villages → village) must be a bank lemma.
 */
function resolveBankEntry(word: string): VocabEntry | undefined {
  let token = word.trim().toLowerCase();
  if (token.endsWith("'s")) token = token.slice(0, -2);
  else if (token.endsWith("'")) token = token.slice(0, -1);
  for (const cand of stemCandidates(token)) {
    const entry = VOCAB_INDEX.get(cand);
    if (entry) return entry;
  }
  return undefined;
}

/**
 * Resolves a tapped PHRASE (two or more words, in any printed form —
 * "held in", "ran away", "filters them out") to its phrase entry:
 * the first token's verb candidates name the canonical phrase and
 * the remaining tokens must be its tail, contiguous or with a short
 * object gap. Returns undefined when the input is not a known phrase.
 */
function resolvePhraseEntry(phrase: string): VocabEntry | undefined {
  // Construction families first (anchor constructions, be-collocations,
  // fixed phrases): their canonical form may differ from the printed
  // one, and none of them is found by the verb-phrase machinery below.
  const construction = resolveConstructionEntry(phrase);
  if (construction) return construction;
  const parts = phrase
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const first = parts[0] as string;
  let token = first;
  if (token.endsWith("'s")) token = token.slice(0, -2);
  else if (token.endsWith("'")) token = token.slice(0, -1);
  const rest = parts.slice(1);
  for (const verb of phraseVerbCandidates(token)) {
    for (const spec of PHRASES_BY_VERB.get(verb) ?? []) {
      if (
        rest.length === spec.tail.length &&
        rest.every((w, k) => w === spec.tail[k])
      ) {
        return spec.entry;
      }
      // Separable printed form: verb + object + tail ("held his
      // feelings in") — the tail must END the input.
      if (
        spec.separable &&
        rest.length > spec.tail.length &&
        spec.tail.every(
          (w, k) => rest[rest.length - spec.tail.length + k] === w,
        )
      ) {
        return spec.entry;
      }
    }
  }
  return undefined;
}

interface ResolvedWord {
  entry: VocabEntry;
  custom: boolean;
  /** True when the entry came from the book HTML's bundled dictionary. */
  fromDict: boolean;
  marked: boolean;
}

/**
 * Free dictionary APIs, consulted only when every local source has
 * missed (they sit between the word_lookups cache and the model
 * fallback in resolveWordEntry). Both are free with no key:
 *   primary  小小 API  GET https://v2.xxapi.cn/api/englishwords?word=X
 *     → { code: 200, data: { word, ukphone, usphone,
 *         translations: [{ pos, tran_cn }], synonyms: [{ pos, tran }] } }
 *     a miss is { code: -2, data: [] }.
 *   fallback 澄曜 API  GET https://api.ruseo.cn/api/dictionary?word=X
 *     → { code: 0, data: { success: true, word,
 *         phonetic: { british, american },
 *         definitions: "adj.漂亮的,可爱的; adv.相当地" } }
 *     a miss is data.success === false.
 * Each call is capped at 3s: a hung API must never stall the word
 * popup — any failure (timeout, HTTP error, bad JSON, no gloss)
 * simply moves on to the next source.
 */
const DICT_API_TIMEOUT_MS = 3000;

async function fetchDictJson(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DICT_API_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return undefined;
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 小小 API (primary): phonetic + per-pos Chinese translations. */
async function lookupViaXxapi(word: string): Promise<VocabEntry | undefined> {
  const json = asRecord(
    await fetchDictJson(
      `https://v2.xxapi.cn/api/englishwords?word=${encodeURIComponent(word)}`,
    ),
  );
  const data = json ? asRecord(json.data) : undefined;
  if (!data) return undefined;
  let pos = "";
  const glosses: string[] = [];
  const translations = Array.isArray(data.translations)
    ? data.translations
    : [];
  for (const t of translations) {
    const rec = asRecord(t);
    if (!rec) continue;
    const tran = asString(rec.tran_cn);
    if (!tran) continue;
    if (!pos) pos = asString(rec.pos);
    glosses.push(tran);
  }
  if (glosses.length === 0) {
    // No translation rows: fall back to the synonym groups' glosses.
    const synonyms = Array.isArray(data.synonyms) ? data.synonyms : [];
    for (const s of synonyms) {
      const rec = asRecord(s);
      if (!rec) continue;
      const tran = asString(rec.tran);
      if (!tran) continue;
      if (!pos) pos = asString(rec.pos);
      glosses.push(tran);
    }
  }
  const mean = glosses.join("；");
  if (!mean) return undefined;
  const rawPh = asString(data.ukphone) || asString(data.usphone);
  return {
    lemma: asString(data.word).toLowerCase() || word,
    pos: pos && !pos.endsWith(".") ? `${pos}.` : pos,
    mean,
    ph: rawPh ? `/${rawPh.replace(/^['‘]/, "ˈ")}/` : "",
  };
}

/** 澄曜 API (fallback): phonetic + a pos-prefixed definitions string. */
async function lookupViaRuseo(word: string): Promise<VocabEntry | undefined> {
  const json = asRecord(
    await fetchDictJson(
      `https://api.ruseo.cn/api/dictionary?word=${encodeURIComponent(word)}`,
    ),
  );
  const data = json ? asRecord(json.data) : undefined;
  if (!data || data.success !== true) return undefined;
  const definitions = asString(data.definitions);
  if (!definitions) return undefined;
  // "adj.漂亮的,可爱的; adv.相当地" — split the senses, take the
  // first sense's pos as the entry's, and keep every sense's gloss.
  let pos = "";
  const glosses: string[] = [];
  for (const seg of definitions.split(/[;；]/)) {
    const m = seg.trim().match(/^([a-zA-Z]+\.)\s*(.*)$/);
    if (m) {
      if (!pos) pos = m[1] as string;
      if (m[2]) glosses.push(m[2]);
    } else if (seg.trim()) {
      glosses.push(seg.trim());
    }
  }
  const mean = glosses.join("；");
  if (!mean) return undefined;
  const phonetic = asRecord(data.phonetic);
  const rawPh = phonetic
    ? (asString(phonetic.american) || asString(phonetic.british)).replace(
        /^\[|\]$/g,
        "",
      )
    : "";
  return {
    lemma: asString(data.word).toLowerCase() || word,
    pos,
    mean,
    ph: rawPh ? `/${rawPh}/` : "",
  };
}

/**
 * Tries the free dictionary APIs for the word's candidate forms
 * (the printed token first, then its stemmed candidates — the APIs
 * only know base forms, so "villages" must also try "village").
 * 小小 first for every form; 澄曜 only when 小小 missed them all.
 */
async function lookupViaFreeDictApis(
  cands: string[],
): Promise<VocabEntry | undefined> {
  const forms = [...new Set(cands.map((c) => c.trim().toLowerCase()))]
    .filter(Boolean)
    .slice(0, 3);
  for (const form of forms) {
    const hit = await lookupViaXxapi(form);
    if (hit) return hit;
  }
  for (const form of forms) {
    const hit = await lookupViaRuseo(form);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Resolves any tapped word to a displayable dictionary entry:
 *   1. the bank's own entry, when the word is a bank word;
 *   2. the stored marked entry, when it was marked before;
 *   3. the book HTML's bundled dictionary (dictionary.json), when the
 *      word is in it with a Chinese gloss — the instant local table
 *      the original index.html consulted, so almost every tap is
 *      answered from book data with no model call;
 *   4. the cached lookup, when it was looked up before;
 *   5. the free dictionary APIs （小小 primary, 澄曜 fallback — see
 *      lookupViaFreeDictApis), each capped at 3s; a hit is cached in
 *      word_lookups exactly like a model lookup, so a word costs at
 *      most one API call ever;
 *   6. a fresh dictionary lookup by the model in the sentence's
 *      context, cached in word_lookups (a lookup alone never marks
 *      the word — only markWord copies the entry into marked_words).
 *      Only words every cheaper source missed reach this step.
 */
async function resolveWordEntry(
  ctx: Ctx,
  word: string,
  sid?: string,
): Promise<ResolvedWord> {
  const db = ctx.db<typeof schema>();
  // A phrase is resolved as a whole before anything else: its
  // meaning is the phrase's, never its first word's (held in is not
  // hold). A phrase already marked returns its stored entry.
  if (/\s/.test(word.trim())) {
    const phraseEntry = resolvePhraseEntry(word);
    if (phraseEntry) {
      const rows = await db
        .select()
        .from(schema.markedWords)
        .where(eq(schema.markedWords.lemma, phraseEntry.lemma));
      const stored = rows[0];
      if (stored) {
        return {
          entry: {
            lemma: stored.lemma,
            pos: stored.pos,
            mean: stored.mean,
            ph: stored.ph,
          },
          custom: stored.custom === 1,
          fromDict: false,
          marked: true,
        };
      }
      return { entry: phraseEntry, custom: true, fromDict: false, marked: false };
    }
  }
  const bankEntry = resolveBankEntry(word);
  if (bankEntry) {
    const allMarked = await db.select().from(schema.markedWords);
    const bankKey = bankEntry.lemma.trim().toLowerCase();
    const marked = allMarked.some((r) => {
      const rk = r.lemma.trim().toLowerCase();
      return (
        rk === bankKey ||
        markedMatchKeys(r.lemma, r.pos).includes(bankKey)
      );
    });
    return { entry: bankEntry, custom: false, fromDict: false, marked };
  }

  let token = word.trim().toLowerCase();
  if (token.endsWith("'s")) token = token.slice(0, -2);
  const cands = stemCandidates(token);

  const markedRows = await db.select().from(schema.markedWords);
  // A stored row counts however the word was tapped: the row may be
  // stored under another form of the same word ("smaller" in the
  // book, "small" tapped here), so after the exact-candidate pass a
  // form-family pass runs — the popup then shows the word as already
  // in the book, and re-marking bumps the SAME row instead of
  // storing a second form of it.
  const storedMarked =
    markedRows.find((r) =>
      cands.includes(r.lemma.trim().toLowerCase()),
    ) ??
    markedRows.find((r) =>
      markedMatchKeys(r.lemma, r.pos).some((k) => cands.includes(k)),
    );
  if (storedMarked) {
    return {
      entry: {
        lemma: storedMarked.lemma,
        pos: storedMarked.pos,
        mean: storedMarked.mean,
        ph: storedMarked.ph,
      },
      custom: storedMarked.custom === 1,
      fromDict: false,
      marked: true,
    };
  }

  const dictEntry = resolveDictEntry(word);
  if (dictEntry && dictEntry.mean.trim()) {
    return { entry: dictEntry, custom: true, fromDict: true, marked: false };
  }

  const cachedRows = await db.select().from(schema.wordLookups);
  for (const cand of cands) {
    const cached = cachedRows.find(
      (r) => r.lemma.trim().toLowerCase() === cand,
    );
    if (cached) {
      return {
        entry: {
          lemma: cached.lemma,
          pos: cached.pos,
          mean: cached.mean,
          ph: cached.ph,
        },
        custom: true,
        fromDict: false,
        marked: false,
      };
    }
  }

  const apiEntry = await lookupViaFreeDictApis(cands);
  if (apiEntry) {
    // The APIs gloss the word's general dictionary sense, not its
    // sense in this sentence — that is the trade for 28–88ms instead
    // of a model call, and it is fine here: the learner looks words
    // up AFTER answering, with the sentence's translation on screen.
    const bankForApiLemma = VOCAB_INDEX.get(apiEntry.lemma);
    if (bankForApiLemma) {
      const rows = await db
        .select({ lemma: schema.markedWords.lemma })
        .from(schema.markedWords)
        .where(eq(schema.markedWords.lemma, bankForApiLemma.lemma));
      return { entry: bankForApiLemma, custom: false, fromDict: false, marked: rows.length > 0 };
    }
    const entry: VocabEntry = {
      lemma: apiEntry.lemma,
      // The bundled dictionary's phonetic/pos fill any gap the API
      // left, exactly as they do for the model fallback below.
      pos: apiEntry.pos || dictEntry?.pos || "",
      mean: apiEntry.mean,
      ph: apiEntry.ph || dictEntry?.ph || "",
    };
    await db
      .insert(schema.wordLookups)
      .values({
        lemma: entry.lemma,
        pos: entry.pos,
        mean: entry.mean,
        ph: entry.ph,
      })
      .onConflictDoNothing({ target: schema.wordLookups.lemma });
    return { entry, custom: true, fromDict: false, marked: false };
  }

  let sentenceRow: SentenceRow | undefined;
  if (sid) {
    const sRows = await db
      .select()
      .from(schema.sentences)
      .where(eq(schema.sentences.sid, sid));
    sentenceRow = sRows[0];
  }
  const looked = await ctx.inference.complete(
    `A Chinese IELTS learner tapped an English word they don't know in a practice sentence. Give the dictionary entry for the word AS USED IN THIS SENTENCE.\n\nWord as printed: "${word.trim()}"\nSentence: "${sentenceRow?.en ?? ""}"\nThe sentence's Chinese translation: "${sentenceRow?.cn ?? ""}"\n\nlemma is the word's base dictionary form (went → go, villages → village); for a phrase, the phrase itself. pos is the part of speech in this sentence, abbreviated the way Chinese English textbooks print it (n. / v. / adj. / adv. / prep. / conj.). mean is the Chinese meaning in this sentence, in the terse exam-gloss style of a Chinese vocabulary book (for example: 大气层，大气圈；气氛) — the meaning only, no example sentences, no English. ph is the IPA transcription between slashes (for example /ˈætməsfɪə/); use an empty string if you are not confident of it.`,
    { schema: wordLookupSchema, timeout_secs: 30 },
  );
  const lemma = looked.lemma.trim();
  const mean = looked.mean.trim();
  if (!lemma || !mean) {
    throw new Error("这个词的意思没查到，待会儿再点一次试试。");
  }
  const bankForLemma = VOCAB_INDEX.get(lemma.toLowerCase());
  if (bankForLemma) {
    const rows = await db
      .select({ lemma: schema.markedWords.lemma })
      .from(schema.markedWords)
      .where(eq(schema.markedWords.lemma, bankForLemma.lemma));
    return { entry: bankForLemma, custom: false, fromDict: false, marked: rows.length > 0 };
  }
  const entry: VocabEntry = {
    lemma,
    pos: looked.pos.trim() || dictEntry?.pos || "",
    mean,
    // The bundled dictionary's phonetic wins when the lookup came back
    // without one (its entries carry phonetics even without a gloss).
    ph: looked.ph.trim() || dictEntry?.ph || "",
  };
  await db
    .insert(schema.wordLookups)
    .values({
      lemma: entry.lemma,
      pos: entry.pos,
      mean: entry.mean,
      ph: entry.ph,
    })
    .onConflictDoNothing({ target: schema.wordLookups.lemma });
  return { entry, custom: true, fromDict: false, marked: false };
}

/** The word_lookups cache as a lemma → entry map. */
async function loadLookupCache(
  ctx: Ctx,
): Promise<Map<string, VocabEntry>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.wordLookups);
  const map = new Map<string, VocabEntry>();
  for (const r of rows) {
    const key = r.lemma.trim().toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, { lemma: r.lemma, pos: r.pos, mean: r.mean, ph: r.ph });
    }
  }
  return map;
}

/**
 * Resolves the core-word entries of one imported sentence (at most
 * 4, in sentence order) for toSentence's `extra` channel. Candidates
 * come from coreCandidates (selection by core-ness: surface filters
 * only). Each candidate's gloss comes from, in order:
 *   1. the bundled dictionary, exactly as the core scan always did
 *      (bank-covered lemmas and function words are skipped — the
 *      bank's own matching covers the former);
 *   2. for a candidate NO word list glosses — description is in
 *      neither the bank nor the bundled dictionary — the
 *      word_lookups cache, or, when `resolveMissing` is set
 *      (session loads), a fresh in-context lookup through
 *      resolveWordEntry, which caches its result: the word costs
 *      one lookup the first time it is ever needed and is instant
 *      forever after. A failed lookup simply skips the word for
 *      this load; it never fails the session.
 * Callers that only validate or display (recordSentenceResult, the
 * wrong-word book, getWordQuiz) pass resolveMissing: false — the
 * session that asked the word already resolved and cached it.
 */
async function loadCoreEntries(
  ctx: Ctx,
  row: SentenceRow,
  opts: {
    resolveMissing: boolean;
    lookups?: ReadonlyMap<string, VocabEntry>;
  },
): Promise<VocabEntry[]> {
  if (row.chapter !== EXT_CHAPTER) return [];
  const accepted: VocabEntry[] = [];
  const seen = new Set<string>();
  // Keys of entries actually accepted, kept apart from `seen`:
  // the fallback branch marks the TOKEN as seen before resolving,
  // and when the resolved lemma IS the token (description →
  // description) a shared set would drop the very entry it just
  // resolved.
  const acceptedKeys = new Set<string>();
  let lookups = opts.lookups;
  for (const cand of coreCandidates(row.en)) {
    if (accepted.length >= 4) break;
    const dict = cand.dict;
    if (dict && dict.mean.trim()) {
      const key = dict.lemma.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (VOCAB_INDEX.has(key)) continue;
      if (
        /^(prep|conj|pron|num|int|aux|modal|det)\b/.test(
          dict.pos.trim().toLowerCase(),
        )
      ) {
        continue;
      }
      if (acceptedKeys.has(key)) continue;
      acceptedKeys.add(key);
      accepted.push(dict);
      continue;
    }
    // No bundled-dictionary gloss: the word list must not decide
    // whether this core word is asked.
    const token = cand.token;
    if (seen.has(token)) continue;
    seen.add(token);
    // A word the bank covers (in any printed form) is already
    // matched by sentenceVocab itself.
    if (stemCandidates(token).some((c) => VOCAB_INDEX.has(c))) continue;
    let entry: VocabEntry | undefined;
    lookups ??= await loadLookupCache(ctx);
    for (const c of stemCandidates(token)) {
      const hit = lookups.get(c);
      if (hit && hit.mean.trim()) {
        entry = hit;
        break;
      }
    }
    if (!entry && opts.resolveMissing) {
      try {
        const resolved = await resolveWordEntry(ctx, token, row.sid);
        if (resolved.entry.mean.trim()) entry = resolved.entry;
      } catch {
        entry = undefined;
      }
    }
    if (!entry) continue;
    const key = entry.lemma.trim().toLowerCase();
    if (!key || acceptedKeys.has(key)) continue;
    acceptedKeys.add(key);
    if (VOCAB_INDEX.has(key)) continue;
    if (
      /^(prep|conj|pron|num|int|aux|modal|det)\b/.test(
        entry.pos.trim().toLowerCase(),
      )
    ) {
      continue;
    }
    accepted.push(entry);
  }
  return accepted;
}

// ---------------------------------------------------------------------------
// External sentences: imported from outside the book — reading question
// stems, sentences behind wrong answers. They live in the same sentences
// table under chapter "ext" with ord values ahead of the whole book, so
// the new-sentence channel reaches them first; everything else (fill
// choices from the global pool, meaning quizzes, the review ladder, the
// review-first lock) treats them exactly like book sentences.
// ---------------------------------------------------------------------------

const EXT_CHAPTER = "ext";
const EXT_CHAPTER_TITLE = "外部句子 · 题干与错题句";

/** Finds a target word's printed form in the sentence (whole word, case-insensitive). */
function findSurface(en: string, target: string): string | null {
  const t = target.trim();
  if (!t) return null;
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`\\b${escaped}\\b`, "i").exec(en);
  return m ? m[0] : null;
}

interface ExternalInput {
  en: string;
  cn: string;
  targets: string[];
}

async function insertExternalSentence(
  ctx: Ctx,
  input: ExternalInput,
  ord: number,
): Promise<{ sid: string; blankCount: number }> {
  const db = ctx.db<typeof schema>();
  const en = input.en.trim();

  const existing = await db
    .select({ en: schema.sentences.en })
    .from(schema.sentences)
    .where(eq(schema.sentences.chapter, EXT_CHAPTER));
  if (existing.some((r) => r.en.trim().toLowerCase() === en.toLowerCase())) {
    throw new Error("这句已经导入过了。");
  }

  let surfaces: string[] = [];
  if (input.targets.length > 0) {
    for (const t of input.targets) {
      const s = findSurface(en, t);
      if (!s) throw new Error(`在句子里没找到「${t.trim()}」，检查一下拼写。`);
      if (!surfaces.some((x) => x.toLowerCase() === s.toLowerCase())) {
        surfaces.push(s);
      }
    }
    // Named targets that are proper nouns (Brighton, Peter Bourne)
    // are dropped: names are never quiz targets. If nothing else
    // was named, the import has nothing to ask — say so plainly
    // instead of storing a sentence whose only target is a name.
    surfaces = surfaces.filter((s) => !isProperInSentence(s, en));
    if (surfaces.length === 0) {
      throw new Error(
        "指定的词是专有名词（人名 / 地名 / 机构名），不用记，不会出题——这句没有要考的词。",
      );
    }
  } else {
    // No targets named: blank the bank words the sentence contains —
    // phrases always, single words only when they are not basic
    // (the selection rule: core words are asked, basic words are not).
    surfaces = sentenceVocab(en, [])
      .filter((v) => v.at >= 0)
      .filter(
        (v) =>
          /[\s-]/.test(v.lemma.trim()) ||
          !BASIC_WORDS.has(v.lemma.trim().toLowerCase()),
      )
      .slice(0, 6)
      .map((v) => v.surface);
    if (surfaces.length === 0) {
      throw new Error(
        "这句里没找到真经词库里的词，请在「要挖空的词」里写出要挖空的词。",
      );
    }
  }

  const sid = `ext-${Date.now().toString(36)}-${Math.floor(
    Math.random() * 0xffffff,
  ).toString(36)}`;
  // Insert first (still blank-less, so unusable for practice) so word
  // lookups for non-bank targets can use this sentence as their context;
  // the blanks are filled in right after, or the row is removed on error.
  await db.insert(schema.sentences).values({
    sid,
    ord,
    chapter: EXT_CHAPTER,
    chapterTitle: EXT_CHAPTER_TITLE,
    subset: "ext",
    subsetTitle: "导入句子",
    piece: "",
    genre: "导入",
    titleCn: "",
    titleEn: "",
    cn: input.cn.trim(),
    en,
    blanks: "[]",
  });
  try {
    const blanks: Blank[] = [];
    for (const surface of surfaces) {
      const resolved = await resolveWordEntry(ctx, surface, sid);
      blanks.push({
        answer: surface,
        lemma: resolved.entry.lemma,
        pos: resolved.entry.pos,
        mean: resolved.entry.mean,
        ph: resolved.entry.ph,
        pg: "",
      });
    }
    await db
      .update(schema.sentences)
      .set({ blanks: JSON.stringify(blanks) })
      .where(eq(schema.sentences.sid, sid));
    return { sid, blankCount: blanks.length };
  } catch (e) {
    await db.delete(schema.sentences).where(eq(schema.sentences.sid, sid));
    throw e;
  }
}

/** Ord base for a new batch of external sentences: ahead of everything already in the table, batch order preserved. */
async function externalOrdBase(ctx: Ctx, count: number): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ m: sql<number>`coalesce(min(${schema.sentences.ord}), 0)` })
    .from(schema.sentences);
  return (rows[0]?.m ?? 0) - count;
}

// ---------------------------------------------------------------------------
// v4 consensus voting (2026-12-05): one Spark reply per sentence proved
// too unstable — the same sentence produced a different item set on
// every run, and with the "no basic items" wording roughly half the
// runs came back completely empty. Generation is now a self-consistency
// vote: the background task runs the SAME v4 prompt 10 times in
// parallel (spark-x2.6, reasoning_effort high, temperature 0.3, no
// max_tokens) and hands all 10 raw replies to saveV4Consensus, which
// picks the consensus reply IN CODE (pickV4Consensus below) and stores
// ONLY that one through storeV4Generation — the exact storage path
// saveV4Generation has always used. The other 9 replies are never
// stored. When a batch of 10 yields nothing votable (every reply
// unparseable or empty), the action answers needsMoreRuns and the
// task runs ONE more batch of 10; a final empty batch settles the
// sentence through the giveUp path, so serving falls back to the
// rule-generated cards and practice is never blocked.
// ---------------------------------------------------------------------------

const v4StoreResponse = z.object({
  ok: z.literal(true),
  parsed: z.boolean(),
  acceptedWords: z.array(z.string()),
  retryWords: z.array(z.object({ key: z.string() })),
  acceptedChunks: z.array(
    z.object({ key: z.string(), text: z.string(), mean: z.string() }),
  ),
  chunkRetry: z.boolean(),
  retryChunkKeys: z.array(z.string()),
  cardReady: z.boolean(),
  chunkReady: z.boolean(),
});

type V4StoreResult = z.infer<typeof v4StoreResponse>;

const v4ConsensusResponse = v4StoreResponse.extend({
  candidates: z.number(),
  needsMoreRuns: z.boolean(),
});

/** The item set one parsed v4 reply votes with: its chunk texts and
 *  its word texts merged into ONE set, each normalised the same way
 *  chunk keys are (trim, lowercase, single spaces), so trivially
 *  different printings of the same item still match. */
function v4ItemSet(output: V4Output): Set<string> {
  const norm = (t: string): string =>
    t.trim().toLowerCase().replace(/\s+/g, " ");
  const set = new Set<string>();
  for (const it of output.items) {
    set.add(norm(it.kind === "chunk" ? it.text : it.word));
  }
  return set;
}

/**
 * Picks the consensus reply out of one batch of raw v4 replies.
 * Every reply is parsed with the standing v4 parser (markdown fence
 * stripped, then JSON.parse); unparseable replies are discarded.
 * Replies whose chunks AND words are both empty are discarded too —
 * an empty result must never win the vote. Each surviving candidate
 * is scored by its MEAN pairwise Jaccard similarity (intersection
 * over union of the merged item sets) against every other candidate;
 * the highest mean wins — the medoid, the reply most similar to all
 * the others. Ties go to the earliest reply in the batch. A single
 * surviving candidate wins by default. Returns null when nothing in
 * the batch is votable.
 */
function pickV4Consensus(
  raws: string[],
): { raw: string; candidates: number } | null {
  const candidates: Array<{ raw: string; set: Set<string> }> = [];
  for (const raw of raws) {
    const output = parseV4Output(raw);
    if (!output) continue;
    if (output.items.length === 0) {
      continue;
    }
    candidates.push({ raw, set: v4ItemSet(output) });
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    return { raw: candidates[0]?.raw ?? "", candidates: 1 };
  }
  let bestIdx = 0;
  let bestAvg = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    const a = candidates[i];
    if (!a) continue;
    let sum = 0;
    for (let j = 0; j < candidates.length; j += 1) {
      if (i === j) continue;
      const b = candidates[j];
      if (!b) continue;
      let inter = 0;
      for (const item of a.set) {
        if (b.set.has(item)) inter += 1;
      }
      const union = a.set.size + b.set.size - inter;
      sum += union === 0 ? 0 : inter / union;
    }
    const avg = sum / (candidates.length - 1);
    if (avg > bestAvg) {
      bestAvg = avg;
      bestIdx = i;
    }
  }
  return {
    raw: candidates[bestIdx]?.raw ?? "",
    candidates: candidates.length,
  };
}

/**
 * The one storage path for a single v4 reply (or a giveUp settle):
 * parses the reply, matches its words to the sentence's planned
 * card quizzes, validates chunks and words under the v4 rules, and
 * writes the accepted, code-shuffled sets into card_sets /
 * chunk_sets. saveV4Generation calls it with the task's single
 * reply; saveV4Consensus calls it with the winning reply of a
 * 10-run vote — the storage, validation and fallback rules are
 * identical either way.
 *
 * No-discard rule (Jay, 2026-12-05): a set the strict validation
 * rejects is NOT thrown away — it is stored through the lenient
 * build (buildV4WordCardsLenient / buildChunkCardsLenient), the
 * model's own lines kept as-is, and served like any accepted set.
 * The retry-then-drop fallback now applies only to output with
 * nothing storable: an unparseable reply, an item the reply
 * doesn't contain at all, or a set that can't form six distinct
 * options. The reply's items order is likewise persisted on every
 * parsed save (see itemOrderJson below).
 */
async function storeV4Generation(
  ctx: Ctx,
  args: { sid: string; raw?: string; giveUp?: boolean },
): Promise<V4StoreResult> {
  const db = ctx.db<typeof schema>();
  const cardRows = await db
    .select()
    .from(schema.cardSets)
    .where(eq(schema.cardSets.sid, args.sid));
  const cardRow = cardRows[0];
  const chunkRows = await db
    .select()
    .from(schema.chunkSets)
    .where(eq(schema.chunkSets.sid, args.sid));
  const chunkRow = chunkRows[0];
  const empty = {
    ok: true as const,
    parsed: false,
    acceptedWords: [] as string[],
    retryWords: [] as Array<{ key: string }>,
    acceptedChunks: [] as Array<{
      key: string;
      text: string;
      mean: string;
    }>,
    chunkRetry: false,
    retryChunkKeys: [] as string[],
    cardReady: false,
    chunkReady: false,
  };
  if (!cardRow && !chunkRow) {
    // Both jobs are gone (batch discarded or sentence deleted):
    // nothing to save into, nothing to retry.
    return empty;
  }

  const parseDropped = (raw: string): string[] => {
    try {
      const d = JSON.parse(raw) as unknown;
      return Array.isArray(d)
        ? d.filter((x): x is string => typeof x === "string")
        : [];
    } catch {
      return [];
    }
  };

  // ---- giveUp: settle everything still unfilled, both stores.
  if (args.giveUp) {
    let cardReady = !cardRow;
    let chunkReady = !chunkRow;
    if (cardRow) {
      const plan = parseCardPlan(cardRow.plan);
      const cards = parseStoredCards(cardRow.cards);
      const dropped = parseDropped(cardRow.dropped);
      const droppedSet = new Set(dropped);
      for (const q of plan) {
        if (!cards.has(q.key) && !droppedSet.has(q.key)) {
          droppedSet.add(q.key);
          dropped.push(q.key);
        }
      }
      cardReady = plan.every(
        (q) => cards.has(q.key) || droppedSet.has(q.key),
      );
      await db
        .update(schema.cardSets)
        .set({
          dropped: JSON.stringify(dropped),
          status: cardReady ? "ready" : "pending",
        })
        .where(eq(schema.cardSets.sid, args.sid));
    }
    if (chunkRow && chunkRow.status !== "ready") {
      const chunks = parseChunkEntries(chunkRow.chunks);
      if (chunks.length === 0) {
        await db
          .update(schema.chunkSets)
          .set({ status: "failed" })
          .where(eq(schema.chunkSets.sid, args.sid));
      } else {
        const cards = parseStoredCards(chunkRow.cards);
        const dropped = parseDropped(chunkRow.dropped);
        const droppedSet = new Set(dropped);
        for (const c of chunks) {
          if (!cards.has(c.key) && !droppedSet.has(c.key)) {
            droppedSet.add(c.key);
            dropped.push(c.key);
          }
        }
        chunkReady = chunks.every(
          (c) => cards.has(c.key) || droppedSet.has(c.key),
        );
        await db
          .update(schema.chunkSets)
          .set({
            dropped: JSON.stringify(dropped),
            status: chunkReady ? "ready" : chunkRow.status,
          })
          .where(eq(schema.chunkSets.sid, args.sid));
      }
    }
    // Generation is over for this sentence, so the bank coverage
    // check applies here too: any bank word nothing asked gets
    // its rule question and its whitelist entry.
    await applyBankCoverageCheck(ctx, args.sid, null);
    return { ...empty, parsed: true, cardReady, chunkReady };
  }

  // The validators below consult the learner's blacklist through
  // the module cache — refresh it from his table first.
  await loadBlacklistPairs(ctx);
  // Meaning authority: a learner correction for a word in this
  // sentence outranks the model's own answer when the stored
  // cards are built (see quizWithModelAnswer).
  const correctionsBySid = await loadAllCorrections(ctx);
  const corrMap = correctionsBySid.get(args.sid);
  const output = parseV4Output(args.raw ?? "");
  const parsed = output !== null;
  // The winner's unified items order, as quiz keys, persisted on
  // BOTH stores (item_order) so serving asks the sentence's
  // questions in exactly this order — chunks and words mixed,
  // sentence start to end — instead of re-deriving it on every
  // load. Computed here, before either store is written, so every
  // save of a parsed reply lands the order: including chunk-only
  // sentences, which have no card row and previously never got
  // one stored. (Rows saved earlier keep whatever item_order they
  // hold — an empty one still serves by sentence position, the
  // standing fallback; they are not regenerated just for this.)
  let itemOrderJson: string | null = null;
  if (parsed) {
    // A legacy-format winner's list is only a concatenation
    // (chunks, then words), so it is first re-sorted by real
    // sentence position; a native items list is already in
    // position order and is kept verbatim.
    let items = output.items;
    if (v4RawIsLegacy(args.raw ?? "")) {
      const srows = await db
        .select({ en: schema.sentences.en })
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const en = srows[0]?.en ?? "";
      if (en) {
        const posOf = (it: V4Item): number => {
          const at = locateChunkSpan(
            en,
            it.kind === "chunk" ? it.text : it.word,
          );
          return at < 0 ? Number.MAX_SAFE_INTEGER : at;
        };
        items = [...items].sort((a, b) => posOf(a) - posOf(b));
      }
    }
    const orderPlan = cardRow ? parseCardPlan(cardRow.plan) : [];
    const order: string[] = [];
    for (const it of items) {
      if (it.kind === "chunk") {
        order.push(chunkKeyOf(it.text));
      } else {
        const q = findQuizForV4Word(orderPlan, it.word);
        if (q && !order.includes(q.key)) order.push(q.key);
      }
    }
    itemOrderJson = JSON.stringify(order);
  }

  // ---- Words -> card_sets.
  const acceptedWords: string[] = [];
  const retryWords: Array<{ key: string }> = [];
  let cardReady = !cardRow;
  if (cardRow) {
    const plan = parseCardPlan(cardRow.plan);
    const cards = parseStoredCards(cardRow.cards);
    const cardsJson: Record<string, MeaningOption[]> = {};
    for (const [k, v] of cards) cardsJson[k] = v;
    const dropped = parseDropped(cardRow.dropped);
    const droppedSet = new Set(dropped);
    for (const quiz of plan) {
      if (cards.has(quiz.key) || droppedSet.has(quiz.key)) continue;
      const item = parsed
        ? output.words.find(
            (w) => findQuizForV4Word([quiz], w.word) === quiz,
          )
        : undefined;
      // Strict validation first; a rejected set is kept through
      // the lenient build, not discarded (no-discard rule). Only
      // an absent item or a set no build can make servable falls
      // through to the retry/drop bookkeeping below. The builders
      // receive the quiz with the MODEL's in-sentence answer as
      // its gloss (meaning authority — the bank gloss in the plan
      // never becomes a stored correct card), unless the learner
      // corrected this word, in which case his meaning stands.
      const effQuiz = item
        ? quizWithModelAnswer(quiz, item, corrMap)
        : quiz;
      const options = item
        ? (validateV4WordCards(item, effQuiz) ??
          buildV4WordCardsLenient(item, effQuiz))
        : null;
      if (options) {
        cards.set(quiz.key, options);
        cardsJson[quiz.key] = options;
        acceptedWords.push(quiz.key);
        // The stored plan records the authoritative gloss the
        // cards were built from, so any later round (a retry for
        // a sibling quiz, a correction rebuild) validates against
        // the same meaning the learner will be judged on.
        quiz.mean = effQuiz.mean;
        quiz.pos = effQuiz.pos;
        continue;
      }
      quiz.tries += 1;
      if (quiz.tries >= 2) {
        droppedSet.add(quiz.key);
        dropped.push(quiz.key);
      } else {
        retryWords.push({ key: quiz.key });
      }
    }
    cardReady = plan.every(
      (q) => cards.has(q.key) || droppedSet.has(q.key),
    );
    await db
      .update(schema.cardSets)
      .set({
        plan: JSON.stringify(plan),
        cards: JSON.stringify(cardsJson),
        dropped: JSON.stringify(dropped),
        status: cardReady ? "ready" : "pending",
        ...(itemOrderJson !== null ? { itemOrder: itemOrderJson } : {}),
      })
      .where(eq(schema.cardSets.sid, args.sid));
  }

  // ---- Chunks -> chunk_sets.
  const acceptedChunks: Array<{
    key: string;
    text: string;
    mean: string;
  }> = [];
  const retryChunkKeys: string[] = [];
  let chunkRetry = false;
  let chunkReady = !chunkRow;
  if (chunkRow && chunkRow.status !== "ready") {
    const blockByKey = new Map(
      (parsed ? output.chunks : []).map(
        (c) => [chunkKeyOf(c.text), c] as const,
      ),
    );
    let chunks = parseChunkEntries(chunkRow.chunks);
    let segTries = chunkRow.segTries;
    if (chunks.length === 0) {
      const srows = await db
        .select({ en: schema.sentences.en })
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const en = srows[0]?.en ?? "";
      const acceptedSeg =
        en && parsed
          ? validateChunkSegmentation(
              en,
              output.chunks.map((c) => ({
                text: c.text,
                mean: c.meaning,
              })),
            )
          : [];
      segTries += 1;
      if (acceptedSeg.length === 0) {
        if (segTries >= 2) {
          await db
            .update(schema.chunkSets)
            .set({
              status: "failed",
              segTries,
              ...(itemOrderJson !== null
                ? { itemOrder: itemOrderJson }
                : {}),
            })
            .where(eq(schema.chunkSets.sid, args.sid));
        } else {
          chunkRetry = true;
          await db
            .update(schema.chunkSets)
            .set({
              segTries,
              ...(itemOrderJson !== null
                ? { itemOrder: itemOrderJson }
                : {}),
            })
            .where(eq(schema.chunkSets.sid, args.sid));
        }
        // The word section above already stored this save, so
        // the bank coverage check applies even though the chunk
        // section ends the call here (a sentence whose
        // segmentation keeps failing must not exempt its bank
        // words from coverage forever).
        if (parsed) {
          await applyBankCoverageCheck(ctx, args.sid, output.words);
        }
        return {
          ok: true as const,
          parsed,
          acceptedWords,
          retryWords,
          acceptedChunks,
          chunkRetry,
          retryChunkKeys,
          cardReady,
          chunkReady: false,
        };
      }
      chunks = acceptedSeg;
    }
    const cards = parseStoredCards(chunkRow.cards);
    const cardsJson: Record<string, MeaningOption[]> = {};
    for (const [k, v] of cards) cardsJson[k] = v;
    const dropped = parseDropped(chunkRow.dropped);
    const droppedSet = new Set(dropped);
    for (const chunk of chunks) {
      if (cards.has(chunk.key) || droppedSet.has(chunk.key)) continue;
      const item = blockByKey.get(chunk.key);
      // Strict validation first; a rejected set is kept through
      // the lenient build, not discarded (no-discard rule).
      const options = item
        ? (validateChunkCards(item.distractors, chunk.mean, chunk.text) ??
          buildChunkCardsLenient(item.distractors, chunk.mean, chunk.text))
        : null;
      if (options) {
        cards.set(chunk.key, options);
        cardsJson[chunk.key] = options;
      } else {
        chunk.tries += 1;
        if (chunk.tries >= 2) {
          droppedSet.add(chunk.key);
          dropped.push(chunk.key);
        } else {
          retryChunkKeys.push(chunk.key);
        }
      }
    }
    chunkReady =
      chunks.length > 0 &&
      chunks.every((c) => cards.has(c.key) || droppedSet.has(c.key));
    await db
      .update(schema.chunkSets)
      .set({
        chunks: JSON.stringify(chunks),
        cards: JSON.stringify(cardsJson),
        dropped: JSON.stringify(dropped),
        status: chunkReady ? "ready" : "pending",
        segTries,
        ...(itemOrderJson !== null ? { itemOrder: itemOrderJson } : {}),
      })
      .where(eq(schema.chunkSets.sid, args.sid));
    acceptedChunks.push(
      ...chunks.map((c) => ({ key: c.key, text: c.text, mean: c.mean })),
    );
  } else if (chunkRow) {
    chunkReady = true;
    // The chunk row was already complete, so the section above
    // never wrote to it — but a fresh parsed reply still carries
    // the items order, and a row saved before the order was
    // persisted shouldn't stay orderless when this save has one.
    if (itemOrderJson !== null) {
      let hasOrder = false;
      try {
        const cur = JSON.parse(chunkRow.itemOrder) as unknown;
        hasOrder = Array.isArray(cur) && cur.length > 0;
      } catch {
        hasOrder = false;
      }
      if (!hasOrder) {
        await db
          .update(schema.chunkSets)
          .set({ itemOrder: itemOrderJson })
          .where(eq(schema.chunkSets.sid, args.sid));
      }
    }
    acceptedChunks.push(
      ...parseChunkEntries(chunkRow.chunks).map((c) => ({
        key: c.key,
        text: c.text,
        mean: c.mean,
      })),
    );
  }

  // BANK COVERAGE CHECK （真经覆盖检查）: with this sentence's
  // generation stored, cross-check its bank words against what is
  // actually asked and close any gap (see applyBankCoverageCheck).
  // Only on a parsed save — an unparsed one means the generation
  // is still mid-flight and a later round runs the check again.
  if (parsed) {
    await applyBankCoverageCheck(ctx, args.sid, output.words);
  }

  return {
    ok: true as const,
    parsed,
    acceptedWords,
    retryWords,
    acceptedChunks,
    chunkRetry,
    retryChunkKeys,
    cardReady,
    chunkReady,
  };
}

/**
 * BANK COVERAGE CHECK （真经覆盖检查， the learner's ruling,
 * 2026-12-05): the bank （真经） is the board's foundation, not
 * its meaning authority. Once a sentence's model generation is
 * stored, every bank word that appears in the sentence is checked
 * against what the sentence actually asks. A word counts as
 * covered when it is a fill-in blank, when the derived sentence
 * quizzes it, or when an accepted chunk (stored, or a whitelist
 * chunk located in the sentence) covers its span. A word that is
 * none of those fell through every selection — so it is asked
 * anyway: it joins this sentence's stored plan as a settled quiz
 * (served by the rule-generated cards, the standing fallback —
 * or, when the model's winning reply DID itemise the word and
 * only the plan lacked it, with model cards built on the spot,
 * the model's answer as the correct card), and the word is added
 * to the whitelist so every future sentence that contains it asks
 * it too. Deliberate exclusions, all standing rules of his:
 * proper nouns in the sentence (names are never asked), and —
 * only for words the model itself did not itemise — basic words
 * he knows on sight and fully transparent phrases, which the
 * selection has always kept out; a word the MODEL chose is added
 * regardless, because the model is the authority now. Words the
 * recall cap has graduated need no check: the no-cap derivation
 * used here still quizzes them, so they read as covered. Existing
 * data is never rewritten — the check only appends.
 */
async function applyBankCoverageCheck(
  ctx: Ctx,
  sid: string,
  modelWords: ReadonlyArray<V4WordItem> | null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const srows = await db
    .select()
    .from(schema.sentences)
    .where(eq(schema.sentences.sid, sid));
  const srow = srows[0];
  if (!srow) return;
  const markedRows = await loadMarkedRows(ctx);
  const core =
    srow.chapter === EXT_CHAPTER
      ? await loadCoreEntries(ctx, srow, { resolveMissing: false })
      : undefined;
  const correctionsBySid = await loadAllCorrections(ctx);
  const whitelist = await loadWhitelistItems(ctx);
  const sentence = toSentence(
    srow,
    markedRows,
    core,
    undefined,
    true,
    sentenceListsFor(correctionsBySid, whitelist, sid),
  );
  // Chunk spans as serving computes them: the stored segmentation
  // plus any whitelist chunk locatable in this sentence.
  const chunkRows = await db
    .select()
    .from(schema.chunkSets)
    .where(eq(schema.chunkSets.sid, sid));
  const chunkRow = chunkRows[0];
  const chunks = chunkRow ? parseChunkEntries(chunkRow.chunks) : [];
  const spans = chunks.map((c) => ({
    start: c.at,
    end: c.at + c.text.length,
  }));
  for (const w of whitelist) {
    if (w.kind !== "chunk" || !w.mean) continue;
    const at = locateChunkSpan(srow.en, w.text);
    if (at >= 0) spans.push({ start: at, end: at + w.text.length });
  }
  const overlaps = (start: number, end: number): boolean =>
    spans.some((sp) => start < sp.end && sp.start < end);
  // What the sentence asks, serve-time truth: the derived vocab
  // quizzes minus the ones a chunk span swallows (loadSentences
  // drops exactly those).
  const asked = new Set<string>();
  const entryByLemma = new Map(
    sentence.vocab
      .filter((v) => !v.blanked)
      .map((v) => [v.lemma.trim().toLowerCase(), v] as const),
  );
  for (const q of sentence.vocabQuizzes) {
    const key = q.lemma.trim().toLowerCase();
    const e = entryByLemma.get(key);
    if (
      e &&
      e.at >= 0 &&
      e.surface.length > 0 &&
      overlaps(e.at, e.at + e.surface.length)
    ) {
      continue;
    }
    asked.add(key);
  }
  const corrMap = correctionsBySid.get(sid);
  const itemFor = (v: VocabWord): V4WordItem | null => {
    if (!modelWords) return null;
    const lemmaKey = v.lemma.trim().toLowerCase();
    const surfaceKey = (v.surface || "").trim().toLowerCase();
    return (
      modelWords.find((w) => {
        const ww = w.word.trim().toLowerCase();
        if (!ww) return false;
        if (ww === lemmaKey || ww === surfaceKey) return true;
        return stemCandidates(ww).includes(lemmaKey);
      }) ?? null
    );
  };
  const adds: Array<{ entry: VocabWord; orphan: V4WordItem | null }> =
    [];
  for (const v of sentence.vocab) {
    if (v.blanked) continue;
    const lemmaKey = v.lemma.trim().toLowerCase();
    if (!lemmaKey) continue;
    if (asked.has(lemmaKey)) continue;
    if (
      v.at >= 0 &&
      v.surface.length > 0 &&
      overlaps(v.at, v.at + v.surface.length)
    ) {
      continue; // covered by a chunk question
    }
    if (isProperInSentence(v.surface || v.lemma, srow.en)) continue;
    const orphan = itemFor(v);
    if (!orphan) {
      // Standing selection exclusions (see the doc comment): code
      // never forces in a basic word or a transparent phrase on
      // its own — only the model's own choice overrides them.
      if (!/[\s-]/.test(lemmaKey) && BASIC_WORDS.has(lemmaKey)) {
        continue;
      }
      if (/[\s-]/.test(lemmaKey) && isTransparentPhrase(lemmaKey)) {
        continue;
      }
    }
    adds.push({ entry: v, orphan });
  }
  if (adds.length === 0) return;
  // Every uncovered word joins the whitelist: whenever it appears
  // again, it is examined (the whitelist forces the always-asked
  // treatment in every later derivation).
  for (const { entry } of adds) {
    await db
      .insert(schema.whitelistItems)
      .values({
        key: entry.lemma.trim().toLowerCase(),
        kind: "word" as const,
        text: entry.lemma,
        pos: entry.pos,
        mean:
          corrMap?.get(entry.lemma.trim().toLowerCase()) ?? entry.mean,
        ph: entry.ph,
        createdAt: Date.now(),
      })
      .onConflictDoNothing();
  }
  // And this sentence asks it now: the stored plan gains the quiz,
  // settled (rule-served) unless the model itemised the word, in
  // which case its model cards are built and stored here.
  const cardRows = await db
    .select()
    .from(schema.cardSets)
    .where(eq(schema.cardSets.sid, sid));
  const cardRow = cardRows[0];
  if (!cardRow) return;
  const plan = parseCardPlan(cardRow.plan);
  const cards = parseStoredCards(cardRow.cards);
  let dropped: string[] = [];
  try {
    const d = JSON.parse(cardRow.dropped) as unknown;
    if (Array.isArray(d)) {
      dropped = d.filter((x): x is string => typeof x === "string");
    }
  } catch {
    dropped = [];
  }
  const droppedSet = new Set(dropped);
  const newKeys: Array<{ key: string; at: number }> = [];
  for (const { entry, orphan } of adds) {
    const lemmaKey = entry.lemma.trim().toLowerCase();
    const key = `v:${lemmaKey}`;
    let quiz = plan.find((q) => q.key === key);
    if (!quiz) {
      quiz = {
        key,
        word: entry.surface || entry.lemma,
        lemma: entry.lemma,
        pos: entry.pos,
        mean: entry.mean,
        tries: 0,
      };
      plan.push(quiz);
    }
    if (!cards.has(key)) {
      let built = false;
      if (orphan) {
        const effQuiz = quizWithModelAnswer(quiz, orphan, corrMap);
        const options =
          validateV4WordCards(orphan, effQuiz) ??
          buildV4WordCardsLenient(orphan, effQuiz);
        if (options) {
          cards.set(key, options);
          quiz.mean = effQuiz.mean;
          quiz.pos = effQuiz.pos;
          built = true;
        }
      }
      if (built) {
        if (droppedSet.delete(key)) {
          dropped = dropped.filter((k) => k !== key);
        }
      } else if (!droppedSet.has(key)) {
        droppedSet.add(key);
        dropped.push(key);
      }
    }
    newKeys.push({ key, at: entry.at });
  }
  const cardsJson: Record<string, MeaningOption[]> = {};
  for (const [k, v] of cards) cardsJson[k] = v;
  const ready = plan.every(
    (q) => cards.has(q.key) || droppedSet.has(q.key),
  );
  // The new questions take their sentence positions in the stored
  // items order (both stores carry a copy; serving reads the
  // chunk row's first). An empty stored order needs no edit — the
  // position fallback already orders everything.
  const blankSpans = locateBlankSpans(srow.en, sentence.blanks);
  const offsetOfKey = (key: string): number => {
    if (key.startsWith("c:")) {
      const c = chunks.find((x) => x.key === key);
      return c ? c.at : Number.MAX_SAFE_INTEGER;
    }
    if (key.startsWith("b:")) {
      const i = Number(key.slice(2));
      return blankSpans[i]?.start ?? Number.MAX_SAFE_INTEGER;
    }
    if (key.startsWith("v:")) {
      const e = sentence.vocab.find(
        (x) => `v:${x.lemma.trim().toLowerCase()}` === key,
      );
      return e && e.at >= 0 ? e.at : Number.MAX_SAFE_INTEGER;
    }
    return Number.MAX_SAFE_INTEGER;
  };
  const insertIntoOrder = (raw: string): string | null => {
    let order: string[] = [];
    try {
      const parsedOrder = JSON.parse(raw) as unknown;
      if (Array.isArray(parsedOrder)) {
        order = parsedOrder.filter(
          (x): x is string => typeof x === "string",
        );
      }
    } catch {
      order = [];
    }
    if (order.length === 0) return null;
    const out = [...order];
    for (const { key, at } of newKeys) {
      if (out.includes(key)) continue;
      const idx = out.findIndex((k) => offsetOfKey(k) > at);
      if (idx === -1) out.push(key);
      else out.splice(idx, 0, key);
    }
    return JSON.stringify(out);
  };
  const cardOrder = insertIntoOrder(cardRow.itemOrder);
  await db
    .update(schema.cardSets)
    .set({
      plan: JSON.stringify(plan),
      cards: JSON.stringify(cardsJson),
      dropped: JSON.stringify(dropped),
      status: ready ? "ready" : "pending",
      ...(cardOrder !== null ? { itemOrder: cardOrder } : {}),
    })
    .where(eq(schema.cardSets.sid, sid));
  if (chunkRow) {
    const chunkOrder = insertIntoOrder(chunkRow.itemOrder);
    if (chunkOrder !== null) {
      await db
        .update(schema.chunkSets)
        .set({ itemOrder: chunkOrder })
        .where(eq(schema.chunkSets.sid, sid));
    }
  }
}

/**
 * After a correction is added, edited or deleted: rebuild the
 * sentence's card plan from the CURRENT derivation (corrections
 * as they now stand) and clear the corrected word's stored model
 * cards, so the wrong question is never served again — serving
 * falls back to rule-generated cards built from the (corrected)
 * gloss until the regeneration lands. Other quizzes' cards,
 * tries and drops are untouched; the row's status reopens
 * (pending) when the cleared quiz leaves the plan unfilled.
 */
async function refreshPlanAfterCorrectionChange(
  ctx: Ctx,
  sid: string,
  lemmaKey: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.cardSets)
    .where(eq(schema.cardSets.sid, sid));
  const row = rows[0];
  if (!row) return;
  const srows = await db
    .select()
    .from(schema.sentences)
    .where(eq(schema.sentences.sid, sid));
  const srow = srows[0];
  if (!srow) return;
  const markedRows = await loadMarkedRows(ctx);
  const core =
    srow.chapter === EXT_CHAPTER
      ? await loadCoreEntries(ctx, srow, { resolveMissing: false })
      : undefined;
  const correctionsBySid = await loadAllCorrections(ctx);
  const whitelist = await loadWhitelistItems(ctx);
  const sentence = toSentence(
    srow,
    markedRows,
    core,
    undefined,
    true,
    sentenceListsFor(correctionsBySid, whitelist, sid),
  );
  const plan = planQuizzesFor(sentence);
  const targetKeys = new Set<string>();
  for (const q of plan) {
    if (q.lemma.trim().toLowerCase() === lemmaKey) targetKeys.add(q.key);
  }
  for (const q of parseCardPlan(row.plan)) {
    if (q.lemma.trim().toLowerCase() === lemmaKey) targetKeys.add(q.key);
  }
  if (targetKeys.size === 0) return;
  const cards = parseStoredCards(row.cards);
  for (const k of targetKeys) cards.delete(k);
  let dropped: string[] = [];
  try {
    const d = JSON.parse(row.dropped) as unknown;
    if (Array.isArray(d)) {
      dropped = d.filter((x): x is string => typeof x === "string");
    }
  } catch {
    dropped = [];
  }
  const keptDropped = dropped.filter((k) => !targetKeys.has(k));
  const cardsJson: Record<string, MeaningOption[]> = {};
  for (const [k, v] of cards) cardsJson[k] = v;
  const ready = plan.every(
    (q) => cards.has(q.key) || keptDropped.includes(q.key),
  );
  await db
    .update(schema.cardSets)
    .set({
      plan: JSON.stringify(plan),
      cards: JSON.stringify(cardsJson),
      dropped: JSON.stringify(keptDropped),
      status: ready ? "ready" : "pending",
    })
    .where(eq(schema.cardSets.sid, sid));
}

export const Actions = {
  importSentences: defineAction({
    description:
      "Seeds the sentence bank from the bundled 填空句子库.json (2,537 sentences from 雅思词汇真经） into the database. Idempotent: does nothing when the sentences table already has rows, and never touches attempts or progress.",
    request: z.object({}),
    response: z.object({
      imported: z.number(),
      totalSentences: z.number(),
      totalBlanks: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.sentences);
      const existingCount = existing[0]?.n ?? 0;
      const source = bank.sentences as Array<{
        sid: string;
        chapter: string;
        chapter_title: string;
        subset: string;
        subset_title: string;
        piece: string;
        genre: string;
        title_cn: string;
        title_en: string;
        cn: string;
        en: string;
        blanks: Blank[];
      }>;
      const totalBlanks = source.reduce((sum, s) => sum + s.blanks.length, 0);
      if (existingCount > 0) {
        return {
          imported: 0,
          totalSentences: existingCount,
          totalBlanks,
        };
      }
      const CHUNK = 200;
      for (let i = 0; i < source.length; i += CHUNK) {
        const slice = source.slice(i, i + CHUNK);
        await db.insert(schema.sentences).values(
          slice.map((s, j) => ({
            sid: s.sid,
            ord: i + j,
            chapter: s.chapter,
            chapterTitle: s.chapter_title,
            subset: s.subset,
            subsetTitle: s.subset_title,
            piece: s.piece,
            genre: s.genre,
            titleCn: s.title_cn,
            titleEn: s.title_en,
            cn: s.cn,
            en: s.en,
            blanks: JSON.stringify(s.blanks),
          })),
        );
      }
      return {
        imported: source.length,
        totalSentences: source.length,
        totalBlanks,
      };
    },
  }),

  prepareDailyPlan: defineAction({
    description:
      "Plans today's practice set: the next new sentences in book order plus every wrong sentence due for review today. Idempotent per day; run each morning by the daily schedule.",
    request: z.object({}),
    response: z.object({
      date: z.string(),
      newCount: z.number(),
      reviewCount: z.number(),
    }),
    async handler(ctx) {
      const date = shanghaiDate();
      const plan = await ensureTodayPlan(ctx, date);
      // The morning plan is the generator's starting gun: today's
      // review pool begins preparing straight away, so the first
      // sentences are ready long before he opens the board.
      await tickCardGenQuietly(ctx);
      await tickChunkGenQuietly(ctx);
      return {
        date,
        newCount: plan.newSids.length,
        reviewCount: plan.reviewSids.length,
      };
    },
  }),

  getHome: defineAction({
    description:
      "Returns today's plan counts, overall progress, lifetime first-try stats, the learned-word count （已背单词： bank lemmas answered correctly at least once in any recorded attempt — fill or recognition, first try or retry, in any sentence, whether or not the word currently sits in the wrong-word book), and per-chapter progress for the home screen.",
    request: z.object({}),
    response: z.object({
      date: z.string(),
      newCount: z.number(),
      reviewCount: z.number(),
      newRemaining: z.number(),
      reviewRemaining: z.number(),
      remainingNew: z.number(),
      batchSize: z.number(),
      newDoneToday: z.number(),
      reviewLocked: z.boolean(),
      dailyNewCount: z.number(),
      totalSentences: z.number(),
      totalBlanks: z.number(),
      practisedSentences: z.number(),
      passedSentences: z.number(),
      learningSentences: z.number(),
      wrongWordCount: z.number(),
      // 已背单词： bank （真经） lemmas answered correctly at least
      // once in any recorded attempt (fill or recognition, first try
      // or retry, book or external sentence), regardless of current
      // wrong-word-book membership. Words outside the bank never
      // count.
      learnedWordCount: z.number(),
      // Merged prepared count for the ONE unified entry: distinct
      // sentences whose generation is ready — word cards ready
      // (card_sets) or chunks ready (chunk_sets) — shown on home
      // as a single 已备好 count (the old separate 语块已备 /
      // 单词已备 counts are merged into this one).
      readyCount: z.number(),
      // Deprecated aliases kept for older clients: they now mirror
      // the unified entry's counts (readyCount / reviewRemaining /
      // newRemaining / reviewLocked) — there is no separate chunk
      // entry any more.
      chunkReadyCount: z.number(),
      chunkReviewRemaining: z.number(),
      chunkNewRemaining: z.number(),
      chunkLocked: z.boolean(),
      firstTryBlanks: z.number(),
      firstTryCorrect: z.number(),
      // Where the learner stopped last time, when that sentence is
      // still waiting (not checked today): the home screen offers
      // 继续上次 straight back into that session at that sentence.
      resume: z
        .object({
          kind: z.enum(["new", "review", "custom"]),
          mode: z.enum(["fill", "recall"]),
          focus: z.enum(["words", "chunks"]).optional(),
          sid: z.string(),
          sids: z.array(z.string()).optional(),
          position: z.number(),
          total: z.number(),
          title: z.string(),
        })
        .nullable(),
      chapters: z.array(
        z.object({
          chapter: z.string(),
          chapterTitle: z.string(),
          total: z.number(),
          practised: z.number(),
          passed: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const date = shanghaiDate();
      // Keep the card pools filling in the background (a no-op fast
      // path once they are full); the generator never blocks home.
      await tickCardGenQuietly(ctx);
      await tickChunkGenQuietly(ctx);
      const plan = await ensureTodayPlan(ctx, date);
      const dailyNewCount = await getDailyNewCount(ctx);
      const newRemaining = await planRemaining(ctx, plan.newSids, date);
      const reviewRemaining = await planRemaining(ctx, plan.reviewSids, date);
      const remainingNewRows = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.sentences)
        .leftJoin(
          schema.sentenceProgress,
          eq(schema.sentenceProgress.sid, schema.sentences.sid),
        )
        .where(
          and(
            sql`json_array_length(${schema.sentences.blanks}) > 0`,
            sql`${schema.sentenceProgress.sid} IS NULL`,
          ),
        );
      const remainingNew = remainingNewRows[0]?.n ?? 0;
      const doneNewRows = await db
        .select({ sid: schema.attempts.sid })
        .from(schema.attempts)
        .where(
          and(
            eq(schema.attempts.planDate, date),
            eq(schema.attempts.sessionKind, "new"),
          ),
        )
        .groupBy(schema.attempts.sid);
      const newDoneToday = doneNewRows.length;
      // 复习优先: any due review sentence not yet checked today locks
      // the new-sentence channel until the review set is cleared.
      const reviewLocked = reviewRemaining > 0;

      // Merged prepared count: distinct sentences with a ready
      // generation in either store (word cards or chunks) — one
      // number for the one unified entry.
      const readyCardRows = await db
        .select({ sid: schema.cardSets.sid })
        .from(schema.cardSets)
        .where(
          and(
            eq(schema.cardSets.status, "ready"),
            eq(schema.cardSets.done, 0),
          ),
        );
      const readyChunkRows = await db
        .select({ sid: schema.chunkSets.sid })
        .from(schema.chunkSets)
        .where(eq(schema.chunkSets.status, "ready"));
      const readySidSet = new Set<string>([
        ...readyCardRows.map((r) => r.sid),
        ...readyChunkRows.map((r) => r.sid),
      ]);
      const readyCount = readySidSet.size;

      const totals = await db
        .select({
          n: sql<number>`count(*)`,
          blanks: sql<number>`coalesce(sum(json_array_length(${schema.sentences.blanks})), 0)`,
        })
        .from(schema.sentences)
        .where(sql`json_array_length(${schema.sentences.blanks}) > 0`);
      const progressRows = await db
        .select({
          status: schema.sentenceProgress.status,
          n: sql<number>`count(*)`,
        })
        .from(schema.sentenceProgress)
        .groupBy(schema.sentenceProgress.status);
      const practised =
        progressRows.reduce((sum, r) => sum + r.n, 0) ?? 0;
      const passed =
        progressRows.find((r) => r.status === "passed")?.n ?? 0;
      const learning =
        progressRows.find((r) => r.status === "learning")?.n ?? 0;

      const ft = await db
        .select({
          n: sql<number>`count(*)`,
          correct: sql<number>`coalesce(sum(${schema.attempts.correct}), 0)`,
        })
        .from(schema.attempts)
        .where(eq(schema.attempts.firstTry, 1));
      const wrongWords = await db
        .select({ lemma: schema.attempts.lemma })
        .from(schema.attempts)
        .where(
          and(eq(schema.attempts.firstTry, 1), eq(schema.attempts.correct, 0)),
        )
        .groupBy(schema.attempts.lemma);
      // The wrong-word book also holds manually marked words, even ones
      // never missed — the home count is the union of both sets.
      const markedLemmaRows = await db
        .select({ lemma: schema.markedWords.lemma })
        .from(schema.markedWords);
      // Proper nouns are not wrong-word-book entries (same rule as
      // getWrongBook) — checked on the stored lemma BEFORE lowering
      // the case, since a stored capital is itself the name signal
      // (Brighton).
      const bookLemmas = new Set<string>();
      for (const r of wrongWords) {
        if (!isProperLemma(r.lemma)) {
          bookLemmas.add(r.lemma.trim().toLowerCase());
        }
      }
      for (const r of markedLemmaRows) {
        if (!isProperLemma(r.lemma)) {
          bookLemmas.add(r.lemma.trim().toLowerCase());
        }
      }

      // 已背单词 (the learner's rule, revised 2026-12-05): a 真经
      // word counts as soon as it has been answered correctly at
      // least once — in any recorded attempt, fill-in or meaning
      // quiz, first try or retry, in a book sentence or an imported
      // external one. Wrong-word-book membership no longer gates
      // the count: a word can sit in the book (missed once, or
      // marked) and still count here once it has also been answered
      // correctly somewhere. Only bank lemmas count — a word that
      // exists only in imported external sentences is not a 真经
      // word — and proper nouns are excluded, as everywhere else.
      const correctLemmaRows = await db
        .select({ lemma: schema.attempts.lemma })
        .from(schema.attempts)
        .where(eq(schema.attempts.correct, 1))
        .groupBy(schema.attempts.lemma);
      let learnedWordCount = 0;
      const learnedKeys = new Set<string>();
      for (const r of correctLemmaRows) {
        const key = r.lemma.trim().toLowerCase();
        if (!VOCAB_INDEX.has(key)) continue;
        if (isProperLemma(r.lemma)) continue;
        if (learnedKeys.has(key)) continue;
        learnedKeys.add(key);
        learnedWordCount += 1;
      }

      const chapterRows = await db
        .select({
          chapter: schema.sentences.chapter,
          chapterTitle: schema.sentences.chapterTitle,
          total: sql<number>`count(*)`,
          practised: sql<number>`coalesce(sum(case when ${schema.sentenceProgress.sid} is not null then 1 else 0 end), 0)`,
          passed: sql<number>`coalesce(sum(case when ${schema.sentenceProgress.status} = 'passed' then 1 else 0 end), 0)`,
        })
        .from(schema.sentences)
        .leftJoin(
          schema.sentenceProgress,
          eq(schema.sentenceProgress.sid, schema.sentences.sid),
        )
        .where(sql`json_array_length(${schema.sentences.blanks}) > 0`)
        .groupBy(schema.sentences.chapter)
        .orderBy(asc(schema.sentences.ord));

      // The saved resume point counts only while its sentence is
      // still waiting: once it has been checked today, the ordinary
      // channel buttons already continue from the next sentence.
      let resume = await readResume(ctx);
      if (resume) {
        // A resume point at a sentence that no longer exists (deleted
        // after the point was saved) can never be resumed — drop it.
        const alive = await db
          .select({ sid: schema.sentences.sid })
          .from(schema.sentences)
          .where(eq(schema.sentences.sid, resume.sid));
        if (alive.length === 0) resume = null;
      }
      if (resume) {
        const prog = await db
          .select({ lastSeenDate: schema.sentenceProgress.lastSeenDate })
          .from(schema.sentenceProgress)
          .where(eq(schema.sentenceProgress.sid, resume.sid));
        if (prog[0]?.lastSeenDate === date) {
          // Checked today in the one unified pass — the resume dies.
          resume = null;
        }
        if (
          resume &&
          resume.kind === "custom" &&
          (!resume.sids || resume.sids.length === 0)
        ) {
          resume = null;
        }
      }

      return {
        date,
        newCount: plan.newSids.length,
        reviewCount: plan.reviewSids.length,
        newRemaining,
        reviewRemaining,
        remainingNew,
        batchSize: BATCH_SIZE,
        newDoneToday,
        reviewLocked,
        dailyNewCount,
        totalSentences: totals[0]?.n ?? 0,
        totalBlanks: totals[0]?.blanks ?? 0,
        practisedSentences: practised,
        passedSentences: passed,
        learningSentences: learning,
        wrongWordCount: bookLemmas.size,
        learnedWordCount,
        readyCount,
        // Deprecated aliases mirroring the unified entry (see the
        // response schema note).
        chunkReadyCount: readyCount,
        chunkReviewRemaining: reviewRemaining,
        chunkNewRemaining: newRemaining,
        chunkLocked: reviewLocked,
        firstTryBlanks: ft[0]?.n ?? 0,
        firstTryCorrect: ft[0]?.correct ?? 0,
        resume,
        chapters: chapterRows.map((r) => ({
          chapter: r.chapter,
          chapterTitle: r.chapterTitle,
          total: r.total,
          practised: r.practised,
          passed: r.passed,
        })),
      };
    },
  }),

  getSession: defineAction({
    description:
      "Returns the full sentences for a practice session in the ONE unified practice entry: each sentence carries ALL its questions — its chunk quizzes and its word quizzes together — asked in one pass in the stored items order (chunks and words mixed, sentence start to end; kind distinguishes the formats: chunk options are plain Chinese meanings, word options carry a word-class prefix). Channels: today's review set, an explicit sid list (wrong-book retry), or the new-sentence channel — today's planned new sentences topped up in book order with never-practised ones, with no daily cap (the daily count is a floor, not a ceiling); while any of today's due review sentences is still unchecked, kind=new returns locked=true and no sentences （复习锁）. One pass consumes the sentence for the day — it never has to be practised twice for its chunks and its words separately. The legacy `focus` argument is accepted and ignored. In recall mode (mode=recall; external sentences always count as recall), the recognition repetition cap applies to word questions: a lemma + in-sentence meaning already answered correctly on first try 3 times is not asked again — capped blanks are listed in recallSkipBlanks and capped vocab quizzes are omitted. Recall-mode word quizzes use the structured card design; fill mode keeps the legacy quizzes.",
    request: z.object({
      kind: z.enum(["new", "review", "custom"]),
      sids: z.array(z.string().min(1).max(64)).max(500).optional(),
      mode: z.enum(["fill", "recall"]).optional(),
      focus: z.enum(["words", "chunks"]).optional(),
    }),
    response: z.object({
      kind: z.enum(["new", "review", "custom"]),
      date: z.string(),
      sentences: z.array(sentenceSchema),
      markedLemmas: z.array(z.string()),
      locked: z.boolean(),
      reviewRemaining: z.number(),
    }),
    async handler(ctx, args) {
      const date = shanghaiDate();
      // Opening a session is also a generator beat: pools keep
      // filling while he answers, so the next group is ready when
      // this one ends.
      await tickCardGenQuietly(ctx);
      await tickChunkGenQuietly(ctx);
      let sids: string[] = [];
      let locked = false;
      let reviewRemaining = 0;
      if (args.kind === "custom") {
        // No UI flow loads more than one 20-sentence group at a time
        // (see batchSids in the client); this cap is defence in depth
        // so a stale or oversized request — an old resume record once
        // carried 84 sids — can never again recreate the endless
        // 正在准备这一组句子… load.
        sids = (args.sids ?? []).slice(0, 40);
      } else {
        const plan = await ensureTodayPlan(ctx, date);
        reviewRemaining = await planRemaining(ctx, plan.reviewSids, date);
        if (args.kind === "new" && reviewRemaining > 0) {
          // 复习优先: today's due reviews lock the new-sentence channel
          // until every one of them has been checked today.
          locked = true;
        } else {
          sids = args.kind === "new" ? plan.newSids : plan.reviewSids;
          // Sentences already checked today don't re-enter today's
          // sets — one unified pass (chunks + words together)
          // consumes a sentence for the day, so re-opening a
          // finished group shows what's left, not a re-run that
          // would double-count first-try stats.
          if (sids.length > 0) {
            const checked = await wordCheckedSids(ctx, sids, date);
            sids = sids.filter((sid) => !checked.has(sid));
          }
          if (args.kind === "new" && sids.length < BATCH_SIZE) {
            // One unlimited channel: when today's planned new sentences
            // run out mid-group, keep going with the next never-practised
            // sentences in book order. The daily count is only a floor.
            const more = await nextNewSids(
              ctx,
              plan.newSids,
              BATCH_SIZE - sids.length,
            );
            sids = [...sids, ...more];
          }
        }
      }
      const markedRows = await loadMarkedRows(ctx);
      const sentences = locked
        ? []
        : await loadSentences(
            ctx,
            sids,
            markedRows,
            args.mode === "recall",
          );
      // Any sentence actually served gets a chunk job if it has
      // none yet, so its chunks start generating in the background
      // (this load still serves it with words only — no waiting).
      if (!locked && sids.length > 0) {
        await ensureChunkJobs(ctx, sids).catch(() => undefined);
      }
      return {
        kind: args.kind,
        date,
        sentences,
        markedLemmas: markedRows.map((r) => r.lemma.trim().toLowerCase()),
        locked,
        reviewRemaining,
      };
    },
  }),

  addExternalSentence: defineAction({
    description:
      "Adds one external sentence (a reading question stem, a sentence behind a wrong answer) to the board as a practice sentence ahead of the book in the new-sentence channel. targets name the words to blank; when omitted, the bank words found in the sentence are blanked automatically. Non-bank target words get their dictionary entry looked up in the sentence's context.",
    request: z.object({
      en: z.string().trim().min(1).max(1000),
      cn: z.string().trim().max(1000).optional(),
      targets: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
    }),
    response: z.object({ sid: z.string(), blankCount: z.number() }),
    async handler(ctx, args) {
      const ord = await externalOrdBase(ctx, 1);
      return await insertExternalSentence(
        ctx,
        { en: args.en, cn: args.cn ?? "", targets: args.targets ?? [] },
        ord,
      );
    },
  }),

  importExternalSentences: defineAction({
    description:
      "Batch version of addExternalSentence: imports up to 50 external sentences at once, in the order given, each with an optional Chinese translation and optional target words to blank (bank words auto-detected when omitted).",
    request: z.object({
      items: z
        .array(
          z.object({
            en: z.string().trim().min(1).max(1000),
            cn: z.string().trim().max(1000).optional(),
            targets: z
              .array(z.string().trim().min(1).max(60))
              .max(10)
              .optional(),
          }),
        )
        .min(1)
        .max(50),
    }),
    response: z.object({ added: z.number(), sids: z.array(z.string()) }),
    async handler(ctx, args) {
      const base = await externalOrdBase(ctx, args.items.length);
      const sids: string[] = [];
      for (let i = 0; i < args.items.length; i++) {
        const item = args.items[i];
        if (!item) continue;
        const r = await insertExternalSentence(
          ctx,
          { en: item.en, cn: item.cn ?? "", targets: item.targets ?? [] },
          base + i,
        );
        sids.push(r.sid);
      }
      return { added: sids.length, sids };
    },
  }),

  getExternalSentences: defineAction({
    description:
      "Lists the imported external sentences with their blanked words and whether each has been practised yet.",
    request: z.object({}),
    response: z.object({
      sentences: z.array(
        z.object({
          sid: z.string(),
          en: z.string(),
          cn: z.string(),
          answers: z.array(z.string()),
          practised: z.boolean(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.sentences)
        .where(eq(schema.sentences.chapter, EXT_CHAPTER))
        .orderBy(asc(schema.sentences.ord));
      if (rows.length === 0) return { sentences: [] };
      const prog = await db
        .select({ sid: schema.sentenceProgress.sid })
        .from(schema.sentenceProgress)
        .where(
          inArray(
            schema.sentenceProgress.sid,
            rows.map((r) => r.sid),
          ),
        );
      const doneSet = new Set(prog.map((r) => r.sid));
      return {
        sentences: rows.map((r) => {
          let answers: string[] = [];
          try {
            const parsed: unknown = JSON.parse(r.blanks);
            if (Array.isArray(parsed)) {
              answers = parsed.flatMap((b) => {
                const x = blankSchema.safeParse(b);
                return x.success ? [x.data.answer] : [];
              });
            }
          } catch {
            answers = [];
          }
          return {
            sid: r.sid,
            en: r.en,
            cn: r.cn,
            answers,
            practised: doneSet.has(r.sid),
          };
        }),
      };
    },
  }),

  deleteExternalSentence: defineAction({
    description:
      "Removes one imported external sentence (chapter ext only) together with its progress and attempt records, and scrubs the sid from any stored daily plan and from the resume point so no count or lock can reference it afterwards. Book sentences cannot be deleted through this action.",
    request: z.object({ sid: z.string().min(1).max(64) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ chapter: schema.sentences.chapter })
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      if (!rows[0] || rows[0].chapter !== EXT_CHAPTER) {
        throw new Error("只能删除导入的外部句子。");
      }
      await db
        .delete(schema.attempts)
        .where(eq(schema.attempts.sid, args.sid));
      await db
        .delete(schema.sentenceProgress)
        .where(eq(schema.sentenceProgress.sid, args.sid));
      await db
        .delete(schema.cardSets)
        .where(eq(schema.cardSets.sid, args.sid));
      await db
        .delete(schema.chunkSets)
        .where(eq(schema.chunkSets.sid, args.sid));
      await db
        .delete(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      // Leave no dangling reference behind: a sid left in a stored
      // daily plan can never be checked, so it would count as
      // "remaining" forever and lock the new-sentence channel behind
      // an empty review set; a resume point at the deleted sentence
      // would offer 继续上次 into a session that no longer exists.
      const planRows = await db.select().from(schema.dailyPlan);
      for (const row of planRows) {
        const sids = JSON.parse(row.sids) as string[];
        if (sids.includes(args.sid)) {
          await db
            .update(schema.dailyPlan)
            .set({
              sids: JSON.stringify(sids.filter((s) => s !== args.sid)),
            })
            .where(eq(schema.dailyPlan.id, row.id));
        }
      }
      const resume = await readResume(ctx);
      if (resume && resume.sid === args.sid) {
        await db
          .delete(schema.settings)
          .where(eq(schema.settings.key, RESUME_KEY));
      }
      return { ok: true };
    },
  }),

  recordSentenceResult: defineAction({
    description:
      "Records one finished sentence: stores every blank attempt (the option chosen first, first-try flag, base-form flag, time on the sentence) plus the meaning quizzes of every non-blanked 真经 word answered in it (blankIndex -1, same first-try convention: the printed form when the first pick was right, the picked meaning when wrong) plus the sentence's chunk quizzes (blankIndex -2, same convention, validated against the stored segmentation), and advances the sentence's review schedule (miss -> due tomorrow; correct reviews climb +3d, +7d, then passed). This submit is also the LAZY trigger for correction regeneration: if the sentence carries meaning corrections whose quizzes still lack stored model cards, the constrained v4 consensus regeneration is spawned in the background (never at correction-submit time, never blocking the learner).",
    request: z.object({
      sid: z.string().min(1).max(64),
      sessionKind: z.enum(["new", "review", "custom"]),
      durationMs: z.number().int().min(0).max(3_600_000),
      blanks: z
        .array(
          z.object({
            blankIndex: z.number().int().min(0).max(50),
            typed: z.string().max(200),
            attempts: z.number().int().min(1).max(20),
          }),
        )
        // May be empty when every blank of the sentence sat inside an
        // anchor construction and was asked as a phrase instead.
        .max(50),
      vocabBlanks: z
        .array(
          z.object({
            lemma: z.string().min(1).max(100),
            typed: z.string().max(200),
            attempts: z.number().int().min(1).max(20),
          }),
        )
        .max(50)
        .optional(),
      // Chunk quizzes （语块）: `text` is the chunk's text (any
      // printed case — the server normalises and re-derives the
      // printed form from its own stored segmentation), typed
      // follows the same recall convention as vocabBlanks.
      chunkBlanks: z
        .array(
          z.object({
            text: z.string().min(1).max(160),
            typed: z.string().max(200),
            attempts: z.number().int().min(1).max(20),
          }),
        )
        .max(20)
        .optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const date = shanghaiDate();
      const sentenceRows = await db
        .select()
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const sentenceRow = sentenceRows[0];
      if (!sentenceRow) throw new Error("找不到这句话，可能句子库还没导入。");
      const markedRows = await loadMarkedRows(ctx);
      // Cache-only: the session that asked this sentence's core
      // words already resolved and cached their entries, so the
      // same words are in this sentence's vocab for validation.
      const coreEntries = await loadCoreEntries(ctx, sentenceRow, {
        resolveMissing: false,
      });
      // Validate against the same derivation the session served:
      // corrections and whitelist words included.
      const correctionsBySid = await loadAllCorrections(ctx);
      const whitelist = await loadWhitelistItems(ctx);
      const sentence = toSentence(
        sentenceRow,
        markedRows,
        coreEntries,
        undefined,
        false,
        sentenceListsFor(correctionsBySid, whitelist, args.sid),
      );

      const statements: BatchItem<"sqlite">[] = [];
      let firstTryWrong = 0;
      // durationMs is the whole sentence's time; each blank (and each
      // vocab-word quiz) stores its equal share so stats can average
      // straight to seconds per blank.
      const itemCount =
        args.blanks.length +
        (args.vocabBlanks?.length ?? 0) +
        (args.chunkBlanks?.length ?? 0);
      const perBlankMs = Math.round(args.durationMs / Math.max(itemCount, 1));

      for (const b of args.blanks) {
        const blank = sentence.blanks[b.blankIndex];
        if (!blank) continue;
        const typedNorm = b.typed.trim().toLowerCase();
        const answerNorm = blank.answer.trim().toLowerCase();
        const lemmaNorm = blank.lemma.trim().toLowerCase();
        const correct = typedNorm.length > 0 && typedNorm === answerNorm;
        const baseForm =
          !correct && typedNorm === lemmaNorm && lemmaNorm !== answerNorm;
        if (!correct) firstTryWrong += 1;
        statements.push(
          db.insert(schema.attempts).values({
            sid: args.sid,
            blankIndex: b.blankIndex,
            lemma: blank.lemma,
            answer: blank.answer,
            typed: b.typed,
            correct: correct ? 1 : 0,
            firstTry: 1,
            baseForm: baseForm ? 1 : 0,
            durationMs: perBlankMs,
            sessionKind: args.sessionKind,
            planDate: date,
          }),
        );
        // Retry submissions inside the same check are kept too, marked
        // as not-first-try so they never pollute the headline stats.
        for (let i = 1; i < b.attempts; i += 1) {
          statements.push(
            db.insert(schema.attempts).values({
              sid: args.sid,
              blankIndex: b.blankIndex,
              lemma: blank.lemma,
              answer: blank.answer,
              typed: b.typed,
              correct: correct ? 1 : 0,
              firstTry: 0,
              baseForm: 0,
              durationMs: perBlankMs,
              sessionKind: args.sessionKind,
              planDate: date,
            }),
          );
        }
      }

      // Meaning quizzes answered in this sentence — one for EVERY
      // non-blanked 真经 word in it, marked or not. A lemma counts
      // only when it appears in this sentence as a non-blanked vocab
      // word; the recorded answer is the word's printed form here,
      // derived server-side, never trusted from the client. A miss
      // counts toward this sentence's first-try-wrong total, so the
      // sentence comes back for review and the word lands in the
      // wrong-word book via its attempt row.
      if (args.vocabBlanks && args.vocabBlanks.length > 0) {
        for (const mb of args.vocabBlanks) {
          const key = mb.lemma.trim().toLowerCase();
          if (!key) continue;
          const entry = sentence.vocab.find(
            (v) => !v.blanked && v.lemma.trim().toLowerCase() === key,
          );
          if (!entry) continue;
          const surface = entry.surface || entry.lemma;
          const typedNorm = mb.typed.trim().toLowerCase();
          const surfaceNorm = surface.trim().toLowerCase();
          const correct = typedNorm.length > 0 && typedNorm === surfaceNorm;
          const baseForm =
            !correct && typedNorm === key && key !== surfaceNorm;
          if (!correct) firstTryWrong += 1;
          statements.push(
            db.insert(schema.attempts).values({
              sid: args.sid,
              blankIndex: -1,
              lemma: entry.lemma,
              answer: surface,
              typed: mb.typed,
              correct: correct ? 1 : 0,
              firstTry: 1,
              baseForm: baseForm ? 1 : 0,
              durationMs: perBlankMs,
              sessionKind: args.sessionKind,
              planDate: date,
            }),
          );
          for (let i = 1; i < mb.attempts; i += 1) {
            statements.push(
              db.insert(schema.attempts).values({
                sid: args.sid,
                blankIndex: -1,
                lemma: entry.lemma,
                answer: surface,
                typed: mb.typed,
                correct: correct ? 1 : 0,
                firstTry: 0,
                baseForm: 0,
                durationMs: perBlankMs,
                sessionKind: args.sessionKind,
                planDate: date,
              }),
            );
          }
        }
      }

      // Chunk quizzes （语块）: validated against this sentence's
      // OWN stored segmentation — a chunk counts only when the
      // board itself cut it for this sentence — and recorded with
      // blankIndex -2 under the same convention (the printed chunk
      // text when the first pick was right, the picked meaning when
      // wrong, "" when unattempted). A chunk miss counts toward
      // the sentence's first-try-wrong total exactly like a word
      // miss: the sentence re-enters the review ladder and the
      // chunk lands in the wrong-word book via its attempt row.
      if (args.chunkBlanks && args.chunkBlanks.length > 0) {
        const chunkRows = await db
          .select()
          .from(schema.chunkSets)
          .where(eq(schema.chunkSets.sid, args.sid));
        const storedChunks = chunkRows[0]
          ? parseChunkEntries(chunkRows[0].chunks)
          : [];
        const chunkByKey = new Map(
          storedChunks.map((c) => [
            c.text.trim().toLowerCase().replace(/\s+/g, " "),
            c,
          ]),
        );
        for (const cb of args.chunkBlanks) {
          const key = cb.text.trim().toLowerCase().replace(/\s+/g, " ");
          if (!key) continue;
          const chunk = chunkByKey.get(key);
          if (!chunk) continue;
          const surface =
            sentenceRow.en.slice(chunk.at, chunk.at + chunk.text.length) ||
            chunk.text;
          const typedNorm = cb.typed.trim().toLowerCase();
          const surfaceNorm = surface.trim().toLowerCase();
          const correct = typedNorm.length > 0 && typedNorm === surfaceNorm;
          if (!correct) firstTryWrong += 1;
          statements.push(
            db.insert(schema.attempts).values({
              sid: args.sid,
              blankIndex: -2,
              lemma: key,
              answer: surface,
              typed: cb.typed,
              correct: correct ? 1 : 0,
              firstTry: 1,
              baseForm: 0,
              durationMs: perBlankMs,
              sessionKind: args.sessionKind,
              planDate: date,
            }),
          );
          for (let i = 1; i < cb.attempts; i += 1) {
            statements.push(
              db.insert(schema.attempts).values({
                sid: args.sid,
                blankIndex: -2,
                lemma: key,
                answer: surface,
                typed: cb.typed,
                correct: correct ? 1 : 0,
                firstTry: 0,
                baseForm: 0,
                durationMs: perBlankMs,
                sessionKind: args.sessionKind,
                planDate: date,
              }),
            );
          }
        }
      }

      const progressRows = await db
        .select()
        .from(schema.sentenceProgress)
        .where(eq(schema.sentenceProgress.sid, args.sid));
      const prev = progressRows[0];
      const prevStage = prev?.stage ?? 0;
      const prevWrong = prev?.wrongBlanks ?? 0;
      const prevSeen = prev?.seenCount ?? 0;

      let status: "learning" | "passed" = "learning";
      let stage = 0;
      let dueDate: string | null = addDays(date, 1);
      if (firstTryWrong === 0) {
        if (prevStage >= 2) {
          status = "passed";
          stage = 3;
          dueDate = null;
        } else if (prevStage === 1) {
          stage = 2;
          dueDate = addDays(date, 7);
        } else {
          stage = 1;
          dueDate = addDays(date, 3);
        }
      }

      const progressValues = {
        sid: args.sid,
        status,
        stage,
        wrongBlanks: prevWrong + firstTryWrong,
        seenCount: prevSeen + 1,
        lastSeenDate: date,
        dueDate,
      };
      statements.push(
        db
          .insert(schema.sentenceProgress)
          .values(progressValues)
          .onConflictDoUpdate({
            target: schema.sentenceProgress.sid,
            set: {
              status: progressValues.status,
              stage: progressValues.stage,
              wrongBlanks: progressValues.wrongBlanks,
              seenCount: progressValues.seenCount,
              lastSeenDate: progressValues.lastSeenDate,
              dueDate: progressValues.dueDate,
            },
          }),
      );

      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);

      // Spark card pools are discarded per pool, per batch: this
      // sentence's prepared set is marked answered, and only when
      // EVERY sentence of its batch has been answered is the whole
      // batch deleted at once. Other pools' batches — and this
      // batch's unanswered sentences — keep their cards.
      const setRows = await db
        .select({ batch: schema.cardSets.batch })
        .from(schema.cardSets)
        .where(eq(schema.cardSets.sid, args.sid));
      if (setRows.length > 0) {
        await db
          .update(schema.cardSets)
          .set({ done: 1 })
          .where(eq(schema.cardSets.sid, args.sid));
        const batches = [...new Set(setRows.map((r) => r.batch))];
        for (const batch of batches) {
          const batchRows = await db
            .select({ done: schema.cardSets.done })
            .from(schema.cardSets)
            .where(eq(schema.cardSets.batch, batch));
          if (
            batchRows.length > 0 &&
            batchRows.every((r) => r.done === 1)
          ) {
            await db
              .delete(schema.cardSets)
              .where(eq(schema.cardSets.batch, batch));
          }
        }
      }

      // LAZY CORRECTION REGENERATION （懒更新， the learner's
      // ruling, 2026-12-05): this submit is the trigger point for
      // correction regeneration — never the correction submit
      // itself, so regeneration can never interrupt an answer in
      // progress. When this sentence carries meaning corrections
      // whose quizzes still have no stored model cards (the live
      // card row survived this submit's batch bookkeeping and is
      // pending), spawn the constrained v4 consensus regeneration
      // in the background with his confirmed meanings as binding
      // constraints. The spawn is fire-and-forget bookkeeping
      // only: this response returns immediately, the learner goes
      // straight to the next sentence, and the task replaces the
      // wrong question whenever it lands. When the batch was just
      // discarded above there is no live row to fill — the
      // periodic generator rebuilds the sentence (corrected plan
      // included) when it is next prepared, so nothing is lost.
      const corrRows = await db
        .select()
        .from(schema.meaningCorrections)
        .where(eq(schema.meaningCorrections.sid, args.sid));
      if (corrRows.length > 0) {
        const csRows = await db
          .select()
          .from(schema.cardSets)
          .where(eq(schema.cardSets.sid, args.sid));
        const cs = csRows[0];
        if (cs && cs.status === "pending") {
          const plan = parseCardPlan(cs.plan);
          const cards = parseStoredCards(cs.cards);
          let dropped: string[] = [];
          try {
            const d = JSON.parse(cs.dropped) as unknown;
            if (Array.isArray(d)) {
              dropped = d.filter(
                (x): x is string => typeof x === "string",
              );
            }
          } catch {
            dropped = [];
          }
          const droppedSet = new Set(dropped);
          const corrLemmas = new Set(
            corrRows.map((r) => r.lemma.trim().toLowerCase()),
          );
          const needsRegen = plan.some(
            (q) =>
              corrLemmas.has(q.lemma.trim().toLowerCase()) &&
              !cards.has(q.key) &&
              !droppedSet.has(q.key),
          );
          if (needsRegen) {
            await maybeSpawnCorrectionRegen(
              ctx,
              args.sid,
              sentenceRow.en,
              corrRows.map((r) => ({ word: r.lemma, mean: r.mean })),
            );
          }
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getWrongBook: defineAction({
    description:
      "Returns the wrong-word book: every word missed on a first try, plus every word the learner manually marked as unknown (marked=true; a marked word that was never missed shows 0 misses and the sentence where it was first marked), with miss count, the last wrong text typed, its meaning and phonetics, and an example sentence to jump back to.",
    request: z.object({}),
    response: z.object({
      words: z.array(
        z.object({
          lemma: z.string(),
          answer: z.string(),
          pos: z.string(),
          mean: z.string(),
          ph: z.string(),
          misses: z.number(),
          marked: z.boolean(),
          // Model review flagged this learner-picked phrase as a
          // suspected mis-pick; the learner confirms or deletes it.
          suspect: z.boolean(),
          suspectReason: z.string(),
          lastTyped: z.string(),
          lastDate: z.string(),
          sid: z.string(),
          en: z.string(),
          cn: z.string(),
          // The learner's own note on this word, when he wrote one.
          note: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const wrong = await db
        .select()
        .from(schema.attempts)
        .where(
          and(eq(schema.attempts.firstTry, 1), eq(schema.attempts.correct, 0)),
        )
        .orderBy(asc(schema.attempts.id));
      const byLemma = new Map<
        string,
        { misses: number; last: (typeof wrong)[number] }
      >();
      for (const row of wrong) {
        const entry = byLemma.get(row.lemma);
        if (entry) {
          entry.misses += 1;
          entry.last = row;
        } else {
          byLemma.set(row.lemma, { misses: 1, last: row });
        }
      }
      const markedRows = await db.select().from(schema.markedWords);
      // A corrected word shows its corrected meaning in the book
      // too — the book must not keep teaching the meaning he
      // already disowned.
      const correctionsBySid = await loadAllCorrections(ctx);
      const markedByKey = new Map(
        markedRows.map((r) => [r.lemma.trim().toLowerCase(), r]),
      );
      const wordNoteRows = await db.select().from(schema.wordNotes);
      const noteByLemma = new Map(
        wordNoteRows.map((r) => [r.lemma.trim().toLowerCase(), r.note]),
      );

      // Example sentences: the last-missed sentence per word, plus the
      // first-marked sentence for marked words with no misses yet.
      const sidSet = new Set<string>();
      for (const e of byLemma.values()) {
        if (e.last?.sid) sidSet.add(e.last.sid);
      }
      for (const r of markedRows) {
        if (r.firstSid) sidSet.add(r.firstSid);
      }
      const sids = [...sidSet];
      const sentences =
        sids.length > 0
          ? await db
              .select()
              .from(schema.sentences)
              .where(inArray(schema.sentences.sid, sids))
          : [];
      const sentenceBySid = new Map(sentences.map((s) => [s.sid, s]));
      // Cache-only core entries, so a missed core word that no word
      // list glosses (description) still finds its vocab entry here
      // and shows its meaning in the book.
      const wrongBookLookups = await loadLookupCache(ctx);
      const coreBySid = new Map<string, VocabEntry[]>();
      for (const s of sentences) {
        coreBySid.set(
          s.sid,
          await loadCoreEntries(ctx, s, {
            resolveMissing: false,
            lookups: wrongBookLookups,
          }),
        );
      }
      // Chunk entries: a missed chunk quiz (blankIndex -2) is
      // neither a blank nor a vocab word of its sentence — its
      // meaning lives in the sentence's stored segmentation.
      const chunkMeanBySid = new Map<string, Map<string, string>>();
      if (sids.length > 0) {
        const chunkRows = await db
          .select()
          .from(schema.chunkSets)
          .where(inArray(schema.chunkSets.sid, sids));
        for (const r of chunkRows) {
          const m = new Map<string, string>();
          for (const c of parseChunkEntries(r.chunks)) {
            m.set(
              c.text.trim().toLowerCase().replace(/\s+/g, " "),
              c.mean,
            );
          }
          if (m.size > 0) chunkMeanBySid.set(r.sid, m);
        }
      }

      // Proper nouns never belong in the wrong-word book (the
      // learner's rule: 地名、人名、机构名不用记） — a name that was
      // asked before this rule existed (Brighton, picked wrong and
      // recorded) is filtered out here, by its stored lemma and by
      // its printed form in the sentence it was missed in. Its
      // attempt rows stay in the history; it simply never shows as
      // a word to learn again.
      const isProperBookEntry = (
        lemma: string,
        sid?: string,
        answer?: string,
      ): boolean => {
        if (isProperLemma(lemma)) return true;
        if (sid && answer) {
          const sRow = sentenceBySid.get(sid);
          if (sRow && isProperInSentence(answer, sRow.en)) return true;
        }
        return false;
      };
      for (const [lemma, entry] of [...byLemma.entries()]) {
        if (isProperBookEntry(lemma, entry.last?.sid, entry.last?.answer)) {
          byLemma.delete(lemma);
        }
      }

      const words = [...byLemma.entries()].map(([lemma, entry]) => {
        const last = entry.last;
        const sentenceRow = last ? sentenceBySid.get(last.sid) : undefined;
        const sentence = sentenceRow
          ? toSentence(
              sentenceRow,
              markedRows,
              coreBySid.get(sentenceRow.sid),
              undefined,
              false,
              { corrections: correctionsBySid.get(sentenceRow.sid) },
            )
          : undefined;
        const blank = sentence?.blanks.find((b) => b.lemma === lemma);
        // Marked-word attempts are not blanks of their sentence — their
        // entry lives in the sentence's vocab list (or the marked row).
        const vocabEntry = sentence?.vocab.find((v) => v.lemma === lemma);
        const markedRow = markedByKey.get(lemma.trim().toLowerCase());
        // A chunk attempt's entry lives in the sentence's stored
        // segmentation; it shows as a 语块 with the chunk's own
        // whole meaning.
        const chunkMean = last
          ? chunkMeanBySid
              .get(last.sid)
              ?.get(lemma.trim().toLowerCase().replace(/\s+/g, " "))
          : undefined;
        return {
          lemma,
          answer: last?.answer ?? lemma,
          pos:
            blank?.pos ??
            vocabEntry?.pos ??
            (chunkMean !== undefined ? "语块" : (markedRow?.pos ?? "")),
          mean:
            blank?.mean ??
            vocabEntry?.mean ??
            chunkMean ??
            markedRow?.mean ??
            "",
          ph: blank?.ph ?? vocabEntry?.ph ?? markedRow?.ph ?? "",
          misses: entry.misses,
          marked: markedByKey.has(lemma.trim().toLowerCase()),
          suspect: markedRow?.suspect === 1,
          suspectReason:
            markedRow?.suspect === 1 ? markedRow.suspectReason : "",
          lastTyped: last?.typed ?? "",
          lastDate: last?.planDate ?? "",
          sid: last?.sid ?? "",
          en: sentence?.en ?? "",
          cn: sentence?.cn ?? "",
          note: noteByLemma.get(lemma.trim().toLowerCase()) ?? null,
        };
      });

      // Marked words that have never been missed still belong in the
      // book — marking is exactly "put it in the wrong-word book".
      for (const [key, row] of markedByKey) {
        // A marked name is not a book entry either (cleanup removes
        // such rows; this keeps the book clean even before it runs).
        if (isProperBookEntry(row.lemma, row.firstSid, row.lemma)) {
          continue;
        }
        const already = words.some(
          (w) => w.lemma.trim().toLowerCase() === key,
        );
        if (already) continue;
        const sentenceRow = row.firstSid
          ? sentenceBySid.get(row.firstSid)
          : undefined;
        const sentence = sentenceRow
          ? toSentence(
              sentenceRow,
              markedRows,
              coreBySid.get(sentenceRow.sid),
              undefined,
              false,
              { corrections: correctionsBySid.get(sentenceRow.sid) },
            )
          : undefined;
        const vocabEntry = sentence?.vocab.find(
          (v) => v.lemma.trim().toLowerCase() === key,
        );
        words.push({
          lemma: row.lemma,
          answer: vocabEntry?.surface || row.lemma,
          // The sense the word carries in the sentence it was
          // marked in (sense-resolved by toSentence) leads, like
          // the attempt-derived entries above; the gloss stored at
          // mark time is only the fallback — it can predate a
          // resolution or carry a dictionary first sense (mine
          // marked from "mining equipment" stored 矿；地雷）.
          pos: vocabEntry?.pos ?? row.pos,
          mean: vocabEntry?.mean ?? row.mean,
          ph: vocabEntry?.ph ?? row.ph,
          misses: 0,
          marked: true,
          suspect: row.suspect === 1,
          suspectReason: row.suspect === 1 ? row.suspectReason : "",
          lastTyped: "",
          lastDate: "",
          sid: row.firstSid,
          en: sentence?.en ?? "",
          cn: sentence?.cn ?? "",
          note: noteByLemma.get(key) ?? null,
        });
      }

      words.sort(
        (a, b) => b.misses - a.misses || a.lemma.localeCompare(b.lemma),
      );
      return { words };
    },
  }),

  lookupWord: defineAction({
    description:
      "Returns the dictionary entry for any word tapped in a finished sentence, so the popup can show its Chinese meaning before asking about the wrong-word book: the bank's own entry for bank words, the stored entry for already-marked words, the book HTML's bundled dictionary for other glossed words (instant, fromDict=true), otherwise a dictionary lookup in the sentence's context (cached for next time; looking a word up does NOT mark it). Also reports whether the word is already in the marked set.",
    request: z.object({
      word: z.string().min(1).max(100),
      sid: z.string().max(64).optional(),
    }),
    response: lookupWordResponse,
    async handler(ctx, args): Promise<z.infer<typeof lookupWordResponse>> {
      const resolved = await resolveWordEntry(ctx, args.word, args.sid);
      const db = ctx.db<typeof schema>();
      const noteRows = await db
        .select()
        .from(schema.wordNotes)
        .where(
          eq(
            schema.wordNotes.lemma,
            resolved.entry.lemma.trim().toLowerCase(),
          ),
        );
      return {
        lemma: resolved.entry.lemma,
        pos: resolved.entry.pos,
        mean: resolved.entry.mean,
        ph: resolved.entry.ph,
        custom: resolved.custom,
        fromDict: resolved.fromDict,
        marked: resolved.marked,
        note: noteRows[0]?.note ?? null,
        altSenses: resolved.custom
          ? []
          : (
              VOCAB_ALTS.get(resolved.entry.lemma.trim().toLowerCase()) ??
              []
            ).filter(
              (a) =>
                !(
                  a.pos === resolved.entry.pos &&
                  a.mean === resolved.entry.mean
                ),
            ),
      };
    },
  }),

  markWord: defineAction({
    description:
      "Marks a word the learner tapped in a finished sentence as unknown: it joins the wrong-word book immediately and will be quizzed with a 6-way meaning choice the next time it appears in a practised sentence. Any word can be marked — bank words store the bank's own entry; a word outside the bank stores its looked-up entry (custom=true in the response). Re-marking the same word just bumps its mark count. Returns the canonical entry the word was stored under.",
    request: z.object({
      word: z.string().min(1).max(100),
      sid: z.string().max(64).optional(),
    }),
    response: markWordResponse,
    async handler(ctx, args): Promise<z.infer<typeof markWordResponse>> {
      const db = ctx.db<typeof schema>();
      const resolved = await resolveWordEntry(ctx, args.word, args.sid);
      const { entry, custom, fromDict } = resolved;
      // Proper nouns are never marked: a name (Brighton, Peter
      // Bourne) is not vocabulary — the learner's rule is that it
      // never enters the wrong-word book and is never quizzed. The
      // popup still SHOWS its meaning via lookupWord; it just can't
      // be stored as a word to learn.
      let proper = isProperLemma(entry.lemma);
      if (!proper && args.sid) {
        const sRows = await db
          .select({ en: schema.sentences.en })
          .from(schema.sentences)
          .where(eq(schema.sentences.sid, args.sid));
        if (sRows[0] && isProperInSentence(args.word, sRows[0].en)) {
          proper = true;
        }
      }
      if (proper) {
        throw new Error(
          `「${entry.lemma}」是专有名词（人名 / 地名 / 机构名），不用记，也不会进错词本——阅读里认出它是名字就行。`,
        );
      }

      await db
        .insert(schema.markedWords)
        .values({
          lemma: entry.lemma,
          pos: entry.pos,
          mean: entry.mean,
          ph: entry.ph,
          custom: custom ? 1 : 0,
          markedCount: 1,
          firstSid: args.sid ?? "",
        })
        .onConflictDoUpdate({
          target: schema.markedWords.lemma,
          set: {
            markedCount: sql`${schema.markedWords.markedCount} + 1`,
          },
        });
      ctx.invalidateQueries();
      return {
        ok: true as const,
        lemma: entry.lemma,
        pos: entry.pos,
        mean: entry.mean,
        ph: entry.ph,
        custom,
        fromDict,
        suspect: false,
        suspectReason: "",
      };
    },
  }),

  markPhrase: defineAction({
    description:
      "Saves what the learner picked word by word in a finished sentence (tapped in the sentence — never typed) as a marked unit: ONE word saves as a single word; two or more words save as a phrase. The picked words need NOT be consecutive — framework phrases whose fixed parts wrap variable middle words (between … and, take … into account) are picked by tapping just the fixed parts, in sentence order, with at most a few words between neighbouring picks; `indices` (the sentence token index of each pick) pins the selection exactly when the client sends it. The unit joins the wrong-word book immediately and is quizzed as one unit with a 6-way meaning choice wherever it appears again, exactly like the board's built-in phrases. Its entry is resolved in that sentence's context (a built-in phrase keeps its own entry). A multi-word pick that is not a built-in phrase is reviewed by the model at save time: when the picked words probably do NOT form a real phrase in this sentence, the row is stored flagged suspect (suspect=true with a one-line Chinese reason) so the learner is asked to confirm or delete it — a wrong unit is never stored silently.",
    request: z.object({
      sid: z.string().min(1).max(64),
      phrase: z.string().min(1).max(100),
      indices: z.array(z.number().int().min(0).max(500)).max(8).optional(),
    }),
    response: markWordResponse,
    async handler(ctx, args): Promise<z.infer<typeof markWordResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const row = rows[0];
      if (!row) throw new Error("找不到这句话。");
      // The picked words must stand in THIS sentence, in the order
      // picked — the learner tapped them in place, so anything else
      // is a stale or forged selection. They need not be neighbours:
      // a framework phrase's fixed parts can wrap other words.
      const wanted =
        args.phrase.toLowerCase().match(/[a-z]+(?:['’][a-z]+)?/g) ?? [];
      if (wanted.length < 1) {
        throw new Error("先点选要存的词。");
      }
      if (wanted.length > 6) {
        throw new Error("选的词太多了，最多 6 个。");
      }
      const toks: Array<{ text: string; start: number; end: number }> = [];
      const tokRe = /[A-Za-z]+(?:['’][A-Za-z]+)?/g;
      let tm: RegExpExecArray | null;
      while ((tm = tokRe.exec(row.en)) !== null) {
        toks.push({
          text: tm[0].toLowerCase(),
          start: tm.index,
          end: tm.index + tm[0].length,
        });
      }
      // Locate the picks: exact token indices when the client sent
      // them, else a contiguous run, else an in-order subsequence
      // with at most 6 unpicked words between neighbouring picks.
      let pickIdx: number[] | null = null;
      if (args.indices && args.indices.length === wanted.length) {
        const idxs = [...args.indices].sort((a, b) => a - b);
        if (idxs.every((v, k) => toks[v]?.text === wanted[k])) {
          pickIdx = idxs;
        }
      }
      if (!pickIdx) {
        for (let i = 0; i + wanted.length <= toks.length && !pickIdx; i += 1) {
          if (wanted.every((w, k) => toks[i + k]?.text === w)) {
            pickIdx = wanted.map((_, k) => i + k);
          }
        }
      }
      if (!pickIdx) {
        const found: number[] = [];
        let cursor = 0;
        let ok = true;
        for (const w of wanted) {
          let hit = -1;
          for (let j = cursor; j < toks.length; j += 1) {
            if (found.length > 0 && j - (found[found.length - 1] as number) > 7) {
              break;
            }
            if (toks[j]?.text === w) {
              hit = j;
              break;
            }
          }
          if (hit === -1) {
            ok = false;
            break;
          }
          found.push(hit);
          cursor = hit + 1;
        }
        if (ok && found.length === wanted.length) pickIdx = found;
      }
      if (!pickIdx) {
        throw new Error("选的词在这句话里对不上，按句中的顺序重新点选。");
      }
      const firstTok = toks[pickIdx[0] as number] as {
        start: number;
        end: number;
      };
      const lastTok = toks[pickIdx[pickIdx.length - 1] as number] as {
        start: number;
        end: number;
      };
      const contiguous =
        pickIdx.length > 0 &&
        pickIdx.every((v, k) => k === 0 || v === (pickIdx[k - 1] as number) + 1);
      // The full span as printed (for a framework pick this includes
      // the variable middle words — context for resolution/review).
      const surface = row.en.slice(firstTok.start, lastTok.end);
      // What gets resolved and stored: the picked words themselves,
      // joined — for "between … and" that is "between and", whose
      // parts the vocab matcher re-finds across a gap, exactly like
      // a separable phrasal verb.
      const composed = pickIdx
        .map((i) => row.en.slice(toks[i]?.start, toks[i]?.end))
        .join(" ");
      // A pick that is really a name (the National Elm Collection)
      // is a proper noun, not a unit to learn.
      if (
        isProperInSentence(surface, row.en) ||
        (wanted.length === 1 && isProperInSentence(composed, row.en))
      ) {
        throw new Error(
          `「${surface}」是专有名词（人名 / 地名 / 机构名），不用记，也不会进错词本——阅读里认出它是名字就行。`,
        );
      }
      // Resolve the UNIT itself, in four tiers:
      //  1. a single word resolves as a word (markWord's own path);
      //  2. a built-in phrase (contiguous span or composed picks)
      //     keeps its canonical entry — no review needed, the table
      //     vouches for it;
      //  3. a unit already stored keeps its stored entry — it was
      //     resolved (and reviewed) when first saved;
      //  4. any other multi-word pick gets ONE model call that both
      //     glosses the unit in this sentence AND reviews it: do the
      //     picked words genuinely form a phrase here? (Resolving an
      //     unknown pick through the word resolver instead would
      //     silently collapse it onto its first word's entry —
      //     "breeze to" coming back as just "breeze".) A failed
      //     model call falls back to the word resolver, unflagged —
      //     the save never blocks on the review.
      let entry: VocabEntry;
      let custom: boolean;
      let fromDict = false;
      let suspect = false;
      let suspectReason = "";
      const knownPhrase =
        wanted.length >= 2
          ? (resolvePhraseEntry(surface) ?? resolvePhraseEntry(composed))
          : undefined;
      if (wanted.length === 1) {
        const resolved = await resolveWordEntry(ctx, composed, args.sid);
        entry = resolved.entry;
        custom = resolved.custom;
        fromDict = resolved.fromDict;
      } else if (knownPhrase) {
        entry = knownPhrase;
        custom = true;
      } else {
        const storedRows = await db.select().from(schema.markedWords);
        const stored = storedRows.find(
          (r) =>
            r.lemma.trim().toLowerCase() ===
            composed.trim().toLowerCase(),
        );
        if (stored) {
          entry = {
            lemma: stored.lemma,
            pos: stored.pos,
            mean: stored.mean,
            ph: stored.ph,
          };
          custom = stored.custom === 1;
          suspect = stored.suspect === 1;
          suspectReason = suspect ? stored.suspectReason : "";
        } else {
          try {
            const judged = await ctx.inference.complete(
              `A Chinese IELTS learner picked some words in an English sentence and wants to save them as ONE unit to learn. Give the unit's dictionary entry AS USED IN THIS SENTENCE, and judge whether the picked words genuinely form a real English phrase, fixed collocation or framework construction in this sentence.\n\nSentence: "${row.en}"\nThe sentence's Chinese translation: "${row.cn}"\nPicked words (in order): ${wanted.map((w) => `"${w}"`).join(", ")}\n${contiguous ? `The picked words stand consecutively in the sentence, as "${surface}".` : `The picked words are NOT consecutive: in the sentence they appear as "${surface}", with other words between the picks. Framework constructions whose fixed parts wrap variable words (between … and, take … into account, the … the …) DO count as real phrases.`}\n\nlemma is the unit's canonical form (inflected verb → base form, e.g. "held in" → "hold in"; a framework's lemma is its fixed parts joined, e.g. "between and"). pos is the unit's part of speech as Chinese textbooks print it (phr. v. / phr. / prep. …). mean is the unit's Chinese meaning in this sentence, in the terse exam-gloss style of a Chinese vocabulary book — the meaning only, no examples, no English. ph is the IPA transcription between slashes, or an empty string if unsure.\nvalid=true when the picks form a genuine unit a learner should memorise as a whole (phrasal verb, collocation, idiom, framework construction). valid=false when they are just words that happen to stand near each other without forming a unit — for example a content word plus a following "to" that belongs to the next clause, or two fixed parts that do not actually pair up in this sentence. reason is ONE short Chinese sentence explaining the validity judgement, written for the learner (it is shown to him when valid=false).`,
              {
                schema: z.object({
                  lemma: z.string(),
                  pos: z.string(),
                  mean: z.string(),
                  ph: z.string(),
                  valid: z.boolean(),
                  reason: z.string(),
                }),
                timeout_secs: 25,
              },
            );
            const judgedLemma = judged.lemma.trim();
            const judgedMean = judged.mean.trim();
            if (!judgedLemma || !judgedMean) {
              throw new Error("empty judgement");
            }
            entry = {
              lemma: judgedLemma,
              pos: judged.pos.trim() || "phr.",
              mean: judgedMean,
              ph: judged.ph.trim(),
            };
            custom = true;
            if (!judged.valid) {
              suspect = true;
              suspectReason = judged.reason.trim().slice(0, 200);
            }
          } catch {
            const resolved = await resolveWordEntry(
              ctx,
              contiguous ? surface : composed,
              args.sid,
            );
            entry = resolved.entry;
            custom = resolved.custom;
            fromDict = resolved.fromDict;
          }
        }
      }
      await db
        .insert(schema.markedWords)
        .values({
          lemma: entry.lemma,
          pos: entry.pos,
          mean: entry.mean,
          ph: entry.ph,
          custom: custom ? 1 : 0,
          suspect: suspect ? 1 : 0,
          suspectReason,
          markedCount: 1,
          firstSid: args.sid,
        })
        .onConflictDoUpdate({
          target: schema.markedWords.lemma,
          set: {
            markedCount: sql`${schema.markedWords.markedCount} + 1`,
            suspect: suspect ? 1 : 0,
            suspectReason,
          },
        });
      ctx.invalidateQueries();
      return {
        ok: true as const,
        lemma: entry.lemma,
        pos: entry.pos,
        mean: entry.mean,
        ph: entry.ph,
        custom,
        fromDict,
        suspect,
        suspectReason,
      };
    },
  }),

  resolveSuspectPhrase: defineAction({
    description:
      "Settles a marked phrase the model review flagged as a suspected mis-pick: keep=true clears the flag (the learner confirms the phrase is real and it stays in the wrong-word book); keep=false deletes the marked row entirely (past attempts, if any, stay in the history).",
    request: z.object({
      lemma: z.string().min(1).max(100),
      keep: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const key = args.lemma.trim().toLowerCase();
      const rows = await db
        .select({
          lemma: schema.markedWords.lemma,
          pos: schema.markedWords.pos,
        })
        .from(schema.markedWords);
      const hit = rows.find((r) => r.lemma.trim().toLowerCase() === key);
      if (hit) {
        if (args.keep) {
          await db
            .update(schema.markedWords)
            .set({ suspect: 0, suspectReason: "" })
            .where(eq(schema.markedWords.lemma, hit.lemma));
        } else {
          await db
            .delete(schema.markedWords)
            .where(eq(schema.markedWords.lemma, hit.lemma));
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  unmarkWord: defineAction({
    description:
      "Removes a word from the marked set: it stops being quizzed in future sentences. Its past attempts stay in the records, so if it was ever missed it remains in the wrong-word book as a missed word. Accepts the word in any printed form.",
    request: z.object({
      lemma: z.string().min(1).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const key = args.lemma.trim().toLowerCase();
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          lemma: schema.markedWords.lemma,
          pos: schema.markedWords.pos,
        })
        .from(schema.markedWords);
      const hit =
        rows.find((r) => r.lemma.trim().toLowerCase() === key) ??
        rows.find((r) =>
          stemCandidates(key).includes(r.lemma.trim().toLowerCase()),
        ) ??
        // The book may store another form of the word ("smaller"
        // for a removal tapped on "small"): the form family decides.
        rows.find((r) =>
          markedMatchKeys(r.lemma, r.pos).includes(key),
        );
      if (hit) {
        await db
          .delete(schema.markedWords)
          .where(eq(schema.markedWords.lemma, hit.lemma));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getWordQuiz: defineAction({
    description:
      "Returns the 6-way meaning quiz for one non-blanked word in one sentence, for words whose quiz is not in the session payload — a custom word marked after the session was loaded (the payload already carries quizzes for every 真经 word in its sentences). The word may be given in any printed form; null when the word doesn't appear in the sentence as a non-blanked word. In recall mode (or for an external sentence, which is always recognition) the quiz uses the structured card design, matching the session payload.",
    request: z.object({
      sid: z.string().min(1).max(64),
      word: z.string().min(1).max(100),
      mode: z.enum(["fill", "recall"]).optional(),
    }),
    response: z.object({ quiz: vocabQuizSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const row = rows[0];
      if (!row) return { quiz: null };
      const markedRows = await loadMarkedRows(ctx);
      const coreEntries = await loadCoreEntries(ctx, row, {
        resolveMissing: false,
      });
      await loadBlacklistPairs(ctx);
      const correctionsBySid = await loadAllCorrections(ctx);
      const whitelist = await loadWhitelistItems(ctx);
      const sentence = toSentence(
        row,
        markedRows,
        coreEntries,
        undefined,
        false,
        sentenceListsFor(correctionsBySid, whitelist, args.sid),
      );
      const structured =
        args.mode === "recall" || row.chapter === EXT_CHAPTER;
      const word = args.word.trim().toLowerCase();
      // A phrase is looked up by its canonical lemma directly.
      if (/\s/.test(word)) {
        const phraseHit = sentence.vocab.find(
          (v) => !v.blanked && v.lemma.trim().toLowerCase() === word,
        );
        if (phraseHit) {
          const vocabLemmas = new Set(
            sentence.vocab.map((v) => v.lemma.toLowerCase()),
          );
          const quiz = buildVocabQuiz(
            row.sid,
            row.chapter,
            row.subset,
            phraseHit,
            vocabLemmas,
            structured,
          );
          return {
            quiz: structured
              ? await overlayQuizCards(ctx, row.sid, quiz)
              : quiz,
          };
        }
      }
      const bankEntry = resolveBankEntry(word);
      let entry: VocabWord | undefined;
      if (bankEntry) {
        const bankKey = bankEntry.lemma.trim().toLowerCase();
        entry = sentence.vocab.find(
          (v) => !v.blanked && v.lemma.trim().toLowerCase() === bankKey,
        );
      }
      if (!entry) {
        let token = word;
        if (token.endsWith("'s")) token = token.slice(0, -2);
        const cands = new Set(stemCandidates(token));
        entry = sentence.vocab.find(
          (v) =>
            !v.blanked &&
            (cands.has(v.lemma.trim().toLowerCase()) ||
              v.surface.trim().toLowerCase() === word),
        );
      }
      if (!entry) return { quiz: null };
      const vocabLemmas = new Set(
        sentence.vocab.map((v) => v.lemma.toLowerCase()),
      );
      const quiz = buildVocabQuiz(
        row.sid,
        row.chapter,
        row.subset,
        entry,
        vocabLemmas,
        structured,
      );
      return {
        quiz: structured ? await overlayQuizCards(ctx, row.sid, quiz) : quiz,
      };
    },
  }),

  saveWordNote: defineAction({
    description:
      "Saves the learner's own note on a word (or phrase), keyed by its canonical lemma so the note follows the word into every sentence, review and the wrong-word book. An empty note deletes the saved one. Notes are the learner's own writing and are never touched by resetProgress.",
    request: z.object({
      lemma: z.string().min(1).max(100),
      note: z.string().max(1000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const key = args.lemma.trim().toLowerCase();
      const note = args.note.trim();
      if (!note) {
        await db
          .delete(schema.wordNotes)
          .where(eq(schema.wordNotes.lemma, key));
      } else {
        await db
          .insert(schema.wordNotes)
          .values({ lemma: key, note, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.wordNotes.lemma,
            set: { note, updatedAt: new Date() },
          });
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  saveSentenceNote: defineAction({
    description:
      "Saves the learner's own note on one whole sentence, keyed by sid, shown (collapsed) whenever that sentence comes back after it is finished. An empty note deletes the saved one.",
    request: z.object({
      sid: z.string().min(1).max(64),
      note: z.string().max(1000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ sid: schema.sentences.sid })
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      if (!rows[0]) throw new Error("找不到这句话，可能句子库还没导入。");
      const note = args.note.trim();
      if (!note) {
        await db
          .delete(schema.sentenceNotes)
          .where(eq(schema.sentenceNotes.sid, args.sid));
      } else {
        await db
          .insert(schema.sentenceNotes)
          .values({ sid: args.sid, note, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.sentenceNotes.sid,
            set: { note, updatedAt: new Date() },
          });
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getStats: defineAction({
    description:
      "Returns per-day first-try statistics (blanks attempted, first-try correct, accuracy, average seconds per blank, sentences checked) plus lifetime totals, for comparing fill-in-blank efficiency over time.",
    request: z.object({}),
    response: z.object({
      days: z.array(
        z.object({
          date: z.string(),
          blanks: z.number(),
          correct: z.number(),
          accuracy: z.number(),
          avgSecondsPerBlank: z.number(),
          sentences: z.number(),
          wrongWords: z.number(),
        }),
      ),
      totals: z.object({
        blanks: z.number(),
        correct: z.number(),
        accuracy: z.number(),
        avgSecondsPerBlank: z.number(),
        sentences: z.number(),
        studyDays: z.number(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          date: schema.attempts.planDate,
          blanks: sql<number>`count(*)`,
          correct: sql<number>`coalesce(sum(${schema.attempts.correct}), 0)`,
          totalMs: sql<number>`coalesce(sum(${schema.attempts.durationMs}), 0)`,
          sentences: sql<number>`count(distinct ${schema.attempts.sid})`,
          wrongWords: sql<number>`count(distinct case when ${schema.attempts.correct} = 0 then ${schema.attempts.lemma} end)`,
        })
        .from(schema.attempts)
        .where(eq(schema.attempts.firstTry, 1))
        .groupBy(schema.attempts.planDate)
        .orderBy(asc(schema.attempts.planDate));

      const days = rows.map((r) => ({
        date: r.date,
        blanks: r.blanks,
        correct: r.correct,
        accuracy: r.blanks > 0 ? r.correct / r.blanks : 0,
        // durationMs is stored per blank as its equal share of the
        // sentence's total time, so this is a true per-blank average.
        avgSecondsPerBlank:
          r.blanks > 0 ? r.totalMs / r.blanks / 1000 : 0,
        sentences: r.sentences,
        wrongWords: r.wrongWords,
      }));
      const totalsBlanks = days.reduce((s, d) => s + d.blanks, 0);
      const totalsCorrect = days.reduce((s, d) => s + d.correct, 0);
      const totalsMs = rows.reduce((s, r) => s + r.totalMs, 0);
      return {
        days,
        totals: {
          blanks: totalsBlanks,
          correct: totalsCorrect,
          accuracy: totalsBlanks > 0 ? totalsCorrect / totalsBlanks : 0,
          avgSecondsPerBlank:
            totalsBlanks > 0 ? totalsMs / totalsBlanks / 1000 : 0,
          sentences: days.reduce((s, d) => s + d.sentences, 0),
          studyDays: days.length,
        },
      };
    },
  }),

  setDailyNewCount: defineAction({
    description:
      "Sets how many new sentences each morning's plan includes (1-200). Applies from tomorrow's plan; today's already-written plan is unchanged.",
    request: z.object({
      count: z.number().int().min(1).max(200),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.settings)
        .values({ key: "daily_new_count", value: String(args.count) })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: String(args.count) },
        });
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  saveResume: defineAction({
    description:
      "Saves where the learner currently is in a practice session (channel, mode, the sentence on screen and its position in the group), so reopening the board offers to continue at that exact sentence. Called whenever the visible sentence changes; an empty sid clears the saved position (the group was finished).",
    request: z.object({
      kind: z.enum(["new", "review", "custom"]),
      mode: z.enum(["fill", "recall"]),
      focus: z.enum(["words", "chunks"]).optional(),
      sid: z.string().max(64),
      sids: z.array(z.string().min(1).max(64)).max(500).optional(),
      position: z.number().int().min(0).max(1000),
      total: z.number().int().min(0).max(1000),
      title: z.string().max(60),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      if (!args.sid) {
        await db
          .delete(schema.settings)
          .where(eq(schema.settings.key, RESUME_KEY));
        return { ok: true as const };
      }
      const record: ResumeRecord = {
        kind: args.kind,
        mode: args.mode,
        focus: args.focus,
        sid: args.sid,
        sids: args.sids,
        position: args.position,
        total: args.total,
        title: args.title,
      };
      await db
        .insert(schema.settings)
        .values({ key: RESUME_KEY, value: JSON.stringify(record) })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: JSON.stringify(record) },
        });
      return { ok: true as const };
    },
  }),

  cleanupProperNouns: defineAction({
    description:
      "One-time cleanup for the proper-noun rule (place/person/institution names are never quiz targets and never belong in the wrong-word book): deletes marked_words rows that are proper nouns (Brighton and any like it) and removes proper-noun targets stored in imported sentences' blanks. Attempt history is kept — the wrong-word book and home count already filter names out at read time — and the response lists every lemma removed so the cleanup can be verified.",
    request: z.object({}),
    response: z.object({
      markedRemoved: z.number(),
      extBlanksRemoved: z.number(),
      removedLemmas: z.array(z.string()),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const removed = new Set<string>();

      // Sentences by sid, for occurrence checks.
      const allSentences = await db.select().from(schema.sentences);
      const enBySid = new Map(allSentences.map((s) => [s.sid, s.en]));

      // 1. Marked words that are names leave the marked set (and
      // with it the wrong-word book and all future quizzes).
      const markedRows = await db.select().from(schema.markedWords);
      let markedRemoved = 0;
      for (const r of markedRows) {
        let proper = isProperLemma(r.lemma);
        if (!proper && r.firstSid) {
          const en = enBySid.get(r.firstSid);
          if (en && isProperInSentence(r.lemma, en)) proper = true;
        }
        if (proper) {
          await db
            .delete(schema.markedWords)
            .where(eq(schema.markedWords.lemma, r.lemma));
          markedRemoved += 1;
          removed.add(r.lemma);
        }
      }

      // 2. Imported sentences: a stored target that is a name
      // (Brighton) is removed from the sentence's blanks, so the
      // stored data itself is clean, not just the session view.
      let extBlanksRemoved = 0;
      for (const row of allSentences) {
        if (row.chapter !== EXT_CHAPTER) continue;
        let blanks: Blank[] = [];
        try {
          const parsed: unknown = JSON.parse(row.blanks);
          if (Array.isArray(parsed)) {
            blanks = parsed.flatMap((b) => {
              const x = blankSchema.safeParse(b);
              return x.success ? [x.data] : [];
            });
          }
        } catch {
          blanks = [];
        }
        if (blanks.length === 0) continue;
        const kept = blanks.filter((b) => !isProperBlank(b, row.en));
        if (kept.length !== blanks.length) {
          for (const b of blanks) {
            if (!kept.includes(b)) {
              extBlanksRemoved += 1;
              removed.add(b.lemma);
            }
          }
          await db
            .update(schema.sentences)
            .set({ blanks: JSON.stringify(kept) })
            .where(eq(schema.sentences.sid, row.sid));
        }
      }

      // 3. Report the attempt-derived book lemmas that are names:
      // they stay in the attempt history but no longer appear in
      // the wrong-word book (filtered at read time in getWrongBook
      // and getHome), which is what "removed from the book" means
      // for a word that got there by being missed.
      const missed = await db
        .select({
          lemma: schema.attempts.lemma,
          answer: schema.attempts.answer,
          sid: schema.attempts.sid,
        })
        .from(schema.attempts)
        .where(
          and(eq(schema.attempts.firstTry, 1), eq(schema.attempts.correct, 0)),
        )
        .groupBy(schema.attempts.lemma);
      for (const m of missed) {
        let proper = isProperLemma(m.lemma);
        if (!proper) {
          const en = enBySid.get(m.sid);
          if (en && isProperInSentence(m.answer, en)) proper = true;
        }
        if (proper) removed.add(m.lemma);
      }

      ctx.invalidateQueries();
      return {
        markedRemoved,
        extBlanksRemoved,
        removedLemmas: [...removed].sort(),
      };
    },
  }),

  tickCardGenerator: defineAction({
    description:
      "One scheduler pass for the Spark recognition-card generator: tops up the review pool (target 10 prepared sentences) first, then the new + external pools (target 5 combined), queues up to two pre-meaning-authority card sets for background regeneration (old sets whose answers are still the bank's dictionary gloss; sentences he is practising or about to practise are never touched, and each sentence is queued at most once), and spawns the background generator task when pending quizzes exist and no generator is already running. Also runs inside getHome, getSession and prepareDailyPlan; the periodic schedule keeps the pools filling overnight.",
    request: z.object({}),
    response: z.object({
      reviewFilled: z.number(),
      newExtFilled: z.number(),
      pendingSentences: z.number(),
      spawned: z.boolean(),
    }),
    async handler(ctx) {
      return await runCardGenTick(ctx, true);
    },
  }),

  saveGeneratedCards: defineAction({
    description:
      "Stores one sentence's Spark-generated recognition cards from the background generator task. The model returns only the 5 distractor lines per quiz (the answer is known to the board and built into the set by code); the lines are validated in code in two steps — answer safety (no distractor is the answer itself under the same word class, no same-word-class near-synonym of the answer, no blacklisted confusion pair) and structure (5 labeled distractors with the A/B groups present, no duplicates, at most two cards per meaning across different word classes, at least one distractor the same length as the answer) — and accepted sets are shuffled by code so the answer's seat is code-random. Rejected quizzes come back in retry (one regeneration); a quiz rejected twice — or listed in giveUp — is dropped and falls back to the rule-generated cards when served.",
    request: z.object({
      sid: z.string().min(1).max(64),
      results: z
        .array(
          z.object({
            key: z.string().min(1).max(120),
            lines: z.array(z.string().max(200)).max(12),
          }),
        )
        .max(40),
      giveUp: z.array(z.string().min(1).max(120)).max(40).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      accepted: z.array(z.string()),
      retry: z.array(z.object({ key: z.string() })),
      ready: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadBlacklistPairs(ctx);
      const rows = await db
        .select()
        .from(schema.cardSets)
        .where(eq(schema.cardSets.sid, args.sid));
      const row = rows[0];
      if (!row) {
        // The job is gone (its batch was discarded, or the sentence
        // was deleted): nothing to save into, and nothing to retry.
        return { ok: true as const, accepted: [], retry: [], ready: false };
      }
      const plan = parseCardPlan(row.plan);
      const planByKey = new Map(plan.map((q) => [q.key, q]));
      const cards = parseStoredCards(row.cards);
      const cardsJson: Record<string, MeaningOption[]> = {};
      for (const [k, v] of cards) cardsJson[k] = v;
      let dropped: string[] = [];
      try {
        const d = JSON.parse(row.dropped) as unknown;
        if (Array.isArray(d)) {
          dropped = d.filter(
            (x): x is string => typeof x === "string",
          );
        }
      } catch {
        dropped = [];
      }
      const droppedSet = new Set(dropped);
      const accepted: string[] = [];
      const retry: Array<{ key: string }> = [];

      for (const key of args.giveUp ?? []) {
        const quiz = planByKey.get(key);
        if (quiz && !cards.has(key) && !droppedSet.has(key)) {
          droppedSet.add(key);
          dropped.push(key);
        }
      }
      for (const result of args.results) {
        const quiz = planByKey.get(result.key);
        if (!quiz || cards.has(result.key) || droppedSet.has(result.key)) {
          continue;
        }
        quiz.tries += 1;
        const options = validateSparkCards(result.lines, quiz);
        if (options) {
          cards.set(result.key, options);
          cardsJson[result.key] = options;
          accepted.push(result.key);
        } else if (quiz.tries >= 2) {
          // Regenerated once already and still not legal: drop the
          // quiz — serving falls back to the rule-generated cards.
          droppedSet.add(result.key);
          dropped.push(result.key);
        } else {
          retry.push({ key: result.key });
        }
      }
      const ready = plan.every(
        (q) => cards.has(q.key) || droppedSet.has(q.key),
      );
      await db
        .update(schema.cardSets)
        .set({
          plan: JSON.stringify(plan),
          cards: JSON.stringify(cardsJson),
          dropped: JSON.stringify(dropped),
          status: ready ? "ready" : "pending",
        })
        .where(eq(schema.cardSets.sid, args.sid));
      return { ok: true as const, accepted, retry, ready };
    },
  }),

  reportCardGenFailure: defineAction({
    description:
      "Called by the background generator task when the Spark API itself fails (auth, quota, network): the named sentences' jobs stay pending, and the scheduler backs off for 30 minutes before spawning another generator, so a broken key never turns into a retry storm. Serving is unaffected — unprepared quizzes use the rule-generated cards.",
    request: z.object({
      sids: z.array(z.string().min(1).max(64)).max(10),
    }),
    response: okResponse,
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      await setSettingValue(
        ctx,
        CARDGEN_SETTING_BACKOFF,
        String(Date.now() + 30 * 60_000),
      );
      return { ok: true as const };
    },
  }),

  tickChunkGenerator: defineAction({
    description:
      "One scheduler pass for chunk jobs: tops up chunk jobs for today's review sentences first (target 10 covered), then the new + external order (target 5), and marks already-complete rows ready. It spawns nothing — since the v4 switch the only generator task is spawned by tickCardGenerator, whose per-sentence 10-run consensus winner fills chunk_sets through saveV4Consensus alongside the word cards. Also runs inside getHome, getSession and prepareDailyPlan.",
    request: z.object({}),
    response: z.object({
      reviewFilled: z.number(),
      newExtFilled: z.number(),
      pendingSentences: z.number(),
      spawned: z.boolean(),
    }),
    async handler(ctx) {
      return await runChunkGenTick(ctx);
    },
  }),

  saveChunkSet: defineAction({
    description:
      "Stores one sentence's chunk set from the background chunk task, which calls the model ONCE per sentence with the chunk prompt v1 (segmentation + each chunk's correct meaning + its 5 distractors in one output). Code validates everything: the segmentation must be real, locatable runs of the sentence's own words (2–10 words, at least two content words, non-overlapping — basic fragments like 'The problem' never survive), and each chunk's distractor set passes the chunk validation (plain Chinese meanings only — a word-class prefix on any line rejects the set; no distractor may clash in meaning with the answer or with another distractor; at least one distractor the same length as the answer). Accepted sets are stored with code-built answer cards and code-shuffled placement. Segmentation failure returns retry=true (one regeneration; a second failure, or giveUp, marks the sentence failed and it is served with words only); chunks whose card sets fail come back in retryKeys (one regeneration; a chunk failing twice, or listed in dropKeys, is dropped and its quiz falls back to the rule-generated cards when served).",
    request: z.object({
      sid: z.string().min(1).max(64),
      lines: z.array(z.string().max(300)).max(80).optional(),
      giveUp: z.boolean().optional(),
      dropKeys: z.array(z.string().min(1).max(160)).max(20).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      accepted: z.array(
        z.object({ key: z.string(), text: z.string(), mean: z.string() }),
      ),
      retry: z.boolean(),
      retryKeys: z.array(z.string()),
      ready: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadBlacklistPairs(ctx);
      const rows = await db
        .select()
        .from(schema.chunkSets)
        .where(eq(schema.chunkSets.sid, args.sid));
      const row = rows[0];
      if (!row) {
        // The job is gone (the sentence was deleted): nothing to
        // save into, and nothing to retry.
        return {
          ok: true as const,
          accepted: [],
          retry: false,
          retryKeys: [],
          ready: false,
        };
      }
      if (row.status === "ready") {
        // Already complete (a duplicate save): hand the chunks back.
        return {
          ok: true as const,
          accepted: parseChunkEntries(row.chunks).map((c) => ({
            key: c.key,
            text: c.text,
            mean: c.mean,
          })),
          retry: false,
          retryKeys: [],
          ready: true,
        };
      }
      if (args.giveUp) {
        await db
          .update(schema.chunkSets)
          .set({ status: "failed" })
          .where(eq(schema.chunkSets.sid, args.sid));
        return {
          ok: true as const,
          accepted: [],
          retry: false,
          retryKeys: [],
          ready: false,
        };
      }
      const blocks = parseChunkBlocks(args.lines ?? []);
      const blockByKey = new Map(
        blocks.map((b) => [chunkKeyOf(b.text), b] as const),
      );

      // Segmentation: a row that already holds chunks keeps them
      // (a regeneration for card retries must not reshuffle a
      // stored segmentation); otherwise this save's output is
      // validated and stored.
      let chunks = parseChunkEntries(row.chunks);
      let segTries = row.segTries;
      if (chunks.length === 0) {
        const srows = await db
          .select({ en: schema.sentences.en })
          .from(schema.sentences)
          .where(eq(schema.sentences.sid, args.sid));
        const en = srows[0]?.en ?? "";
        const acceptedSeg = en
          ? validateChunkSegmentation(
              en,
              blocks.map((b) => ({ text: b.text, mean: b.mean })),
            )
          : [];
        segTries += 1;
        if (acceptedSeg.length === 0) {
          if (segTries >= 2) {
            await db
              .update(schema.chunkSets)
              .set({ status: "failed", segTries })
              .where(eq(schema.chunkSets.sid, args.sid));
            return {
              ok: true as const,
              accepted: [],
              retry: false,
              retryKeys: [],
              ready: false,
            };
          }
          await db
            .update(schema.chunkSets)
            .set({ segTries })
            .where(eq(schema.chunkSets.sid, args.sid));
          return {
            ok: true as const,
            accepted: [],
            retry: true,
            retryKeys: [],
            ready: false,
          };
        }
        chunks = acceptedSeg;
      }

      // Cards: validate this save's distractor block for every
      // chunk that still needs one; stored cards and drops are
      // never rewritten.
      const cards = parseStoredCards(row.cards);
      const cardsJson: Record<string, MeaningOption[]> = {};
      for (const [k, v] of cards) cardsJson[k] = v;
      let dropped: string[] = [];
      try {
        const d = JSON.parse(row.dropped) as unknown;
        if (Array.isArray(d)) {
          dropped = d.filter((x): x is string => typeof x === "string");
        }
      } catch {
        dropped = [];
      }
      const droppedSet = new Set(dropped);
      const chunkByKey = new Map(chunks.map((c) => [c.key, c]));
      for (const key of args.dropKeys ?? []) {
        if (chunkByKey.has(key) && !cards.has(key) && !droppedSet.has(key)) {
          droppedSet.add(key);
          dropped.push(key);
        }
      }
      const retryKeys: string[] = [];
      for (const chunk of chunks) {
        if (cards.has(chunk.key) || droppedSet.has(chunk.key)) continue;
        const block = blockByKey.get(chunk.key);
        if (!block) {
          // This save carried no block for the chunk (a partial or
          // reordered regeneration): it still needs its cards.
          retryKeys.push(chunk.key);
          continue;
        }
        chunk.tries += 1;
        const options = validateChunkCards(
          block.distractors,
          chunk.mean,
          chunk.text,
        );
        if (options) {
          cards.set(chunk.key, options);
          cardsJson[chunk.key] = options;
        } else if (chunk.tries >= 2) {
          droppedSet.add(chunk.key);
          dropped.push(chunk.key);
        } else {
          retryKeys.push(chunk.key);
        }
      }
      const ready =
        chunks.length > 0 &&
        chunks.every((c) => cards.has(c.key) || droppedSet.has(c.key));
      await db
        .update(schema.chunkSets)
        .set({
          chunks: JSON.stringify(chunks),
          cards: JSON.stringify(cardsJson),
          dropped: JSON.stringify(dropped),
          status: ready ? "ready" : row.status,
          segTries,
        })
        .where(eq(schema.chunkSets.sid, args.sid));
      return {
        ok: true as const,
        accepted: chunks.map((c) => ({
          key: c.key,
          text: c.text,
          mean: c.mean,
        })),
        retry: false,
        retryKeys,
        ready,
      };
    },
  }),

  saveV4Generation: defineAction({
    description:
      "Stores ONE sentence's v4-prompt generation: strips any markdown code fence off the raw reply, JSON-parses it, and reads the unified `items` array (chunks and words mixed in sentence order, kind distinguishing the formats; a legacy chunks/words reply is converted, never dropped; one malformed item is skipped, never fatal to the reply) — words are matched to the sentence's planned card quizzes and validated under the v4 rules (5 distractors in 'pos. meaning' form, none the answer or a same-word-class near-synonym of it), chunks are validated as real sentence runs with plain-Chinese, mutually distinct distractor meanings. NO-DISCARD RULE: a set the strict validation rejects is not thrown away — it is stored as-is through a lenient build (the model's own lines kept, the answer card still code-built from the known gloss, placement code-shuffled) and served like any accepted set. Only output with nothing storable — an unparseable reply, an item the reply doesn't contain, or a set that can't form six distinct options — follows the standing fallback: one regeneration (retry flags in the response), then the item is dropped and serving falls back to the rule-generated cards — generation never blocks practice. The items order is persisted as quiz keys in item_order on BOTH stores on every parsed save, chunk-only sentences included. giveUp settles every still-unfilled item of the sentence at once. The current generator pipeline saves through saveV4Consensus (10 parallel runs, one winner stored through this same storage path); this single-reply entry remains for generator tasks spawned before the consensus switch. MEANING AUTHORITY: a stored word card's correct option is the model's own in-sentence answer from its item (a learner correction for that word outranks it), never the bank's dictionary gloss. BANK COVERAGE: after a parsed save, every bank word in the sentence that nothing asked (not a blank, not a derived quiz, not chunk-covered) gains a settled rule question in the plan and a whitelist entry.",
    request: z.object({
      sid: z.string().min(1).max(64),
      raw: z.string().max(40000).optional(),
      giveUp: z.boolean().optional(),
    }),
    response: v4StoreResponse,
    async handler(ctx, args): Promise<V4StoreResult> {
      return storeV4Generation(ctx, args);
    },
  }),

  saveV4Consensus: defineAction({
    description:
      "Stores one sentence's v4 generation chosen by 10-run consensus voting. The background generator task runs the unified v4 prompt 10 times in parallel (spark-x2.6, reasoning_effort high, temperature 0.3, no max_tokens) and passes all 10 raw replies in `raws`. This action parses every reply (markdown fence stripped, then JSON.parse; each reply is one `items` array — chunks and words mixed in sentence order — with legacy chunks/words replies converted), discards unparseable replies and replies whose items list is empty, then scores each surviving candidate by its mean pairwise Jaccard similarity (all item texts merged into one set) against the others and stores ONLY the highest-scoring reply, through the exact saveV4Generation storage path (same no-discard storage — strict validation, then lenient retention of the model's own lines — same card_sets / chunk_sets writes, same item_order persistence on both stores, same retry flags in the response). When no reply in the batch is votable it stores nothing and answers needsMoreRuns — unless `finalRound` is set, in which case it settles the sentence through the giveUp path so serving falls back to the rule-generated cards. giveUp settles every still-unfilled item at once, as in saveV4Generation. Stored word cards carry the model's own in-sentence answer as the correct option (meaning authority; a learner correction outranks it), and every parsed save runs the bank coverage check (unasked bank words gain a rule question plus a whitelist entry).",
    request: z.object({
      sid: z.string().min(1).max(64),
      raws: z.array(z.string().max(40000)).max(20).optional(),
      finalRound: z.boolean().optional(),
      giveUp: z.boolean().optional(),
    }),
    response: v4ConsensusResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof v4ConsensusResponse>> {
      if (args.giveUp) {
        const settled = await storeV4Generation(ctx, {
          sid: args.sid,
          giveUp: true,
        });
        return { ...settled, candidates: 0, needsMoreRuns: false };
      }
      const winner = pickV4Consensus(args.raws ?? []);
      if (!winner) {
        if (!args.finalRound) {
          // Nothing votable in this batch: storage stays untouched
          // (no tries consumed, nothing dropped) — the task runs
          // one more batch of 10 and calls again with finalRound.
          const db = ctx.db<typeof schema>();
          const cardRows = await db
            .select()
            .from(schema.cardSets)
            .where(eq(schema.cardSets.sid, args.sid));
          const chunkRows = await db
            .select()
            .from(schema.chunkSets)
            .where(eq(schema.chunkSets.sid, args.sid));
          return {
            ok: true as const,
            parsed: false,
            acceptedWords: [],
            retryWords: [],
            acceptedChunks: [],
            chunkRetry: false,
            retryChunkKeys: [],
            cardReady: cardRows.length === 0,
            chunkReady:
              chunkRows.length === 0 ||
              chunkRows[0]?.status === "ready",
            candidates: 0,
            needsMoreRuns: true,
          };
        }
        // The second batch was empty too: settle everything
        // unfilled so the sentence is served by the rule-generated
        // fallback instead of waiting on the model forever.
        const settled = await storeV4Generation(ctx, {
          sid: args.sid,
          giveUp: true,
        });
        return { ...settled, candidates: 0, needsMoreRuns: false };
      }
      const stored = await storeV4Generation(ctx, {
        sid: args.sid,
        raw: winner.raw,
      });
      return {
        ...stored,
        candidates: winner.candidates,
        needsMoreRuns: false,
      };
    },
  }),

  getNameLists: defineAction({
    description:
      "Returns the learner's blacklist （黑名单 word pairs that must never share one question's options) and whitelist （白名单 words/chunks to examine whenever they appear), for the in-practice panel and the home management sections.",
    request: z.object({}),
    response: z.object({
      blacklist: z.array(
        z.object({ id: z.number(), a: z.string(), b: z.string() }),
      ),
      whitelist: z.array(
        z.object({
          key: z.string(),
          kind: z.enum(["word", "chunk"]),
          text: z.string(),
          pos: z.string(),
          mean: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await loadBlacklistPairs(ctx);
      const pairRows = await db
        .select()
        .from(schema.blacklistPairs)
        .orderBy(schema.blacklistPairs.id);
      const items = await loadWhitelistItems(ctx);
      return {
        blacklist: pairRows.map((r) => ({ id: r.id, a: r.a, b: r.b })),
        whitelist: items.map((r) => ({
          key: r.key,
          kind: r.kind,
          text: r.text,
          pos: r.pos,
          mean: r.mean,
        })),
      };
    },
  }),

  addBlacklistPair: defineAction({
    description:
      "Adds one pair of Chinese gloss words to the learner's blacklist: the two must never appear together in one question's 6 options again (enforced in model-card validation, the rule-generated pickers and at serve time). Adding an existing pair (either order) is a no-op returning its id.",
    request: z.object({
      a: z.string().trim().min(1).max(20),
      b: z.string().trim().min(1).max(20),
    }),
    response: z.object({ ok: z.literal(true), id: z.number() }),
    async handler(ctx, args) {
      if (args.a === args.b) {
        throw new Error("黑名单要记两个不同的词。");
      }
      const db = ctx.db<typeof schema>();
      await loadBlacklistPairs(ctx);
      const rows = await db.select().from(schema.blacklistPairs);
      const existing = rows.find(
        (r) =>
          (r.a === args.a && r.b === args.b) ||
          (r.a === args.b && r.b === args.a),
      );
      if (existing) return { ok: true as const, id: existing.id };
      const inserted = await db
        .insert(schema.blacklistPairs)
        .values({ a: args.a, b: args.b, createdAt: Date.now() })
        .returning({ id: schema.blacklistPairs.id });
      await loadBlacklistPairs(ctx);
      ctx.invalidateQueries();
      return { ok: true as const, id: inserted[0]?.id ?? 0 };
    },
  }),

  removeBlacklistPair: defineAction({
    description:
      "Removes one blacklist pair by id; the two words may share a question's options again from the next load on.",
    request: z.object({ id: z.number().int().min(1) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.blacklistPairs)
        .where(eq(schema.blacklistPairs.id, args.id));
      await loadBlacklistPairs(ctx);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  addWhitelistItem: defineAction({
    description:
      "Adds one word or chunk to the learner's whitelist: from then on, whenever it appears in a practised sentence it is quizzed (words join the sentence's vocab questions with the stored gloss; chunks get a rule-generated chunk question). kind is inferred from the text (multi-word = chunk) when omitted. A word's gloss comes from the caller's quiz data when given, else the bank, the bundled dictionary or the lookup cache; a chunk's meaning comes from the caller, else a one-off model gloss.",
    request: z.object({
      text: z.string().trim().min(1).max(100),
      kind: z.enum(["word", "chunk"]).optional(),
      pos: z.string().max(20).optional(),
      mean: z.string().max(60).optional(),
      ph: z.string().max(60).optional(),
    }),
    response: z.object({ ok: z.literal(true), key: z.string() }),
    async handler(ctx, args) {
      const text = args.text.replace(/\s+/g, " ");
      const key = text.toLowerCase();
      const kind =
        args.kind ?? (/\s/.test(text) ? "chunk" : "word");
      let pos = args.pos ?? "";
      let mean = args.mean ?? "";
      let ph = args.ph ?? "";
      if (kind === "word") {
        if (!mean) {
          const bankEntry = VOCAB_INDEX.get(key);
          const dictEntry = bankEntry ? undefined : resolveDictEntry(text);
          const cacheEntry =
            bankEntry || dictEntry
              ? undefined
              : (await loadLookupCache(ctx)).get(key);
          const entry = bankEntry ?? dictEntry ?? cacheEntry;
          if (!entry || !entry.mean) {
            throw new Error(
              "这个词还没有释义，没法加进白名单——先在句子里点它查一下意思，再回来加。",
            );
          }
          pos = entry.pos;
          mean = entry.mean;
          ph = entry.ph;
        }
      } else if (!mean) {
        try {
          const gloss = await ctx.inference.complete(
            `给英语语块「${text}」一个简洁的中文意思（雅思词汇书的风格，只给意思本身，不要解释、不要标点结尾）。`,
            { schema: z.string() },
          );
          mean = gloss.trim().slice(0, 40);
        } catch {
          mean = "";
        }
        if (!mean) {
          throw new Error(
            "暂时没法给这个语块定意思——从它的题目里加进白名单时会自动带上意思。",
          );
        }
      }
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.whitelistItems)
        .values({
          key,
          kind,
          text,
          pos,
          mean,
          ph,
          createdAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: schema.whitelistItems.key,
          set: { kind, text, pos, mean, ph },
        });
      ctx.invalidateQueries();
      return { ok: true as const, key };
    },
  }),

  removeWhitelistItem: defineAction({
    description:
      "Removes one whitelist item by its normalised key; the word or chunk stops being force-quizzed from the next load on (questions already generated stay as they are).",
    request: z.object({ key: z.string().min(1).max(100) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.whitelistItems)
        .where(eq(schema.whitelistItems.key, args.key));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getCorrections: defineAction({
    description:
      "Lists every meaning correction the learner has recorded (sentence + word + his confirmed Chinese meaning, with the sentence text for display), for the corrections management panel.",
    request: z.object({}),
    response: z.object({
      corrections: z.array(
        z.object({
          sid: z.string(),
          lemma: z.string(),
          mean: z.string(),
          en: z.string(),
          cn: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.meaningCorrections)
        .orderBy(schema.meaningCorrections.updatedAt);
      if (rows.length === 0) return { corrections: [] };
      const srows = await db
        .select({
          sid: schema.sentences.sid,
          en: schema.sentences.en,
          cn: schema.sentences.cn,
        })
        .from(schema.sentences)
        .where(
          inArray(
            schema.sentences.sid,
            rows.map((r) => r.sid),
          ),
        );
      const bySid = new Map(srows.map((r) => [r.sid, r]));
      return {
        corrections: rows.map((r) => ({
          sid: r.sid,
          lemma: r.lemma,
          mean: r.mean,
          en: bySid.get(r.sid)?.en ?? "",
          cn: bySid.get(r.sid)?.cn ?? "",
        })),
      };
    },
  }),

  submitCorrection: defineAction({
    description:
      "Records the learner's meaning correction for one word in one sentence （纠错）: from now on that sentence's question for the word uses his confirmed Chinese meaning everywhere (serving, planning, wrong-word book, recall cap). The word's stored model cards are cleared at once (the wrong question is never served again; rule-generated cards on the corrected gloss bridge the gap). LAZY REGENERATION: submitting a correction spawns NOTHING — regenSpawned is always false here. The constrained v4 regeneration (10 parallel runs, saveV4Consensus, his confirmed meanings as binding prompt constraints) is triggered later by recordSentenceResult, once the learner finishes and submits that sentence, and runs in the background without interrupting practice. Submitting again for the same sentence + word just edits the recorded correction.",
    request: z.object({
      sid: z.string().min(1).max(64),
      lemma: z.string().trim().min(1).max(100),
      mean: z.string().trim().min(1).max(60),
    }),
    response: z.object({ ok: z.literal(true), regenSpawned: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const srows = await db
        .select()
        .from(schema.sentences)
        .where(eq(schema.sentences.sid, args.sid));
      const srow = srows[0];
      if (!srow) throw new Error("找不到这句话，可能句子库还没导入。");
      const lemmaKey = args.lemma.trim().toLowerCase();
      await db
        .insert(schema.meaningCorrections)
        .values({
          sid: args.sid,
          lemma: lemmaKey,
          mean: args.mean,
          updatedAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: [
            schema.meaningCorrections.sid,
            schema.meaningCorrections.lemma,
          ],
          set: { mean: args.mean, updatedAt: Date.now() },
        });
      // Make sure a card job exists, then clear the word's stored
      // cards under the rebuilt plan.
      const cardRows = await db
        .select({ sid: schema.cardSets.sid })
        .from(schema.cardSets)
        .where(eq(schema.cardSets.sid, args.sid));
      if (cardRows.length === 0) {
        const markedRows = await loadMarkedRows(ctx);
        const cappedKeys = await loadRecallCappedKeys(ctx);
        const planRows = await db
          .select()
          .from(schema.dailyPlan)
          .where(eq(schema.dailyPlan.date, shanghaiDate()));
        const inReview = planRows.some((p) => {
          if (p.kind !== "review") return false;
          try {
            const sids = JSON.parse(p.sids) as unknown;
            return Array.isArray(sids) && sids.includes(args.sid);
          } catch {
            return false;
          }
        });
        const pool = inReview
          ? "review"
          : srow.chapter === EXT_CHAPTER
            ? "ext"
            : "new";
        await createCardJob(
          ctx,
          args.sid,
          pool,
          `${pool}-corr-${Date.now()}`,
          markedRows,
          cappedKeys,
        );
      }
      await refreshPlanAfterCorrectionChange(ctx, args.sid, lemmaKey);
      // LAZY REGENERATION (the learner's ruling, 2026-12-05): no
      // task is spawned here — regeneration must never interrupt
      // an answer in progress. recordSentenceResult spawns the
      // constrained regeneration in the background once the
      // learner finishes and submits this sentence; until then
      // the cleared quiz is served by rule-generated cards built
      // on the corrected gloss, and the periodic generator can
      // also pick the pending row up.
      ctx.invalidateQueries();
      return { ok: true as const, regenSpawned: false };
    },
  }),

  deleteCorrection: defineAction({
    description:
      "Deletes one meaning correction (sentence + word): the word's gloss in that sentence reverts to the stored bank/sense meaning, its plan is rebuilt accordingly and its stored model cards are cleared so the normal pipeline regenerates them under the reverted meaning. No regeneration task is spawned by a delete.",
    request: z.object({
      sid: z.string().min(1).max(64),
      lemma: z.string().trim().min(1).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const lemmaKey = args.lemma.trim().toLowerCase();
      await db
        .delete(schema.meaningCorrections)
        .where(
          and(
            eq(schema.meaningCorrections.sid, args.sid),
            eq(schema.meaningCorrections.lemma, lemmaKey),
          ),
        );
      await refreshPlanAfterCorrectionChange(ctx, args.sid, lemmaKey);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  reportChunkGenFailure: defineAction({
    description:
      "Retained for chunk generator tasks spawned before the v4 switch, which called it when the Spark API itself failed (auth, quota, network) to back the chunk scheduler off for 30 minutes. No current task calls it: the single v4 pipeline reports API failures through reportCardGenFailure. Serving is unaffected either way — sentences without chunks are served with words only.",
    request: z.object({
      sids: z.array(z.string().min(1).max(64)).max(10),
    }),
    response: okResponse,
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      await setSettingValue(
        ctx,
        CHUNKGEN_SETTING_BACKOFF,
        String(Date.now() + 30 * 60_000),
      );
      return { ok: true as const };
    },
  }),

  fixUnfairShipmentMiss: defineAction({
    description:
      "One-time fairness cleanup the learner ordered: the elm-sentence question for shipment （运送；一批运送的货物） once dealt freight's n. 货运 card as a distractor — a near-synonym of the target meaning — and picking it was recorded as a miss. Removes exactly those first-try miss attempts (lemma shipment/shipments, picked text containing 货运， in imported external sentences) so the word leaves the wrong-word book on that count. Idempotent; progress, review schedule and every other attempt are untouched.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), removed: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const extRows = await db
        .select({ sid: schema.sentences.sid })
        .from(schema.sentences)
        .where(eq(schema.sentences.chapter, EXT_CHAPTER));
      const extSids = extRows.map((r) => r.sid);
      if (extSids.length === 0) return { ok: true as const, removed: 0 };
      const victims = await db
        .select({ id: schema.attempts.id })
        .from(schema.attempts)
        .where(
          and(
            inArray(schema.attempts.sid, extSids),
            inArray(schema.attempts.lemma, ["shipment", "shipments"]),
            eq(schema.attempts.firstTry, 1),
            eq(schema.attempts.correct, 0),
            sql`${schema.attempts.typed} like '%货运%'`,
          ),
        );
      if (victims.length === 0) return { ok: true as const, removed: 0 };
      await db.delete(schema.attempts).where(
        inArray(
          schema.attempts.id,
          victims.map((v) => v.id),
        ),
      );
      ctx.invalidateQueries();
      return { ok: true as const, removed: victims.length };
    },
  }),

  resetProgress: defineAction({
    description:
      "Clears all practice records (attempts, sentence progress, daily plans, marked words) so the comparison test can start from zero. The sentence bank itself is kept.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      await db.batch([
        db.delete(schema.attempts),
        db.delete(schema.sentenceProgress),
        db.delete(schema.dailyPlan),
        db.delete(schema.markedWords),
        db.delete(schema.wordLookups),
        db.delete(schema.cardSets),
        db.delete(schema.chunkSets),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, RESUME_KEY)),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, CARDGEN_SETTING_SPAWN)),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, CARDGEN_SETTING_BACKOFF)),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, CARDGEN_SETTING_CAPCACHE)),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, CHUNKGEN_SETTING_SPAWN)),
        db
          .delete(schema.settings)
          .where(eq(schema.settings.key, CHUNKGEN_SETTING_BACKOFF)),
      ]);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

} satisfies ActionsModule;
