# Task for GPT 6.2 Astra — ielts-learning

You are working on Jay's IELTS study repo. Read this file first: it is the
complete brief. When you connect (clone this repo, open the Supabase
project), everything you need to do is below, in order.

## The repo

- Public repo: https://github.com/Jay-qyj/ielts-learning
- One repo for all IELTS study boards. Each board is a module under
  `boards/`. The only board uploaded so far is the cloze board
  (`boards/tian-kong-kan-ban/`). Other boards will be added later the same
  way; do not restructure the repo for them.
- **No secrets in this repo, ever.** No API keys, no Supabase service-role
  keys, no passwords. Keys go in deployment config only.
- The live boards keep running on the Hatch platform until their Supabase
  versions are verified. Do not edit a live board from this repo.

## The Supabase project (already created — do NOT create another)

- Project name: `ielts-learning`
- Project URL: https://lizmmqvcdvkqhftzpnjg.supabase.co
- Project ID: `lizmmqvcdvkqhftzpnjg`
- Region: Southeast Asia (Singapore), `ap-southeast-1`
- Plan: Free ($0, 500 MB database — far more than these boards need; free
  projects pause after 7 days of inactivity, one click to resume)
- Dashboard: https://supabase.com/dashboard/project/lizmmqvcdvkqhftzpnjg
- Sign-in: GitHub account Jay-qyj. Supabase has NO Google login (its Google
  OAuth endpoint returns "Unsupported provider").
- **Anon key:** get it from the dashboard (Settings → API) or ask the owner.
  It is a public client key, but it still never goes into git — put it in
  deployment/build config only.
- **Database password:** the one set at project creation was a generated
  random password and was not recorded. If you need direct database access,
  ask the owner to reset it in the dashboard (Settings → Database →
  Reset database password). Never write it into the repo.
- Never open, copy, or use the `service_role` (secret) key.

## Job 1 — Rebuild the cloze board as static frontend + Supabase

Module: `boards/tian-kong-kan-ban/`. Full detail in its `README.md`.

1. **Frontend:** keep the React client (or rewrite it). Keep every current
   feature: merged single-question practice (one sentence = one entry,
   chunks and words mixed in sentence order), review-first lock, daily plan
   (120 new sentences/day), wrong-word book, meaning corrections,
   blacklist/whitelist, chapter progress.
2. **Backend:** replace server actions + SQLite with Supabase Postgres.
   Use the Supabase JS client from the static frontend. Single user, no
   auth needed beyond the anon key.
3. **Schema — read this carefully, the README is wrong here:** the
   `drizzle/` migrations (0001–0011) are **SQLite dialect, NOT
   Postgres-ready** (e.g. 0001 uses `INTEGER PRIMARY KEY AUTOINCREMENT`).
   Do NOT run them on Supabase as-is — they will fail. Translate them to
   Postgres first and write the result to a new folder
   `boards/tian-kong-kan-ban/drizzle-postgres/` (keep the original
   `drizzle/` untouched as the SQLite source of truth). Then run the
   Postgres migrations on Supabase.
4. **Data — seed Supabase from the files in `boards/tian-kong-kan-ban/data/`:**
   - `sentences-2537.json` — all 2,537 book sentences (source of truth).
   - `done-v4-jsons/` — 48 sentences with finished v4 question JSONs.
   - `data/progress/` — the learner's records, preserve them exactly:
     `home-2026-12-06.json` (home stats), `wrongbook-2026-12-06.json`
     (wrong-word book, 222 words with miss counts),
     `corrections-2026-12-06.json` (learner meaning corrections —
     **learner corrections outrank model meanings, never overwrite them**).
   - Known gap: the live board also holds 138 external sentences (from
     reading passages) that are NOT in this package. Do not invent them;
     they will be exported separately. Seed the 2,537 book sentences.
5. **Do NOT regenerate questions in this job.** Question generation is
   Job 2 below. The board only imports + displays v4 JSONs.
