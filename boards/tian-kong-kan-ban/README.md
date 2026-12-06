# tian-kong-kan-ban — IELTS cloze board （填空看板）

A vocabulary practice board for IELTS reading. One sentence = one practice
entry: the learner fills in the key chunks and words (IELTS test points) of
each sentence. Built from the book 真经 (2,537 sentences) plus 138 external
sentences from reading passages.

**Status: migration in progress.** This module is a snapshot of the board as it
ran on the Muse/Hatch platform (fullstack: React client + server actions +
Drizzle + SQLite). The task below is to rebuild it as a **static frontend +
Supabase Postgres** so it can live on GitHub and be worked on by other AI
tools.

## Layout

```
client/                 React + TS frontend (src: App.tsx, api.ts, main.tsx)
server/src/             Server actions (actions.ts), schema (schema.ts),
                        bundled data (sentences.json, dictionary.json, senses.json)
drizzle/                SQL migrations 0001–0011 (the schema — SQLite
                        dialect, NOT Postgres-ready; translate to Postgres
                        first, see GPT-TASK.md at the repo root)
data/                   Question data + generation task package
  sentences-2537.json       All 2,537 book sentences (source of truth)
  done-v4-jsons/            48 sentences with finished v4 question JSONs
  manifest.json             Generation status: 48 done (35 good, 13 need regen),
                            2,489 pending
  v4-prompt.md              The v4 generation prompt (final, owner-approved)
  brief-and-audit-standard.json   Audit standard (rules F/A/D/C/V/S)
  generation-task-README.md       Instructions for the bulk generation job
  queue-status.json         Queue snapshot (2026-12-06)
  wrong-words-book-222.json       Older wrong-words export (222 words)
  unknown-words-from-chat.json    Words found in chat, not yet in the board
  progress/                 Live progress exports (2026-12-06)
    home-2026-12-06.json        Home stats: 2,661 sentences, 137 practised,
                                263 words learned, 222 wrong words
    wrongbook-2026-12-06.json   Wrong-word book, 222 words with miss counts
    corrections-2026-12-06.json Learner meaning corrections (outrank the model)
package.json, bunfig.toml, tsconfig.base.json, space.json
AGENTS.md               House rules of the ORIGINAL Hatch board (do not build
                        this copy through the Hatch artifact system)
```

## The task (for GPT 6.2 Astra)

Rebuild the board as a **static site + Supabase**:

1. **Frontend**: keep the React client (or rewrite it). Keep every current
   feature: merged single-question practice, review-first lock, daily plan
   (120 new sentences/day), wrong-word book, meaning corrections, chapter
   progress. The old generation machinery is DELETED in this rebuild, not
   kept — see step 6 in `GPT-TASK.md` at the repo root (no Spark
   generation, no discard flow, no cardgen/backfill, no blacklist /
   whitelist).
2. **Backend**: replace server actions + SQLite with **Supabase Postgres**.
   The `drizzle/` migrations describe the schema, but they are **SQLite
   dialect (e.g. `AUTOINCREMENT`) — translate them to Postgres first**
   into `drizzle-postgres/`, then run them on Supabase (see `GPT-TASK.md`
   at the repo root). Use the Supabase JS client from the static frontend.
   Single user, no auth needed beyond the Supabase anon key; keep the key out
   of git (env / build-time config).
3. **Data**: seed Supabase from `data/sentences-2537.json` +
   `data/done-v4-jsons/` + `data/progress/`. Preserve the progress exports:
   learned-word count, wrong-word book with miss counts, and the corrections
   (learner corrections outrank model meanings — never overwrite them).
4. **Do NOT regenerate questions here.** Bulk v4 generation (2,489 pending
   sentences) is a separate job with its own task package
   (`data/generation-task-README.md`); new v4 JSONs will be dropped into
   `data/done-v4-jsons/` and imported. The board only imports + displays.
5. **No secrets in this repo.** No API keys, no service-role keys, no
   passwords. The anon key goes in deployment config only.

## Supabase — free tier is enough

Free tier ($0): 500 MB database, 1 GB file storage, 5 GB egress/month,
50,000 monthly active users. This board is one user with a few MB of data.
One catch: free projects pause after 7 days of inactivity (one click to
resume). Paid starts at $25/month if it ever outgrows free.

Setup: create a project at supabase.com → run the `drizzle/` migrations →
create the anon key → wire it into the frontend build config.

## Hosting note (read before choosing GitHub Pages)

On GitHub Free, Pages is free for public repositories, and this repo is
public, so Pages works. Free alternatives: Cloudflare Pages, Netlify, Vercel
(all have free tiers). The repo is public by the owner's choice — it holds
learning data, but no secrets and no keys.

## Original board (Hatch)

The live board keeps running on the Hatch platform until the Supabase version
is verified. Do not edit the live board from this repo. The `AGENTS.md` in
this repo documents the original board's build rules; they do not apply to
the static rebuild.
