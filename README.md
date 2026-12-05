# 雅思学习 (IELTS Learning)

One repo for all of Jay's IELTS study boards. Each board is a module under
`boards/` — it keeps its own code, data, and README. Shared services (one
Supabase project, one hosting setup) serve all boards.

## Modules

| Module | Board | Status |
|---|---|---|
| `boards/tian-kong-kan-ban/` | 填空看板 — cloze practice (TrueJing sentences) | Migrating to static + Supabase |
| `boards/tong-ti-zhuan-xiang-lian-xi/` | 同替专项练习 — synonym replacement | Not yet uploaded |
| `boards/wang-lu-yu-liao-ku-ting-xie-kan-ban/` | 王陆语料库听写看板 — dictation | Not yet uploaded |
| `boards/chang-nan-ju-kan-ban/` | 长难句看板 — long sentences | Not yet uploaded |
| `boards/xie-zuo-kan-ban/` | 写作看板 — writing | Not yet uploaded |
| `boards/bei-ci-fu-xi/` | 背词复习 — vocab review | Not yet uploaded |

## How to add a board

1. Copy its source (client + server + migrations) and its data files under
   `boards/<slug>/`.
2. Leave out build output (`dist/`, `node_modules/`, `.tsbuildinfo`), the
   live database (`app.db`), and any secrets. Export progress through the
   board's own actions into `boards/<slug>/data/progress/` instead.
3. Add a row to the table above and a README in the module describing its
   migration task.

## Shared setup

- **Database: Supabase Postgres (free tier).** One project; each board gets
  its own tables (its `drizzle/` migrations already describe the schema).
  Free tier ($0): 500 MB database — far more than these boards need. Free
  projects pause after 7 days of inactivity (one click to resume).
- **Hosting: static site.** GitHub Pages works only for public repos on
  GitHub Free; this repo is private, so use Cloudflare Pages, Netlify, or
  Vercel (free tiers, deploy from a private repo).
- **No secrets in this repo.** No API keys, no Supabase service-role keys,
  no passwords. Keys go in deployment config only.

## Rules

- Keep this repo **private** — it contains the owner's learning data.
- The live boards keep running on the Hatch platform until their Supabase
  versions are verified. Do not edit a live board from this repo.