6. **Overhaul — delete the old generation path.** The static rebuild is
   also the overhaul the owner already approved: once the v4 JSONs exist,
   the board ONLY imports + displays. Do NOT rebuild any of this in the
   static version:
   - server-side question generation (the Spark / model-call generation
     path in `server/src/actions.ts`, including lazy regeneration on
     sentence submit)
   - the discard flow (discarding a generated card)
   - the cardgen / backfill scheduling (the `tickCardGenerator` cron in
     `space.json`, the old-question backfill of ≤2 per tick)
   - the blacklist / whitelist machinery (`blacklistPairs`,
     `whitelistItems`, `SPARK_BLACKLIST_PAIRS` in `server/src/actions.ts`
     and the schema)
   - any server cron at all — the static site has no server; the daily
     plan (120 new sentences/day) is computed from the date on the client.
   **Import OVERWRITES:** when a v4 JSON is imported for a sentence that
   already has a card, the new card replaces the old one completely — no
   merging with the old question.

**Acceptance for Job 1:** 2,537 sentences in Supabase; the 48 done v4 JSONs
imported; wrong-word book holds 222 words with their miss counts; the
learner correction is applied; the board builds as a static site, talks to
Supabase with the anon key, and a practice round works end to end.

## Job 2 — Bulk v4 generation: chunks and words for the sentences

Generate the IELTS cloze quiz JSONs (the "fill in the key chunks and words"
questions). Full detail in
`boards/tian-kong-kan-ban/data/generation-task-README.md` — that file is
part of this brief, follow it exactly.

- **Regenerate the 13** sentences listed in `manifest.json` under
  `need_regen_S3` (they fail the S3 consistency rule). Delete their old
  output first.
- **Generate the 2,489** sentences listed in `manifest.json` under
  `pending_sids`. One v4 JSON per sentence, saved as
  `data/done-v4-jsons/<sid>.json`, same shape as the files already there.
- **Do not touch the 35** in `manifest.json` under `done_good`.
- **Prompt:** for each sentence, build the prompt as: the sentence, then
  its must-cover words, then `data/v4-prompt.md` verbatim. Output is ONE
  raw JSON object with a single `items` array — chunks and words MIXED in
  sentence order (front to back). `kind` marks each item `chunk` or `word`.
  If nothing qualifies, `items` is empty. Never pad with basic words.
- **Audit (mandatory, separate pass):** generation and audit must be done
  by DIFFERENT model calls with no shared memory. The auditing call gets
  the sentence + the generated JSON + the audit standard in
  `data/brief-and-audit-standard.json`, and returns
  `{"verdict": "PASS"}` or `{"verdict": "FAIL", "violations": [...]}`.
  Any FAIL goes back for regeneration (fresh run) and re-audit. Max 3
  attempts per sentence, then mark it difficult and move on.
- **Mechanical checks (run in code on every output — these caught real
  failures):** S3 (most important: no duplicate option text anywhere in
  the sentence; the correct answer — or any ≥2-char fragment of it — must
  NOT appear as, or inside, a distractor of any item); D4 (a distractor's
  Chinese must not be a substring of the answer's Chinese, nor vice versa,
  any POS); V2/V4 (every must-cover word tested exactly once, as a word
  item or inside a chunk); C5 (a word already covered by a chunk is not
  quizzed again as a word); F (one JSON object, single `items` array, each
  item has `kind`, exactly 5 distractors per item).
- **Learner context (calibration only, not generation targets):**
  `data/wrong-words-book-222.json` and
  `data/unknown-words-from-chat.json`.
- **Output:** only the `<sid>.json` files. No chat report of the full
  results — just the files. Commit them to `data/done-v4-jsons/` and, once
  Job 1's tables exist, import them into Supabase (the board imports +
  displays; it does not generate).

**Acceptance for Job 2:** every one of the 2,489 + 13 sentences has a
`<sid>.json` that passes audit AND the mechanical checks (S3 especially —
run it in code, do not eyeball it); the 35 good files are byte-identical to
before; nothing else in the repo changed except the new files.

## Order of work

Job 1's tables must exist before anything can be imported, but Job 2's
generation does not need the database — it only needs the files in
`data/`. So: start Job 2 immediately, do Job 1 in parallel, and import the
generated JSONs into Supabase as soon as the tables are ready.

## If something is unclear

Ask the owner (Jay) rather than guessing. Never invent sentences, words,
or learner data, and never change the v4 prompt or the audit standard —
both are owner-approved and final.
