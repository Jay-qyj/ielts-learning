# Bulk v4 Cloze Generation — Task Package

Generate IELTS cloze quiz JSON for 2,537 sentences from the book
《雅思词汇真经》 (TrueJing). One JSON file per sentence.

## Inputs

| File | What it is |
|---|---|
| `sentences-2537.json` | All 2,537 sentences: `{sid, en, blanks: [{answer, lemma, pos, mean}]}`. `blanks` are the TrueJing must-cover words for that sentence. |
| `v4-prompt.md` | THE generation prompt (final version, user-approved). Sentence + must-cover list goes in front of it, then this prompt. Output is ONE raw JSON object. |
| `brief-and-audit-standard.json` | Task brief + the full audit standard (format F1–F7, answer sense A1–A3, distractors D1–D6, chunks C1–C5, coverage V1–V5, consistency S1–S3) + the audit loop. |
| `queue-status.json` | Per-sentence state (`done` / `pending` / `difficult`). |
| `manifest.json` | Counts + the exact lists: `done_good` (35, keep as-is), `need_regen_S3` (13, must be regenerated), `pending_sids` (2,489, not yet generated). |
| `done-v4-jsons/` | The 48 already-generated v4 JSONs, one file per sentence id. |
| `wrong-words-book-222.json`, `unknown-words-from-chat.json` | Learner level context (words he already gets wrong / doesn't know). For calibration only, not generation targets. |

## Work to do

1. **Regenerate the 13 in `need_regen_S3`** — they fail the S3 consistency
   rule (see below). Delete their old output and generate fresh.
2. **Generate the 2,489 in `pending_sids`** — one v4 JSON per sentence.
3. **Do not touch the 35 in `done_good`.**

## How to generate (per sentence)

1. Build the prompt: the sentence, then its must-cover words, then
   `v4-prompt.md` verbatim.
2. One model call returns ONE JSON object with a single `items` array —
   chunks and words MIXED in sentence order (front to back). `kind` marks
   each item as `chunk` or `word`. If nothing qualifies, `items` is empty.
   Never pad with basic words.
3. Save as `<sid>.json` (same shape as the files in `done-v4-jsons/`).

## How to audit (per sentence — MUST be a separate pass)

Generation and audit must be done by DIFFERENT model calls with no shared
memory. The auditing call receives the sentence + the generated JSON + the
audit standard in `brief-and-audit-standard.json`, and returns
`{"verdict": "PASS"}` or `{"verdict": "FAIL", "violations": [...]}`.
Any FAIL goes back for regeneration (fresh run) and re-audit.
Max 3 attempts per sentence, then mark it difficult and move on.

## Mechanical checks (run in code on every output — these caught real failures)

- **S3 (most important):** no duplicate option text anywhere in the sentence
  (within or across items); the correct answer — or any ≥2-char fragment of
  it — must NOT appear as, or inside, a distractor of any item.
  Real failures found: two items sharing the same distractor texts
  (e.g. `大西洋 / 太平洋 / 印度洋 / 欧洲` in two items), or one item's
  answer (`平原`) used as another item's distractor.
- **D4:** a distractor's Chinese must not be a substring of the answer's
  Chinese, nor vice versa (any POS).
- **V2/V4:** every must-cover word is tested exactly once (as a word item,
  or inside a chunk's text).
- **C5:** a word already covered by a chunk is not quizzed again as a word.
- **F:** one JSON object, single `items` array, each item has `kind`,
  exactly 5 distractors per item.

## Output

One `<sid>.json` per sentence, same shape as `done-v4-jsons/`. Nothing else
is needed — no chat report of the full results, just the files.
