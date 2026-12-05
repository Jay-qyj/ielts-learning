import {
useEffect,
useMemo,
useRef,
useState,
type Dispatch,
type ReactNode,
type SetStateAction,
} from "react";
import {
useMutation,
useQuery,
useQueryClient,
} from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import dictionaryJson from "./assets/dictionary.json";

const FIELDS = actionFields<typeof Actions>();

type Home = ApiResponse<typeof api, "getHome">;
type SessionData = ApiResponse<typeof api, "getSession">;
type Sentence = SessionData["sentences"][number];
type Blank = Sentence["blanks"][number];
type VocabQuiz = Sentence["vocabQuizzes"][number];
type ChunkQuiz = Sentence["chunkQuizzes"][number];
type VocabWordT = Sentence["vocab"][number];
type WrongBook = ApiResponse<typeof api, "getWrongBook">;
type LookupData = ApiResponse<typeof api, "lookupWord">;

/** A word's dictionary entry as the popup and the session cache use it. */
interface WordEntryInfo {
  lemma: string;
  pos: string;
  mean: string;
  ph: string;
  custom: boolean;
  /** True when the entry came from the book HTML's bundled dictionary. */
  fromDict?: boolean;
  /** Model review flagged this picked phrase as a suspected mis-pick. */
  suspect?: boolean;
  suspectReason?: string;
  /** Other senses of the same lemma printed elsewhere in the bank. */
  altSenses?: Array<{ pos: string; mean: string }>;
}

// The book HTML's own built-in dictionary (window.COMMON in the
// original index.html, extracted verbatim into assets/dictionary.json):
// ~6,500 words, each [phonetic, Chinese gloss, pos, source]. The HTML
// answered word taps by looking this table up locally — no network,
// no wait — and the popup here does the same before ever asking the
// server. Entries with an empty gloss (phonetic/pos only, mostly
// function words) are kept for their phonetic but don't count as a
// meaning hit.
const LOCAL_DICT: ReadonlyMap<
  string,
  { ph: string; mean: string; pos: string }
> = (() => {
  const map = new Map<string, { ph: string; mean: string; pos: string }>();
  const source = dictionaryJson as unknown as Record<
    string,
    [string, string, string, string]
  >;
  for (const [word, v] of Object.entries(source)) {
    const key = word.trim().toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, { ph: v[0] ?? "", mean: v[1] ?? "", pos: v[2] ?? "" });
    }
  }
  return map;
})();

/** The bundled dictionary's raw entry for a printed word, gloss or not. */
function dictEntryFor(
  surface: string,
): { lemma: string; ph: string; mean: string; pos: string } | null {
  for (const cand of wordKeyCandidates(surface)) {
    const hit = LOCAL_DICT.get(cand);
    if (hit) return { lemma: cand, ...hit };
  }
  return null;
}

/** A glossed bundled-dictionary entry, ready to show in the popup. */
function dictLookup(surface: string): WordEntryInfo | null {
  const hit = dictEntryFor(surface);
  if (!hit || !hit.mean.trim()) return null;
  return {
    lemma: hit.lemma,
    pos: hit.pos,
    mean: hit.mean,
    ph: hit.ph,
    custom: true,
    fromDict: true,
  };
}
type Stats = ApiResponse<typeof api, "getStats">;

type View =
  | { name: "home" }
  | {
      name: "session";
      kind: "new" | "review" | "custom";
      sids?: string[];
      /** Sids queued behind this group (custom sessions only): the
       *  finished screen's 再来一组 opens the next batch from here
       *  instead of the group loading everything at once. */
      restSids?: string[];
      title: string;
      mode?: "fill" | "recall";
      /** Legacy field from when chunks and words were separate
       *  entries; stored resume records may still carry it. It no
       *  longer changes anything — one entry practises both. */
      focus?: "words" | "chunks";
      /** Remount nonce so “再来一组” starts a fresh session view. */
      nonce?: number;
      /** Continue where the learner stopped: open the group at this
       *  sentence instead of the first one. */
      resumeSid?: string;
    }
  | { name: "wrong" }
  | { name: "stats" };

/** Sentences per custom-session group — the same size the daily
 *  channels hand out (BATCH_SIZE server-side). A custom group used
 *  to load its whole list in one request: the external-sentence
 *  entry passed all 84 unpractised sentences, the request took over
 *  a minute to prepare and on the phone it never finished at all —
 *  the page sat on 正在准备这一组句子… forever. */
const SESSION_BATCH = 20;

/** Splits a long custom-session sid list into the group to load now
 *  and the queue behind it. `startSid` (a resume point) starts the
 *  group at that sentence; sids before it stay unpractised and head
 *  the list again next time the entry is opened. */
function batchSids(
  sids: string[],
  startSid?: string,
): { sids: string[]; restSids: string[] } {
  let start = 0;
  if (startSid) {
    const i = sids.indexOf(startSid);
    if (i > 0) start = i;
  }
  return {
    sids: sids.slice(start, start + SESSION_BATCH),
    restSids: sids.slice(start + SESSION_BATCH),
  };
}

const SERIF = "Georgia, 'Times New Roman', 'Songti SC', serif";

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

function weekdayLabel(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return names[d.getDay()] ?? "";
}

function formatSeconds(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = Math.floor(totalSeconds % 60);
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------

export function App() {
  const [view, setView] = useState<View>({ name: "home" });

  return (
    <div
      className="min-h-dvh"
      style={{ background: "var(--bg)", color: "var(--text)" }}
    >
      <SafeAreaTopScrim />
      <main className="mx-auto w-full max-w-3xl px-4 pb-16 pt-4 sm:px-6">
        {view.name === "home" && (
          <HomeView onNavigate={setView} />
        )}
        {view.name === "session" && (
          <SessionView
            key={`${view.kind}-${view.mode ?? "fill"}-${view.nonce ?? 0}-${(view.sids ?? []).join(",")}`}
            kind={view.kind}
            sids={view.sids}
            title={view.title}
            mode={view.mode ?? "fill"}
            resumeSid={view.resumeSid}
            canContinue={(view.restSids?.length ?? 0) > 0}
            onExit={() => setView({ name: "home" })}
            onWrongBook={() => setView({ name: "wrong" })}
            onContinue={() => {
              // A custom session with a queue behind it （外部句子 /
              // 只练错题句） continues into its own next batch, in the
              // same mode — never into the new-sentence channel.
              if (view.restSids && view.restSids.length > 0) {
                const next = batchSids(view.restSids);
                setView({
                  name: "session",
                  kind: view.kind,
                  sids: next.sids,
                  restSids: next.restSids,
                  title: view.title,
                  mode: view.mode ?? "fill",
                  nonce: Date.now(),
                });
                return;
              }
              setView({
                name: "session",
                kind: "new",
                title:
                  (view.mode ?? "fill") === "recall"
                    ? "看句认词 · 新句"
                    : "练新句",
                mode: view.mode ?? "fill",
                nonce: Date.now(),
              });
            }}
            onGoReview={() => {
              setView({
                name: "session",
                kind: "review",
                title:
                  (view.mode ?? "fill") === "recall"
                    ? "看句认词 · 复习"
                    : "复习错句",
                mode: view.mode ?? "fill",
                nonce: Date.now(),
              });
            }}
          />
        )}
        {view.name === "wrong" && (
          <WrongBookView
            onBack={() => setView({ name: "home" })}
            onPractice={(sids, title) => {
              const batch = batchSids(sids);
              setView({
                name: "session",
                kind: "custom",
                sids: batch.sids,
                restSids: batch.restSids,
                title,
                mode: "recall",
              });
            }}
          />
        )}
        {view.name === "stats" && (
          <StatsView onBack={() => setView({ name: "home" })} />
        )}
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

function HomeView({ onNavigate }: { onNavigate: (v: View) => void }) {
  const queryClient = useQueryClient();
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.getHome({}) });
  const [confirmReset, setConfirmReset] = useState(false);

  const setCount = useMutation({
    mutationFn: async (count: number) =>
      await api.setDailyNewCount({ count }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["home"] }),
  });
  const reset = useMutation({
    mutationFn: async () => await api.resetProgress({}),
    onSuccess: () => {
      setConfirmReset(false);
      queryClient.invalidateQueries();
    },
  });

  if (home.isPending) {
    return <p style={{ color: "var(--dim)" }}>正在打开今天的计划…</p>;
  }
  if (home.error || !home.data) {
    return (
      <div>
        <p className="mb-3">打开失败，句子库可能还没导入完成。</p>
        <button
          type="button"
          className="rounded-lg px-4 py-2 font-medium"
          style={{ background: "var(--accent)", color: "#fff" }}
          onClick={() => home.refetch()}
        >
          重试
        </button>
      </div>
    );
  }
  const d: Home = home.data;
  const resume = d.resume;
  const firstTryAccuracy =
    d.firstTryBlanks > 0 ? d.firstTryCorrect / d.firstTryBlanks : 0;
  const overallProgress =
    d.totalSentences > 0 ? d.passedSentences / d.totalSentences : 0;

  return (
    <div>
      {/* Today hero */}
      <section
        className="rounded-2xl p-5"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <p className="text-sm" style={{ color: "var(--dim)" }}>
          {d.date} · {weekdayLabel(d.date)} · 今日计划
        </p>
        {resume && (
          <button
            type="button"
            onClick={() => {
              // A stored custom record can carry a whole list (an old
              // external-sentence record held 84 sids): never load it
              // all at once — open one group starting at the sentence
              // he stopped on, with the rest queued behind it.
              if (
                resume.kind === "custom" &&
                resume.sids &&
                resume.sids.length > SESSION_BATCH
              ) {
                const batch = batchSids(resume.sids, resume.sid);
                onNavigate({
                  name: "session",
                  kind: resume.kind,
                  mode: resume.mode,
                  sids: batch.sids,
                  restSids: batch.restSids,
                  title: resume.title || "继续上次",
                  resumeSid: resume.sid,
                });
                return;
              }
              onNavigate({
                name: "session",
                kind: resume.kind,
                mode: resume.mode,
                sids: resume.sids,
                title: resume.title || "继续上次",
                resumeSid: resume.sid,
              });
            }}
            className="mt-4 w-full rounded-xl px-4 py-3 text-left"
            style={{
              background: "var(--surface)",
              color: "var(--accent)",
              border: "2px solid var(--accent)",
            }}
          >
            <span className="block font-bold">继续上次</span>
            <span
              className="mt-0.5 block text-sm"
              style={{ color: "var(--dim)" }}
            >
              {resume.title} · 上次看到第 {resume.position} / {resume.total}{" "}
              句
            </span>
          </button>
        )}
        {/* ONE practice entry below the hero: a sentence's chunk
            questions and word questions are practised together, in
            sentence order — there is no separate 语块 / 单词 entry. */}

        {/* Numbers only — the learner knows what the modules mean;
            no explanatory copy anywhere on the home page. The lock
            state itself is shown on the entry buttons below. */}
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
          今日已练新句 {d.newDoneToday} 句 · 保底 {d.newCount} 句
        </p>

        <div className="mt-5">
          <div
            className="h-2 w-full overflow-hidden rounded-full"
            style={{ background: "var(--sand)" }}
            role="progressbar"
            aria-valuenow={Math.round(overallProgress * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="全书掌握进度"
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.max(overallProgress * 100, overallProgress > 0 ? 1.5 : 0)}%`,
                background: "var(--good)",
              }}
            />
          </div>
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
            已掌握 {d.passedSentences} / {d.totalSentences} 句 · 练习中{" "}
            {d.learningSentences} 句 · 共 {d.totalBlanks} 个空 · 已背单词{" "}
            {d.learnedWordCount} 个
            {d.readyCount > 0 && <> · 已备好 {d.readyCount} 句</>}
          </p>
        </div>

        <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-sm">
          <span>
            首答正确率{" "}
            <strong>
              {d.firstTryBlanks > 0 ? pct(firstTryAccuracy) : "—"}
            </strong>{" "}
            <span style={{ color: "var(--dim)" }}>
              （{d.firstTryCorrect}/{d.firstTryBlanks} 空）
            </span>
          </span>
          <button
            type="button"
            className="underline underline-offset-2"
            style={{ color: "var(--accent)", minHeight: "auto" }}
            onClick={() => onNavigate({ name: "wrong" })}
          >
            错词本（{d.wrongWordCount} 词）
          </button>
          <button
            type="button"
            className="underline underline-offset-2"
            style={{ minHeight: "auto" }}
            onClick={() => onNavigate({ name: "stats" })}
          >
            数据统计
          </button>
        </div>
      </section>

      {/* The ONE practice entry: 认新句 / 认复习句. Each sentence is
          practised whole — its chunk questions and word questions
          together, mixed in sentence order (one JSON = one 题）.
          填空 below is the same channels' auxiliary mode. */}
      <section
        className="mt-4 rounded-2xl p-5"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <p className="font-bold">看句认词</p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={
              d.reviewLocked ||
              (d.newRemaining === 0 && d.remainingNew === 0)
            }
            onClick={() =>
              onNavigate({ name: "session", kind: "new", title: "看句认词 · 新句", mode: "recall" })
            }
            className="rounded-xl px-4 py-5 text-left disabled:opacity-45"
            style={{ background: "var(--accent)", color: "#fff" }}
          >
            <span className="block text-xl font-bold">认新句</span>
            <span className="mt-1 block text-sm opacity-90">
              {d.reviewLocked
                ? `已锁定 · 先复习到期错句（还剩 ${d.reviewRemaining} 句）`
                : d.newRemaining > 0
                  ? `今日保底还剩 ${d.newRemaining} 句 · 练完可继续`
                  : d.remainingNew > 0
                    ? `保底已完成 · 继续往下练（全书还剩 ${d.remainingNew} 句）`
                    : "全书新句都练完了"}
            </span>
          </button>
          <button
            type="button"
            disabled={d.reviewRemaining === 0}
            onClick={() =>
              onNavigate({ name: "session", kind: "review", title: "看句认词 · 复习", mode: "recall" })
            }
            className="rounded-xl px-4 py-5 text-left disabled:opacity-45"
            style={{
              background: "var(--surface)",
              color: "var(--text)",
              border: "2px solid var(--accent)",
            }}
          >
            <span className="block text-xl font-bold" style={{ color: "var(--accent)" }}>
              认复习句
            </span>
            <span className="mt-1 block text-sm" style={{ color: "var(--dim)" }}>
              {d.reviewRemaining > 0
                ? `到期还剩 ${d.reviewRemaining} 句`
                : "没有到期的错句"}
            </span>
          </button>
        </div>
      </section>

      {/* 填空： the unified entry's auxiliary mode — same channels,
          book's blanks as 4-way choice. Secondary to 认词 above, so
          it gets the quieter section. */}
      <section
        className="mt-4 rounded-2xl p-5"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <p className="font-bold">填空 · 辅助</p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={
              d.reviewLocked ||
              (d.newRemaining === 0 && d.remainingNew === 0)
            }
            onClick={() =>
              onNavigate({ name: "session", kind: "new", title: "练新句" })
            }
            className="rounded-xl px-4 py-3 text-left disabled:opacity-45"
            style={{ background: "var(--sand)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            <span className="block font-bold">填新句</span>
            <span className="mt-0.5 block text-sm" style={{ color: "var(--dim)" }}>
              {d.reviewLocked
                ? `已锁定 · 先复习错句（还剩 ${d.reviewRemaining} 句）`
                : d.newRemaining > 0
                  ? `今天还剩 ${d.newRemaining} 句`
                  : d.remainingNew > 0
                    ? "保底已完成 · 继续往下练"
                    : "全书新句都练完了"}
            </span>
          </button>
          <button
            type="button"
            disabled={d.reviewRemaining === 0}
            onClick={() =>
              onNavigate({ name: "session", kind: "review", title: "复习错句" })
            }
            className="rounded-xl px-4 py-3 text-left disabled:opacity-45"
            style={{ background: "var(--sand)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            <span className="block font-bold">填复习句</span>
            <span className="mt-0.5 block text-sm" style={{ color: "var(--dim)" }}>
              {d.reviewRemaining > 0
                ? `到期还剩 ${d.reviewRemaining} 句`
                : "没有到期的错句"}
            </span>
          </button>
        </div>

      </section>

      <ExternalSentencesSection onNavigate={onNavigate} />

      <CorrectionsPanel />

      <NameListsPanel />

      {/* Daily new count setting */}
      <section
        className="mt-4 flex items-center justify-between rounded-2xl px-5 py-4"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <p className="font-medium">每日新句数</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="减少每日新句数"
            className="h-10 w-10 rounded-full text-lg"
            style={{ background: "var(--sand)" }}
            disabled={d.dailyNewCount <= 1 || setCount.isPending}
            onClick={() =>
              setCount.mutate(Math.max(1, d.dailyNewCount - 5))
            }
          >
            −
          </button>
          <span className="w-10 text-center text-lg font-bold">
            {d.dailyNewCount}
          </span>
          <button
            type="button"
            aria-label="增加每日新句数"
            className="h-10 w-10 rounded-full text-lg"
            style={{ background: "var(--sand)" }}
            disabled={d.dailyNewCount >= 200 || setCount.isPending}
            onClick={() =>
              setCount.mutate(Math.min(200, d.dailyNewCount + 5))
            }
          >
            +
          </button>
        </div>
      </section>

      {/* Chapters */}
      <h2 className="mb-2 mt-6 text-lg font-bold">全书进度</h2>
      <section
        className="rounded-2xl"
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
        }}
      >
        {d.chapters.map((c, idx) => {
          const p = c.total > 0 ? c.passed / c.total : 0;
          return (
            <div
              key={c.chapter}
              className="px-5 py-3"
              style={{
                borderTop:
                  idx > 0 ? "1px solid var(--border)" : undefined,
              }}
            >
              <div className="flex items-baseline justify-between gap-3">
                <p className="font-medium">{c.chapterTitle}</p>
                <p className="shrink-0 text-sm" style={{ color: "var(--dim)" }}>
                  已练 {c.practised} · 掌握 {c.passed} / {c.total}
                </p>
              </div>
              <div
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full"
                style={{ background: "var(--sand)" }}
              >
                <div
                  className="h-full rounded-full"
                  style={{ width: `${p * 100}%`, background: "var(--good)" }}
                />
              </div>
            </div>
          );
        })}
      </section>

      {/* Reset */}
      <div className="mt-6 text-center">
        {confirmReset ? (
          <span className="inline-flex items-center gap-3 text-sm">
            <span>清空全部练习记录？句子库保留。</span>
            <button
              type="button"
              className="rounded-lg px-3 py-1.5 font-medium"
              style={{ background: "var(--bad)", color: "#fff" }}
              disabled={reset.isPending}
              onClick={() => reset.mutate()}
            >
              确认清空
            </button>
            <button
              type="button"
              className="rounded-lg px-3 py-1.5"
              style={{ background: "var(--sand)" }}
              onClick={() => setConfirmReset(false)}
            >
              取消
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="text-sm underline underline-offset-2"
            style={{ color: "var(--dim)" }}
            onClick={() => setConfirmReset(true)}
          >
            清空练习记录（对比测试前用）
          </button>
        )}
        {reset.isError && (
          <p className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
            清空失败，请再试一次。
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// External sentences: reading question stems and sentences behind wrong
// answers, imported for the learner by his assistant — the board itself
// only shows them and lets him practise; there is no add form or delete
// control here (imports happen through the server actions, not this UI).
// They sit ahead of the book in the new-sentence channel, so 练新句
// reaches them first; the home page shows only a count and an entry —
// never a per-sentence list. External sentences are ALWAYS practised
// in recall （认词） mode, never fill-in: the point is recognising what
// the key words/phrases mean in the sentence, not filling a blank.
// SessionView enforces that per sentence, whichever channel they
// arrive through; this entry just opens them directly, in recall mode.
// ---------------------------------------------------------------------------

type ExternalList = ApiResponse<typeof api, "getExternalSentences">;

function ExternalSentencesSection({
  onNavigate,
}: {
  onNavigate: (v: View) => void;
}) {
  const ext = useQuery({
    queryKey: ["external"],
    queryFn: () => api.getExternalSentences({}),
  });

  const list: ExternalList["sentences"] = ext.data?.sentences ?? [];
  const unpractised = list.filter((s) => !s.practised);
  const practiceSids = (unpractised.length > 0 ? unpractised : list).map(
    (s) => s.sid,
  );

  return (
    <section
      className="mt-4 rounded-2xl p-5"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
    >
      <p className="font-bold">外部句子</p>

      {ext.isPending && (
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
          正在读取外部句子…
        </p>
      )}
      {ext.error && (
        <div className="mt-3">
          <p className="text-sm">外部句子没读出来。</p>
          <button
            type="button"
            className="mt-2 rounded-lg px-3 py-1.5 text-sm"
            style={{ background: "var(--sand)" }}
            onClick={() => ext.refetch()}
          >
            重试
          </button>
        </div>
      )}

      {!ext.isPending && !ext.error && list.length === 0 && (
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
          还没有外部句子。
        </p>
      )}

      {list.length > 0 && (
        <button
          type="button"
          className="mt-3 w-full rounded-xl px-4 py-3 text-left"
          style={{
            background: "var(--sand)",
            color: "var(--text)",
            border: "1px solid var(--border)",
          }}
          onClick={() => {
            // One group at a time (20), the rest queued behind the
            // finished screen's 再来一组 — loading all 84 at once is
            // what left the page stuck on 正在准备这一组句子….
            const batch = batchSids(practiceSids);
            onNavigate({
              name: "session",
              kind: "custom",
              sids: batch.sids,
              restSids: batch.restSids,
              title: "外部句子 · 认词",
              mode: "recall",
            });
          }}
        >
          <span className="block font-bold">认外部句子</span>
          <span
            className="mt-0.5 block text-sm"
            style={{ color: "var(--dim)" }}
          >
            {unpractised.length > 0
              ? `${unpractised.length} 句还没练（共 ${list.length} 句）`
              : `共 ${list.length} 句，都练过了，再练一遍`}
          </span>
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Practice session
// ---------------------------------------------------------------------------

interface SentenceResult {
  sid: string;
  blanks: number;
  firstTryCorrect: number;
  durationMs: number;
}

function SessionView({
  kind,
  sids,
  title,
  mode = "fill",
  resumeSid,
  canContinue = false,
  onExit,
  onWrongBook,
  onContinue,
  onGoReview,
}: {
  kind: "new" | "review" | "custom";
  sids?: string[];
  title: string;
  mode?: "fill" | "recall";
  resumeSid?: string;
  /** A custom session with more groups queued behind this one
   *  （外部句子 / 只练错题句）: the finished screen offers 再来一组
   *  for the next batch, like the new-sentence channel does. */
  canContinue?: boolean;
  onExit: () => void;
  onWrongBook: () => void;
  onContinue: () => void;
  onGoReview: () => void;
}) {
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: ["session", kind, mode, (sids ?? []).join(",")],
    queryFn: () => api.getSession({ kind, sids, mode }),
  });
  const [index, setIndex] = useState(0);
  const [results, setResults] = useState<SentenceResult[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const startRef = useRef(Date.now());

  // Marked words: seeded from the session payload, then updated
  // optimistically as the learner marks words from the finished
  // sentences (the session query itself is never refetched mid-run —
  // it would drop already-finished sentences from the list).
  const [markedSet, setMarkedSet] = useState<ReadonlySet<string> | null>(
    null,
  );
  useEffect(() => {
    if (session.data && markedSet === null) {
      setMarkedSet(
        new Set(session.data.markedLemmas.map((l) => l.toLowerCase())),
      );
    }
  }, [session.data, markedSet]);
  const effectiveMarked: ReadonlySet<string> = markedSet ?? new Set();

  // Resume （续上次）: when this view was opened from the home
  // screen's 继续上次， jump straight to the sentence the learner
  // last saw. If that sentence has been checked since (it drops out
  // of the group), the group simply starts at the next one.
  const resumeAppliedRef = useRef(!resumeSid);
  useEffect(() => {
    if (resumeAppliedRef.current) return;
    if (!session.data) return;
    resumeAppliedRef.current = true;
    const idx = session.data.sentences.findIndex(
      (s) => s.sid === resumeSid,
    );
    if (idx > 0) setIndex(idx);
  }, [session.data, resumeSid]);

  // Save the position whenever the visible sentence changes, so
  // closing the board mid-group loses nothing — reopening offers
  // 继续上次 at this exact sentence. Finishing the group clears it.
  const saveSentences = session.data?.sentences;
  const saveFinished =
    !!saveSentences && saveSentences.length > 0 && index >= saveSentences.length;
  useEffect(() => {
    if (!resumeAppliedRef.current) return;
    if (!saveSentences || saveSentences.length === 0) return;
    if (saveFinished) {
      void api
        .saveResume({ kind, mode, sid: "", position: 0, total: 0, title })
        .catch(() => {});
      return;
    }
    const current = saveSentences[index];
    if (!current) return;
    void api
      .saveResume({
        kind,
        mode,
        sid: current.sid,
        sids: kind === "custom" ? sids : undefined,
        position: index + 1,
        total: saveSentences.length,
        title,
      })
      .catch(() => {});
  }, [saveSentences, index, kind, mode, sids, title, saveFinished]);

  // Entries resolved by markWord this session (canonical lemma →
  // entry), so the popup can show a just-marked custom word's meaning
  // without another round trip.
  const [resolvedEntries, setResolvedEntries] = useState<
    ReadonlyMap<string, WordEntryInfo>
  >(new Map());

  // The learner's own notes: seeded from the session payload (each
  // sentence carries the notes of its own words), then updated as he
  // writes. Notes follow the WORD — an edit here shows everywhere
  // the word appears, in this session, in reviews and in the
  // wrong-word book.
  const [wordNoteMap, setWordNoteMap] =
    useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (session.data && wordNoteMap === null) {
      const m = new Map<string, string>();
      for (const s of session.data.sentences) {
        for (const [k, v] of Object.entries(s.wordNotes)) m.set(k, v);
      }
      setWordNoteMap(m);
    }
  }, [session.data, wordNoteMap]);
  const effectiveWordNotes: ReadonlyMap<string, string> =
    wordNoteMap ?? new Map();
  const [sentenceNoteMap, setSentenceNoteMap] =
    useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (session.data && sentenceNoteMap === null) {
      const m = new Map<string, string>();
      for (const s of session.data.sentences) {
        if (s.sentenceNote) m.set(s.sid, s.sentenceNote);
      }
      setSentenceNoteMap(m);
    }
  }, [session.data, sentenceNoteMap]);
  const effectiveSentenceNotes: ReadonlyMap<string, string> =
    sentenceNoteMap ?? new Map();

  const saveWordNote = async (lemma: string, text: string) => {
    await api.saveWordNote({ lemma, note: text });
    const key = lemma.trim().toLowerCase();
    setWordNoteMap((prev) => {
      const next = new Map(prev ?? effectiveWordNotes);
      if (text.trim()) next.set(key, text.trim());
      else next.delete(key);
      return next;
    });
    queryClient.invalidateQueries({ queryKey: ["wrong"] });
  };
  const saveSentenceNote = async (sid: string, text: string) => {
    await api.saveSentenceNote({ sid, note: text });
    setSentenceNoteMap((prev) => {
      const next = new Map(prev ?? effectiveSentenceNotes);
      if (text.trim()) next.set(sid, text.trim());
      else next.delete(sid);
      return next;
    });
  };

  // The word popup: opened by tapping any word in a finished sentence.
  const [wordDialog, setWordDialog] = useState<WordTapInfo | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const openWordDialog = (info: WordTapInfo) => {
    setDialogError(null);
    setWordDialog(info);
  };
  // Optimistic saves (markWord / markPhrase) update the UI instantly
  // and reconcile in the background; when the background save fails,
  // the optimistic flip is rolled back and the failure is announced
  // here — the popup is already closed by then, so the notice lives
  // at session level where the learner can still see it.
  const [markNotice, setMarkNotice] = useState<string | null>(null);

  const markMutation = useMutation({
    mutationFn: async (input: {
      word: string;
      sid: string;
      fromDialog?: boolean;
      optimisticKey?: string;
    }) => await api.markWord({ word: input.word, sid: input.sid }),
    onSuccess: (data, input) => {
      setMarkedSet((prev) => {
        const next = new Set(prev ?? effectiveMarked);
        if (input.optimisticKey) next.delete(input.optimisticKey);
        next.add(data.lemma.trim().toLowerCase());
        return next;
      });
      setResolvedEntries((prev) => {
        const next = new Map(prev);
        next.set(data.lemma.trim().toLowerCase(), {
          lemma: data.lemma,
          pos: data.pos,
          mean: data.mean,
          ph: data.ph,
          custom: data.custom,
          fromDict: data.fromDict,
        });
        return next;
      });
      if (input.fromDialog) {
        setWordDialog(null);
        setDialogError(null);
      }
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["wrong"] });
    },
    onError: (err, input) => {
      // Roll the optimistic flip back if the save didn't go through.
      if (input.optimisticKey) {
        const key = input.optimisticKey;
        setMarkedSet((prev) => {
          const next = new Set(prev ?? []);
          next.delete(key);
          return next;
        });
      }
      const message =
        err instanceof Error ? err.message : "没存上，再试一次。";
      if (input.fromDialog) {
        // The popup already closed optimistically — surface the
        // failure as a session-level notice instead.
        setMarkNotice(`「${input.word}」没存上：${message}`);
      } else {
        setMarkNotice(`「${input.word}」标记没存上：${message}`);
      }
    },
  });
  const unmarkMutation = useMutation({
    mutationFn: async (input: { lemma: string; fromDialog?: boolean }) =>
      await api.unmarkWord({ lemma: input.lemma }),
    onSuccess: (_data, input) => {
      if (input.fromDialog) {
        setWordDialog(null);
        setDialogError(null);
      }
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["wrong"] });
    },
    onError: (err, input) => {
      // Roll the optimistic removal back if the save didn't go through.
      setMarkedSet((prev) =>
        new Set(prev ?? effectiveMarked).add(
          input.lemma.trim().toLowerCase(),
        ),
      );
      if (input.fromDialog) {
        setDialogError(
          err instanceof Error ? err.message : "没移除成功，再试一次。",
        );
      }
    },
  });
  const toggleMark = (lemma: string, sid: string) => {
    const key = lemma.trim().toLowerCase();
    const isMarked = effectiveMarked.has(key);
    setMarkedSet((prev) => {
      const next = new Set(prev ?? effectiveMarked);
      if (isMarked) next.delete(key);
      else next.add(key);
      return next;
    });
    if (isMarked) unmarkMutation.mutate({ lemma });
    else markMutation.mutate({ word: lemma, sid, optimisticKey: key });
  };

  // A phrase the learner picked word by word in a finished sentence
  // is saved OPTIMISTICALLY (markPhrase): it enters the session's
  // marked set the moment he taps 存为词组， and the server call —
  // which may have to resolve the phrase's meaning in the background
  // — only reconciles the canonical lemma and entry afterwards. A
  // failed background save rolls the optimistic key back out and
  // announces itself via markNotice.
  const handlePhraseOptimistic = (key: string) => {
    setMarkedSet((prev) => {
      const next = new Set(prev ?? effectiveMarked);
      next.add(key);
      return next;
    });
  };
  const handlePhraseSaved = (entry: WordEntryInfo, optimisticKey?: string) => {
    const key = entry.lemma.trim().toLowerCase();
    setMarkedSet((prev) => {
      const next = new Set(prev ?? effectiveMarked);
      if (optimisticKey && optimisticKey !== key) next.delete(optimisticKey);
      next.add(key);
      return next;
    });
    setResolvedEntries((prev) => {
      const next = new Map(prev);
      next.set(key, entry);
      return next;
    });
    // The server's model review flagged this pick as a suspected
    // mis-pick: it stays saved (flagged) but the learner must be
    // asked — confirm it is a real phrase, or delete it. Never
    // silently wrong.
    if (entry.suspect) {
      setSuspectPrompt({
        lemma: entry.lemma,
        reason: entry.suspectReason ?? "",
      });
    }
    queryClient.invalidateQueries({ queryKey: ["home"] });
    queryClient.invalidateQueries({ queryKey: ["wrong"] });
  };
  // A picked phrase the model review suspects is a mis-pick, waiting
  // for the learner's confirm/delete decision.
  const [suspectPrompt, setSuspectPrompt] = useState<{
    lemma: string;
    reason: string;
  } | null>(null);
  const settleSuspect = async (keep: boolean) => {
    const prompt = suspectPrompt;
    if (!prompt) return;
    setSuspectPrompt(null);
    try {
      await api.resolveSuspectPhrase({ lemma: prompt.lemma, keep });
      if (!keep) {
        const key = prompt.lemma.trim().toLowerCase();
        setMarkedSet((prev) => {
          const next = new Set(prev ?? []);
          next.delete(key);
          return next;
        });
        setResolvedEntries((prev) => {
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["wrong"] });
    } catch {
      setMarkNotice(
        keep
          ? `「${prompt.lemma}」确认没存上，错词本里还标着疑似误选，之后可以在错词本里处理。`
          : `「${prompt.lemma}」没删掉，错词本里还标着疑似误选，之后可以在错词本里处理。`,
      );
    }
  };
  const handlePhraseRollback = (key: string, message: string) => {
    setMarkedSet((prev) => {
      const next = new Set(prev ?? []);
      next.delete(key);
      return next;
    });
    setMarkNotice(message);
  };

  useEffect(() => {
    const t = setInterval(
      () => setElapsed(Math.floor((Date.now() - startRef.current) / 1000)),
      1000,
    );
    return () => clearInterval(t);
  }, []);

  if (session.isPending) {
    return <p style={{ color: "var(--dim)" }}>正在准备这一组句子…</p>;
  }
  if (session.error || !session.data) {
    return (
      <div>
        <p className="mb-3">这一组没打开成功。</p>
        <button
          type="button"
          className="rounded-lg px-4 py-2 font-medium"
          style={{ background: "var(--accent)", color: "#fff" }}
          onClick={() => session.refetch()}
        >
          重试
        </button>
      </div>
    );
  }

  const sentences = session.data.sentences;
  const finished = index >= sentences.length;
  const totalBlanks = results.reduce((s, r) => s + r.blanks, 0);
  const totalCorrect = results.reduce((s, r) => s + r.firstTryCorrect, 0);

  // External sentences are recognition-only, whichever channel they
  // arrive through （练新句 / 复习错句 / 错词本「练这句」): they render
  // the recall card even inside a fill-mode session — the goal is
  // recognising what the sentence's key words mean in context, never
  // filling a blank. Book sentences follow the session's own mode.
  const currentSentence = finished ? undefined : sentences[index];
  const cardMode: "fill" | "recall" =
    currentSentence?.chapter === "ext" ? "recall" : mode;
  // Results line up with sentences in order; count how many finished
  // sentences were practised as recall (whole session in recall mode,
  // or external sentences inside a fill session).
  const recallResults = results.filter(
    (_, i) => mode === "recall" || sentences[i]?.chapter === "ext",
  ).length;
  const allRecall = results.length > 0 && recallResults === results.length;
  const mixedModes = recallResults > 0 && recallResults < results.length;

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--sand)" }}
          onClick={onExit}
        >
          ← 返回
        </button>
        <p className="font-bold">{title}</p>
        <p className="text-sm tabular-nums" style={{ color: "var(--dim)" }}>
          {formatSeconds(elapsed)}
        </p>
      </div>

      {/* Session progress — no hint controls of any kind */}
      <div
        className="mb-4 flex flex-wrap items-center rounded-xl px-4 py-3 text-sm"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        <span style={{ color: "var(--dim)" }}>
          {cardMode === "recall"
            ? `已答 ${results.length} 句 · 首选对 ${totalCorrect}/${totalBlanks} 题`
            : `已核对 ${results.length} 句 · 首答对 ${totalCorrect}/${totalBlanks} 题`}
        </span>
      </div>

      {markNotice && (
        <div
          className="mb-4 flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm"
          style={{
            background: "color-mix(in srgb, var(--bad) 10%, transparent)",
            border: "1px solid var(--bad)",
            color: "var(--text)",
          }}
          role="alert"
        >
          <span>{markNotice}</span>
          <button
            type="button"
            className="shrink-0 rounded px-2"
            style={{ background: "var(--sand)", minHeight: "auto" }}
            aria-label="关掉这条提示"
            onClick={() => setMarkNotice(null)}
          >
            知道了
          </button>
        </div>
      )}

      {suspectPrompt && (
        <div
          className="mb-4 rounded-xl px-4 py-3 text-sm"
          style={{
            background: "color-mix(in srgb, var(--accent) 10%, transparent)",
            border: "1px solid var(--accent)",
            color: "var(--text)",
          }}
          role="alert"
        >
          <p>
            词组「
            <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
              {suspectPrompt.lemma}
            </span>
            」疑似误选：{suspectPrompt.reason}
            它已经存进错词本并标了「疑似误选」。它确实是个词组就确认保留，选错了就删掉。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--accent)", color: "#fff" }}
              aria-label={`确认保留词组 ${suspectPrompt.lemma}`}
              onClick={() => void settleSuspect(true)}
            >
              确认保留
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              aria-label={`删除词组 ${suspectPrompt.lemma}`}
              onClick={() => void settleSuspect(false)}
            >
              删除
            </button>
          </div>
        </div>
      )}

      {session.data.locked && (
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-lg font-bold">先复习到期错句</p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            {`复习优先：今天还有 ${session.data.reviewRemaining} 句到期错句没复习完，先把它们背完，新句就解锁了。`}
          </p>
          <div className="mt-4 flex justify-center gap-3">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--accent)", color: "#fff" }}
              onClick={onGoReview}
            >
              去复习错句
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--sand)", color: "var(--text)" }}
              onClick={onExit}
            >
              回到首页
            </button>
          </div>
        </div>
      )}

      {!session.data.locked && sentences.length === 0 && (
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-lg font-bold">这一组是空的</p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            {kind === "review"
              ? "今天没有到期的错句。"
              : kind === "new"
                ? "全书的新句都练过了。"
                : "没有可练的句子。"}
          </p>
          <div className="mt-4 flex justify-center gap-3">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--accent)", color: "#fff" }}
              onClick={onExit}
            >
              回到首页
            </button>
          </div>
        </div>
      )}

      {!finished && sentences.length > 0 && cardMode === "recall" && (
        <RecallSentenceCard
          key={sentences[index]?.sid}
          sentence={sentences[index] as Sentence}
          position={index + 1}
          total={sentences.length}
          sessionKind={kind}
          isLast={index === sentences.length - 1}
          markedLemmas={effectiveMarked}
          onToggleMark={toggleMark}
          onWordTap={openWordDialog}
          onPhraseSaved={handlePhraseSaved}
          onPhraseOptimistic={handlePhraseOptimistic}
          onPhraseRollback={handlePhraseRollback}
          wordNotes={effectiveWordNotes}
          onSaveWordNote={saveWordNote}
          sentenceNotes={effectiveSentenceNotes}
          onSaveSentenceNote={saveSentenceNote}
          onDone={(r) => {
            setResults((prev) => [...prev, r]);
            setIndex((i) => i + 1);
          }}
        />
      )}

      {!finished && sentences.length > 0 && cardMode === "fill" && (
        <SentenceCard
          key={sentences[index]?.sid}
          sentence={sentences[index] as Sentence}
          position={index + 1}
          total={sentences.length}
          sessionKind={kind}
          isLast={index === sentences.length - 1}
          markedLemmas={effectiveMarked}
          onToggleMark={toggleMark}
          onWordTap={openWordDialog}
          onPhraseSaved={handlePhraseSaved}
          onPhraseOptimistic={handlePhraseOptimistic}
          onPhraseRollback={handlePhraseRollback}
          wordNotes={effectiveWordNotes}
          onSaveWordNote={saveWordNote}
          sentenceNotes={effectiveSentenceNotes}
          onSaveSentenceNote={saveSentenceNote}
          onDone={(r) => {
            setResults((prev) => [...prev, r]);
            setIndex((i) => i + 1);
          }}
        />
      )}

      {finished && sentences.length > 0 && (
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-xl font-bold">这一组练完了</p>
          <p className="mt-2">
            {allRecall ? (
              <>
                {results.length} 句 · {totalBlanks} 题 · 首选答对{" "}
                <strong>{totalCorrect}</strong> 个（
                {totalBlanks > 0 ? pct(totalCorrect / totalBlanks) : "—"}）· 用时{" "}
                {formatSeconds(elapsed)}
              </>
            ) : mixedModes ? (
              <>
                {results.length} 句 · 首答对 <strong>{totalCorrect}</strong> /{" "}
                {totalBlanks}（
                {totalBlanks > 0 ? pct(totalCorrect / totalBlanks) : "—"}）· 用时{" "}
                {formatSeconds(elapsed)}
              </>
            ) : (
              <>
                {results.length} 句 · {totalBlanks} 个空 · 首答正确{" "}
                <strong>{totalCorrect}</strong> 个（
                {totalBlanks > 0 ? pct(totalCorrect / totalBlanks) : "—"}）· 用时{" "}
                {formatSeconds(elapsed)}
              </>
            )}
          </p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            {allRecall
              ? "首选选错的题已进错词本；这句会按计划回来复习。"
              : mixedModes
                ? "选错的题和答错的空都已进错词本；错句会按计划回来复习。"
                : "答错的空已进错词本；错句会按计划回来复习。"}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-3">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--accent)", color: "#fff" }}
              onClick={onExit}
            >
              回到首页
            </button>
            {(kind === "new" || canContinue) && (
              <button
                type="button"
                className="rounded-lg px-4 py-2 font-medium"
                style={{
                  background: "var(--surface)",
                  color: "var(--accent)",
                  border: "2px solid var(--accent)",
                }}
                onClick={onContinue}
              >
                再来一组
              </button>
            )}
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              onClick={onWrongBook}
            >
              看错词本
            </button>
          </div>
        </div>
      )}

      {wordDialog && !finished && sentences[index] && (
        <WordMarkDialog
          surface={wordDialog.surface}
          lemmaHint={wordDialog.lemma}
          sentence={sentences[index] as Sentence}
          markedLemmas={effectiveMarked}
          resolvedEntries={resolvedEntries}
          wordNotes={effectiveWordNotes}
          onSaveWordNote={saveWordNote}
          busy={markMutation.isPending || unmarkMutation.isPending}
          error={dialogError}
          onClose={() => setWordDialog(null)}
          onMark={(entry) => {
            const s = sentences[index];
            if (!s) return;
            const optimisticKey = (
              entry?.lemma ??
              wordDialog.lemma ??
              wordDialog.surface
            )
              .trim()
              .toLowerCase();
            // Optimistic save: the word counts as marked — and joins
            // the review list — the moment he taps, without waiting
            // for the server. When the word's meaning still has to be
            // resolved in the background (resolveWordEntry), the
            // mutation fills the real entry in on success; on failure
            // it rolls this flip back and reports via markNotice.
            setMarkedSet((prev) => {
              const next = new Set(prev ?? effectiveMarked);
              next.add(optimisticKey);
              return next;
            });
            if (entry) {
              setResolvedEntries((prev) => {
                const next = new Map(prev);
                next.set(optimisticKey, entry);
                return next;
              });
            }
            setWordDialog(null);
            setDialogError(null);
            markMutation.mutate({
              word: wordDialog.surface,
              sid: s.sid,
              fromDialog: true,
              optimisticKey,
            });
          }}
          onUnmark={(lemma) =>
            unmarkMutation.mutate({ lemma, fromDialog: true })
          }
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One sentence with blanks
// ---------------------------------------------------------------------------

interface Segment {
  text?: string;
  blankIndex?: number;
  /** Offset of this piece in the full English sentence (text pieces only). */
  start?: number;
  /** Span the blank's printed answer occupies (blank pieces only). */
  spanStart?: number;
  spanEnd?: number;
}

/**
 * Splits the English sentence around each blank's answer. Every
 * blank is located independently — the earliest WHOLE-WORD
 * occurrence not already taken by another blank (a substring match
 * inside a longer word, "moist" inside "moisture", never counts
 * when the answer also stands alone later in the sentence) —
 * because stored blank order is
 * not always sentence order (imported targets keep the order they
 * were named in: "flourish" named before "mature", while the
 * sentence runs "the mature elms … continue to flourish"). A single
 * forward cursor used to run past "mature" and leave its segment
 * spanless at the very end, where the recall card then printed the
 * word AFTER the sentence's full stop. A blank whose answer truly
 * cannot be found keeps a spanless segment at the end: fill mode
 * still shows its box there, and recall mode renders nothing for it
 * — a word never appears after the sentence has ended.
 */
function segmentSentence(sentence: Sentence): Segment[] {
  const lower = sentence.en.toLowerCase();
  const taken: Array<{ start: number; end: number }> = [];
  const spans = new Map<number, { start: number; end: number }>();
  sentence.blanks.forEach((blank, i) => {
    const needle = blank.answer.toLowerCase();
    if (!needle) return;
    // Whole-word occurrences first, mirroring the server's
    // locateBlankSpans: a plain substring search finds the answer
    // "moist" inside "moisture" and cuts that word in half — the
    // blank must sit on a complete printed word. The substring pass
    // remains as a fallback for answers with no whole-word match.
    const isLetter = (ch: string | undefined) =>
      ch !== undefined && /[a-z]/.test(ch);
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
          spans.set(i, { start: at, end });
          return;
        }
        from = at + 1;
      }
    }
  });
  const segments: Segment[] = [];
  const sorted = [...spans.entries()].sort((a, b) => a[1].start - b[1].start);
  let cur = 0;
  for (const [bi, sp] of sorted) {
    if (sp.start > cur) {
      segments.push({ text: sentence.en.slice(cur, sp.start), start: cur });
    }
    segments.push({ blankIndex: bi, spanStart: sp.start, spanEnd: sp.end });
    cur = sp.end;
  }
  if (cur < sentence.en.length) {
    segments.push({ text: sentence.en.slice(cur), start: cur });
  }
  sentence.blanks.forEach((_, i) => {
    if (!spans.has(i)) segments.push({ blankIndex: i });
  });
  return segments;
}

interface MarkSpan {
  start: number;
  end: number;
  /** The bank/stored lemma of the word (or phrase) this span covers,
   *  when known. A multi-word lemma makes the whole span one tap
   *  target: tapping any word of a phrase opens the phrase's popup. */
  lemma?: string;
  /** Post-answer colour: true when the word's first try was wrong
   *  (or never attempted before revealing). The learner's rule —
   *  green means answered right, red appears ONLY for a real miss;
   *  a right answer must never show red, and wrong-book membership
   *  is never what the colour encodes. */
  wrong?: boolean;
}

// Client mirrors of the server's irregular-verb tables and stem
// exceptions (see server/src/actions.ts for the full reasoning).
const IRREGULAR_FIRST: Record<string, string> = {
  bore: "bear",
  bound: "bind",
  drunk: "drink",
};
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
const STEM_EXCEPTIONS: Record<string, string> = {
  hoping: "hope",
  hoped: "hope",
  riding: "ride",
  dying: "die",
};

/** Mirror of the server's stemDoubles: stems of this shape double
 *  their last consonant before -ing/-ed, so the +e form wins. */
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

/**
 * Client mirror of the server's stem candidates: the keys a printed
 * word could be stored under (villages → village, studies → study…).
 * Used to recognise already-marked words anywhere in a sentence and to
 * notice a marked word appearing in a sentence's raw text.
 */
function wordKeyCandidates(word: string): string[] {
  let token = word.trim().toLowerCase();
  if (token.endsWith("'s") || token.endsWith("’s")) token = token.slice(0, -2);
  else if (token.endsWith("'") || token.endsWith("’")) token = token.slice(0, -1);
  if (token === "clothes") return [token];
  const cands: string[] = [];
  const push = (s: string) => {
    if (s.length >= 2 && !cands.includes(s)) cands.push(s);
  };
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
    push(`${token.slice(0, -3)}y`);
  }
  if (token.endsWith("iest") && token.length > 5) {
    push(`${token.slice(0, -4)}y`);
  }
  if (token.endsWith("ly") && token.length > 5) {
    if (token.endsWith("ily")) push(`${token.slice(0, -3)}y`);
    push(token.slice(0, -2));
    if (token.charAt(token.length - 2) === "l") {
      push(`${token.slice(0, -1)}e`);
    }
  }
  if (token.endsWith("ing") && token.length > 4) {
    const base = token.slice(0, -3);
    if (token.endsWith("ying") && token.length > 4) {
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

/** Form family of a marked lemma, mirroring the server's
 *  markedMatchKeys: the stored form, its stem reductions, its
 *  verified comparative base (smaller → small — verified against
 *  the bundled dictionary, and suppletive forms like better are
 *  never stripped), and that base's compared forms. A word in the
 *  wrong-word book must be recognised in ANY of its forms — as a
 *  mid-session quiz candidate here, and as already-marked in the
 *  word popup — until it leaves the book. */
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

function lemmaFamilyKeys(lemma: string): string[] {
  const key = lemma.trim().toLowerCase();
  if (!key) return [];
  if (/[\s-]/.test(key)) return [key];
  const keys = new Set<string>([key, ...wordKeyCandidates(key)]);
  const compBases: string[] = [];
  if (!COMPARATIVE_BLOCK.has(key)) {
    for (const suffix of ["est", "er"] as const) {
      if (!key.endsWith(suffix) || key.length <= suffix.length + 2) {
        continue;
      }
      const stem = key.slice(0, -suffix.length);
      const variants = [stem, `${stem}e`];
      if (
        stem.length > 1 &&
        stem.charAt(stem.length - 1) === stem.charAt(stem.length - 2)
      ) {
        variants.push(stem.slice(0, -1));
      }
      for (const v of variants) {
        if (v.length >= 3 && LOCAL_DICT.has(v) && !compBases.includes(v)) {
          compBases.push(v);
          keys.add(v);
        }
      }
    }
  }
  const base =
    [...wordKeyCandidates(key), ...compBases].find(
      (c) => c !== key && LOCAL_DICT.has(c),
    ) ?? key;
  const basePos = LOCAL_DICT.get(base)?.pos ?? "";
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

/** Irregular printed forms of common phrase verbs, for the
 *  phrase-appearance heuristic below (the word tables above mirror
 *  the server's audited single-word stemmer, which never needed
 *  held → hold). */
const PHRASE_FORM_VERBS: Record<string, string> = {
  held: "hold",
  ran: "run",
  took: "take",
  gave: "give",
  made: "make",
  came: "come",
  went: "go",
  got: "get",
  brought: "bring",
  found: "find",
  told: "tell",
  broke: "break",
  fell: "fall",
  grew: "grow",
  kept: "keep",
  left: "leave",
  lost: "lose",
  paid: "pay",
  sent: "send",
  wrote: "write",
  spoke: "speak",
  flew: "fly",
  rose: "rise",
  sold: "sell",
  stood: "stand",
  won: "win",
  woke: "wake",
  wore: "wear",
  threw: "throw",
  knew: "know",
  dealt: "deal",
};

/** True when a marked lemma (possibly a phrase) appears in the text.
 *  A phrase counts when its verb (in any printed form) is followed
 *  by its tail words, contiguously or across a short object gap —
 *  held in / holds his feelings in both count for "hold in". */
function sentenceHasLemma(en: string, lemma: string): boolean {
  const key = lemma.trim().toLowerCase();
  if (!key) return false;
  const lower = en.toLowerCase();
  if (/[\s-]/.test(key)) {
    if (lower.includes(key) || lower.includes(key.replace(/-/g, " "))) {
      return true;
    }
    const parts = key.split(/[\s-]+/).filter(Boolean);
    const first = parts[0] ?? "";
    const tail = parts.slice(1);
    if (!first || tail.length === 0) return false;
    const tokens = lower.match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] as string;
      const cands = [
        ...wordKeyCandidates(tok),
        ...(PHRASE_FORM_VERBS[tok] ? [PHRASE_FORM_VERBS[tok] as string] : []),
      ];
      if (!cands.includes(first)) continue;
      for (const gap of [0, 1, 2, 3]) {
        if (
          tail.every((w, k) => tokens[i + 1 + gap + k] === w) &&
          (gap === 0 || i + 1 + gap + tail.length - 1 < tokens.length)
        ) {
          return true;
        }
      }
    }
    return false;
  }
  const tokens = lower.match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  const family = new Set(lemmaFamilyKeys(key));
  return tokens.some((t) => {
    if (family.has(t)) return true;
    return wordKeyCandidates(t).some((c) => family.has(c));
  });
}

const WORD_SPLIT_RE = /([A-Za-z]+(?:['’][A-Za-z]+)?)/g;

export interface WordTapInfo {
  surface: string;
  lemma?: string;
  /** Char offset of the tapped word in the full sentence, when the
   *  rendering knows it — the 选词组 selection mode uses it to find
   *  exactly which word token was tapped. */
  at?: number;
}

/**
 * Renders a plain-text piece of a FINISHED sentence: the given spans
 * (offsets in the full sentence) keep their highlight marks, and every
 * word — span word or not — is a tappable button that opens the word
 * popup (meaning + "add to the wrong-word book?"). A marked word is
 * coloured by its first-try result, target word or in-sentence word
 * or phrase alike: green when the first try was right, red only when
 * it was wrong — never the accent colour, which reads as "wrong" to
 * the learner even on a perfect sentence. A span whose lemma is a
 * phrase (held in, run away) is one unit: tapping any of its words
 * opens the PHRASE's popup, and marking adds the phrase.
 */
function renderClickableText(
  text: string,
  pieceStart: number,
  spans: MarkSpan[],
  onWordTap: (info: WordTapInfo) => void,
  keyPrefix: string,
  selectedStarts?: ReadonlySet<number> | null,
): ReactNode {
  const rel = spans
    .filter((s) => s.end > pieceStart && s.start < pieceStart + text.length)
    .map((s) => ({
      start: Math.max(s.start, pieceStart) - pieceStart,
      end: Math.min(s.end, pieceStart + text.length) - pieceStart,
      lemma: s.lemma,
      wrong: s.wrong,
    }))
    .sort((a, b) => a.start - b.start);
  const chunks: {
    text: string;
    start: number;
    lemma?: string;
    wrong?: boolean;
  }[] = [];
  let cur = 0;
  for (const s of rel) {
    if (s.start > cur) chunks.push({ text: text.slice(cur, s.start), start: cur });
    const from = Math.max(cur, s.start);
    if (s.end > from) {
      chunks.push({
        text: text.slice(from, s.end),
        start: from,
        lemma: s.lemma,
        wrong: s.wrong,
      });
    }
    cur = Math.max(cur, s.end);
  }
  if (cur < text.length) chunks.push({ text: text.slice(cur), start: cur });
  if (chunks.length === 0) chunks.push({ text, start: 0 });

  return chunks.map((chunk, ci) => {
    const isPhrase = !!chunk.lemma && /\s/.test(chunk.lemma.trim());
    let partAt = 0;
    return (
      <span key={`${keyPrefix}-c${ci}`}>
        {chunk.text.split(WORD_SPLIT_RE).map((part, pi) => {
          const startHere = partAt;
          partAt += part.length;
          if (!/^[A-Za-z]/.test(part)) {
            return <span key={pi}>{part}</span>;
          }
          const at = pieceStart + chunk.start + startHere;
          // In 选词 mode, every picked word carries the accent
          // highlight — the picks need not be neighbours (framework
          // phrases like between … and), so selection is a set of
          // word starts, not one range.
          const selected = !!selectedStarts && selectedStarts.has(at);
          return (
            <button
              key={pi}
              type="button"
              aria-label={
                isPhrase
                  ? `词组 ${chunk.text.trim()}：点开看意思，可加入错词本`
                  : `单词 ${part}：点开看意思，可加入错词本`
              }
              onClick={() =>
                onWordTap(
                  isPhrase
                    ? { surface: chunk.text.trim(), lemma: chunk.lemma, at }
                    : { surface: part, lemma: chunk.lemma, at },
                )
              }
              style={{
                minHeight: "auto",
                // The hit box must be much bigger than the glyphs: a
                // finger tap lands where it lands, and a bare word
                // (12px wide for "it", one line-height tall, no
                // padding) is easy to miss entirely on a phone — the
                // tap then hits the plain text around it and nothing
                // happens, while a precise mouse click works. Grow
                // the box with padding and cancel it with equal
                // negative margins, so the sentence's layout, line
                // breaks and spacing stay exactly as they were.
                // touch-action: manipulation also drops the mobile
                // double-tap-zoom click delay on the tap.
                //
                // The hit box itself stays INVISIBLE (no background,
                // no shadow): painting the tint/underline on this
                // padded element stretched them into a big rounded
                // slab around the word, with the underline floating
                // far below the glyphs. All visible paint lives on
                // the inner span below, which hugs the word exactly
                // as it did before the hit box grew.
                padding: "10px 4px",
                margin: "-10px -3px",
                touchAction: "manipulation",
                WebkitTapHighlightColor: "transparent",
                font: "inherit",
                cursor: "pointer",
                color: chunk.lemma && chunk.wrong ? "var(--bad)" : undefined,
                background: "transparent",
              }}
            >
              <span
                className="rounded-sm"
                style={{
                  padding: "0 1px",
                  background: selected
                    ? "color-mix(in srgb, var(--accent) 30%, transparent)"
                    : chunk.lemma
                      ? chunk.wrong
                        ? "color-mix(in srgb, var(--bad) 16%, transparent)"
                        : "color-mix(in srgb, var(--good) 16%, transparent)"
                      : undefined,
                  boxShadow: selected
                    ? "inset 0 -2px 0 var(--accent)"
                    : chunk.lemma
                      ? `inset 0 -2px 0 ${chunk.wrong ? "var(--bad)" : "var(--good)"}`
                      : "inset 0 -1px 0 color-mix(in srgb, var(--dim) 35%, transparent)",
                }}
              >
                {part}
              </span>
            </button>
          );
        })}
      </span>
    );
  });
}

interface WordToken {
  text: string;
  start: number;
  end: number;
}

/** Every word token of a sentence, with its char offsets. */
function wordTokensOf(en: string): WordToken[] {
  const out: WordToken[] = [];
  const re = /[A-Za-z]+(?:['’][A-Za-z]+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(en)) !== null) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * 选词 / 选词组： in a finished sentence the learner taps the words
 * he wants to save — no typing, selection only. Each tap toggles one
 * word in or out of the pick set, so the picks can be:
 *   - a SINGLE word (saved as a word to recognise next time);
 *   - a consecutive run (a plain phrase);
 *   - NON-consecutive words whose fixed parts wrap variable middle
 *     words — framework phrases like between … and or take … into
 *     account, picked by tapping just the fixed parts.
 * Saving is OPTIMISTIC: the picks render as a saved unit and join
 * the session's marked set the moment he taps 存为单词 / 存为词组，
 * while markPhrase runs in the background (it validates the picks
 * against the sentence, resolves the unit's meaning — a unit the
 * built-in table doesn't know can take a model lookup — and reviews
 * multi-word picks: a pick the model judges NOT to be a real phrase
 * comes back flagged 疑似误选 and the session asks him to confirm or
 * delete it). Success reconciles the canonical lemma; failure
 * removes the spans again and rolls the marked set back.
 */
function usePhraseSelection(
  sentence: Sentence,
  callbacks: {
    onSaved: (entry: WordEntryInfo, optimisticKey?: string) => void;
    onOptimistic: (key: string) => void;
    onRollback: (key: string, message: string) => void;
  },
) {
  const tokens = useMemo(() => wordTokensOf(sentence.en), [sentence.en]);
  const [mode, setMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [savedSpans, setSavedSpans] = useState<MarkSpan[]>([]);
  const [error, setError] = useState<string | null>(null);

  const pickIdx = useMemo(
    () => [...selected].sort((a, b) => a - b),
    [selected],
  );
  const wordCount = pickIdx.length;
  const contiguous =
    wordCount > 0 &&
    pickIdx.every((v, k) => k === 0 || v === (pickIdx[k - 1] as number) + 1);
  // The unit as it will be stored: the picked words joined (between
  // + and → "between and").
  const composed = pickIdx
    .map((i) => tokens[i]?.text ?? "")
    .filter(Boolean)
    .join(" ");
  // How the pick reads to the learner: consecutive picks show the
  // sentence slice; gapped picks show the fixed parts with … where
  // the variable middle words stand.
  const phraseText =
    wordCount === 0
      ? ""
      : contiguous
        ? sentence.en.slice(
            tokens[pickIdx[0] as number]?.start ?? 0,
            tokens[pickIdx[pickIdx.length - 1] as number]?.end ?? 0,
          )
        : pickIdx.map((i) => tokens[i]?.text ?? "").join(" … ");
  const selectedStarts = useMemo(
    () =>
      new Set(
        pickIdx
          .map((i) => tokens[i]?.start)
          .filter((v): v is number => v !== undefined),
      ),
    [pickIdx, tokens],
  );

  const tapWord = (info: WordTapInfo) => {
    if (info.at === undefined) return;
    const idx = tokens.findIndex((t) => t.start === info.at);
    if (idx === -1) return;
    setError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else if (next.size < 6) next.add(idx);
      return next;
    });
  };

  const saveMutation = useMutation({
    mutationFn: async (input: {
      phrase: string;
      indices: number[];
      optimisticKey: string;
    }) =>
      await api.markPhrase({
        sid: sentence.sid,
        phrase: input.phrase,
        indices: input.indices,
      }),
    onSuccess: (data, input) => {
      callbacks.onSaved(
        {
          lemma: data.lemma,
          pos: data.pos,
          mean: data.mean,
          ph: data.ph,
          custom: data.custom,
          fromDict: data.fromDict,
          suspect: data.suspect,
          suspectReason: data.suspectReason,
        },
        input.optimisticKey,
      );
      // Reconcile the optimistic spans with the canonical lemma the
      // unit was actually stored under (held in → hold in).
      setSavedSpans((prev) =>
        prev.map((s) =>
          s.lemma?.trim().toLowerCase() === input.optimisticKey
            ? { ...s, lemma: data.lemma }
            : s,
        ),
      );
    },
    onError: (err, input) => {
      // Roll the optimistic save back: the spans stop rendering as a
      // saved unit and the session's marked set drops the key.
      setSavedSpans((prev) =>
        prev.filter(
          (s) => s.lemma?.trim().toLowerCase() !== input.optimisticKey,
        ),
      );
      const message =
        err instanceof Error ? err.message : "没存上，再试一次。";
      callbacks.onRollback(
        input.optimisticKey,
        `「${input.phrase}」没存上：${message}`,
      );
    },
  });

  return {
    mode,
    enter: () => {
      setMode(true);
      setSelected(new Set());
      setError(null);
    },
    exit: () => {
      setMode(false);
      setSelected(new Set());
      setError(null);
    },
    tapWord,
    selectedStarts: mode ? selectedStarts : null,
    wordCount,
    phraseText,
    contiguous,
    error,
    saving: saveMutation.isPending,
    savedSpans,
    save: () => {
      if (wordCount < 1) return;
      const indices = [...pickIdx];
      const phrase = composed;
      const optimisticKey = phrase.trim().toLowerCase();
      // Optimistic: show the unit as saved and in the review list
      // right away — one span per picked word (a framework pick has
      // no single span); the server call reconciles (or rolls back)
      // in the background.
      setSavedSpans((prev) => [
        ...prev,
        ...indices.flatMap((i) => {
          const t = tokens[i];
          return t
            ? [{ start: t.start, end: t.end, lemma: phrase, wrong: false }]
            : [];
        }),
      ]);
      callbacks.onOptimistic(optimisticKey);
      setMode(false);
      setSelected(new Set());
      setError(null);
      saveMutation.mutate({ phrase, indices, optimisticKey });
    },
  };
}

type PhraseSelection = ReturnType<typeof usePhraseSelection>;

/** The 选词 entry button / selection bar under a finished sentence. */
function PhraseSelectBar({ ps }: { ps: PhraseSelection }) {
  if (!ps.mode) {
    return (
      <div className="mt-1.5">
        <button
          type="button"
          className="rounded-full px-3 py-1.5 text-sm"
          style={{ background: "var(--sand)", color: "var(--text)" }}
          onClick={ps.enter}
          aria-label="选词：点选句中的一个或多个词，存为单词或词组下次认"
        >
          选词 / 词组
        </button>
      </div>
    );
  }
  return (
    <div
      className="mt-2 rounded-xl px-3 py-2.5"
      style={{
        border: "1px solid var(--accent)",
        background: "color-mix(in srgb, var(--accent) 6%, transparent)",
      }}
      role="group"
      aria-label="选词"
    >
      {ps.wordCount >= 1 ? (
        <p className="text-sm">
          已选{ps.wordCount === 1 ? "单词" : "词组"}：
          <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
            {ps.phraseText}
          </span>
          {ps.wordCount >= 2 && !ps.contiguous ? (
            <span style={{ color: "var(--dim)" }}>
              （框架词组：中间的词可以换）
            </span>
          ) : null}
        </p>
      ) : (
        <p className="text-sm" style={{ color: "var(--dim)" }}>
          点要存的词：点一个就是存单词；点多个就是拼成词组，可以不连着（比如
          between … and 这种框架词组，只点两头的固定词）。再点一次已选的词可取消。
        </p>
      )}
      {ps.error && (
        <p className="mt-1 text-sm" style={{ color: "var(--bad)" }}>
          {ps.error}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-lg px-4 py-2 font-medium disabled:opacity-50"
          style={{ background: "var(--accent)", color: "#fff" }}
          disabled={ps.wordCount < 1}
          onClick={ps.save}
        >
          {ps.wordCount === 1 ? "存为单词" : "存为词组"}
        </button>
        <button
          type="button"
          className="rounded-lg px-4 py-2"
          style={{ background: "var(--sand)" }}
          onClick={ps.exit}
        >
          取消
        </button>
      </div>
    </div>
  );
}

/** Saved-just-now phrase spans join the post-answer marks: a mark
 *  fully inside a saved phrase is swallowed by it (the phrase is
 *  the unit now), exactly as the server's phrase claiming does. */
function mergePhraseSpans(spans: MarkSpan[], saved: MarkSpan[]): MarkSpan[] {
  if (saved.length === 0) return spans;
  const kept = spans.filter(
    (s) => !saved.some((p) => s.start >= p.start && s.end <= p.end),
  );
  return [...kept, ...saved].sort((a, b) => a.start - b.start);
}

/** First whole-word, case-insensitive offset of `surface` in `en`, -1. */
function findSurfaceOffset(en: string, surface: string): number {
  const needle = surface.trim().toLowerCase();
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

interface QuizSpan {
  start: number;
  end: number;
  lemma: string;
}

/**
 * The in-sentence spans of every word whose meaning is being quizzed
 * while the sentence is answered. Highlights and quizzes correspond
 * one-to-one: a vocab word the server did NOT quiz (a basic word like
 * "understand", filtered out of the quiz list) gets NO highlight —
 * a highlight with no question reads as a test point that isn't one.
 * Offsets come from the server's vocab match; a custom word marked
 * mid-session is quizzed but not in that match yet, so its printed
 * form is located in the raw text instead. Spans overlapping a
 * blank's own span are dropped, exactly like the post-answer marks.
 */
function buildQuizSpans(
  sentence: Sentence,
  segments: Segment[],
  quizzes: VocabQuiz[],
): QuizSpan[] {
  const blankSpans = segments
    .filter((s) => s.spanStart !== undefined && s.spanEnd !== undefined)
    .map((s) => ({ start: s.spanStart as number, end: s.spanEnd as number }));
  const quizKeys = new Set(
    quizzes.map((q) => q.lemma.trim().toLowerCase()),
  );
  const spans: QuizSpan[] = sentence.vocab
    .filter((w) => !w.blanked && w.at >= 0 && w.surface.length > 0)
    .filter((w) => quizKeys.has(w.lemma.trim().toLowerCase()))
    .map((w) => ({
      start: w.at,
      end: w.at + w.surface.length,
      lemma: w.lemma,
    }));
  const covered = new Set(spans.map((s) => s.lemma.trim().toLowerCase()));
  for (const q of quizzes) {
    const key = q.lemma.trim().toLowerCase();
    if (covered.has(key)) continue;
    covered.add(key);
    const at = findSurfaceOffset(sentence.en, q.surface);
    if (at >= 0) {
      spans.push({ start: at, end: at + q.surface.length, lemma: q.lemma });
    }
  }
  return spans
    .filter(
      (span) => !blankSpans.some((b) => span.start < b.end && b.start < span.end),
    )
    .sort((a, b) => a.start - b.start);
}

/**
 * Renders a plain-text piece of a sentence WHILE it is being answered:
 * every quizzed word — the book's target words and the in-sentence
 * words alike, they are all 真经 words — gets the SAME highlight:
 * accent tint + underline + bold while pending, green once that
 * word's meaning quiz is answered right. Wrong-book membership is
 * never coloured in the sentence (red reads as "answered wrong").
 * No interaction mid-answer (marking stays a post-answer tap, per
 * the board's rules).
 */
function renderQuizzedText(
  text: string,
  pieceStart: number,
  spans: QuizSpan[],
  status: Record<string, "right" | "wrong" | undefined>,
  keyPrefix: string,
  chunkSpans: Array<{ start: number; end: number; key: string }> = [],
  chunkStatus: Record<string, "right" | "wrong" | undefined> = {},
): ReactNode {
  // Chunk spans are painted as ONE unit with a stronger treatment
  // than single words (deeper tint, thicker underline) — chunks are
  // the primary unit. They sort ahead of any word span starting at
  // the same place, and the clipping below lets a chunk swallow a
  // word span that overlaps it (covered words are not quizzed as
  // words anyway — the server drops their quizzes).
  const rel = [
    ...chunkSpans.map((s) => ({
      start: s.start,
      end: s.end,
      lemma: s.key,
      chunk: true,
    })),
    ...spans.map((s) => ({ start: s.start, end: s.end, lemma: s.lemma, chunk: false })),
  ]
    .filter((s) => s.end > pieceStart && s.start < pieceStart + text.length)
    .map((s) => ({
      start: Math.max(s.start, pieceStart) - pieceStart,
      end: Math.min(s.end, pieceStart + text.length) - pieceStart,
      lemma: s.lemma,
      chunk: s.chunk,
    }))
    .sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const out: ReactNode[] = [];
  let cur = 0;
  rel.forEach((s, si) => {
    const from = Math.max(cur, s.start);
    if (from > cur) {
      out.push(<span key={`${keyPrefix}-t${si}`}>{text.slice(cur, from)}</span>);
    }
    if (s.end > from) {
      const key = s.chunk ? s.lemma : s.lemma.trim().toLowerCase();
      const right = (s.chunk ? chunkStatus[key] : status[key]) === "right";
      out.push(
        <span
          key={`${keyPrefix}-q${si}`}
          className="rounded-sm px-0.5 font-bold"
          style={{
            background: right
              ? `color-mix(in srgb, var(--good) ${s.chunk ? 22 : 16}%, transparent)`
              : `color-mix(in srgb, var(--accent) ${s.chunk ? 30 : 16}%, transparent)`,
            boxShadow: `inset 0 -${s.chunk ? 3 : 2}px 0 ${
              right ? "var(--good)" : "var(--accent)"
            }`,
          }}
        >
          {text.slice(from, s.end)}
        </span>,
      );
    }
    cur = Math.max(cur, s.end);
  });
  if (cur < text.length) {
    out.push(<span key={`${keyPrefix}-tail`}>{text.slice(cur)}</span>);
  }
  if (out.length === 0) {
    out.push(<span key={`${keyPrefix}-all`}>{text}</span>);
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Masks answer words that appear verbatim inside the Chinese translation.
 * The source cn text sometimes embeds the English answer (e.g. "最里面是 core"),
 * which would leak the blank. Replace every whole-word, case-insensitive
 * occurrence of each blank's answer and lemma — including multi-word and
 * hyphenated forms — with a constant placeholder that reveals neither
 * length nor first letter.
 */
function maskCnText(
  text: string,
  blanks: { answer: string; lemma: string }[],
): string {
  if (!text) return text;
  const terms = [
    ...new Set(
      blanks
        .flatMap((b) => [b.answer, b.lemma])
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length);
  let result = text;
  for (const term of terms) {
    const re = new RegExp(
      `(?<![A-Za-z0-9_])${escapeRegExp(term)}(?![A-Za-z0-9_])`,
      "gi",
    );
    result = result.replace(re, "____");
  }
  return result;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Sentence-word meaning quizzes （句中词猜意思）: EVERY 真经 word that
// appears in a sentence without being blanked is quizzed with a 6-way
// meaning choice while the sentence is being answered — the learner's
// rule: 一个句子里所有的真经原词全部需要猜意思. The word itself stays
// printed (blanking follows the book exactly, never extended). Quiz
// state is keyed by lowercased lemma and follows the same first-pick
// rule as every other question type on this board.
// Marking （点词标记）: after a sentence is finished, every word in it
// is tappable and opens a small popup that shows the word's Chinese
// meaning and asks whether to add it to the wrong-word book (see
// WordMarkDialog). Any word can be marked, bank word or not; a marked
// word is badged inside its quiz and tinted red once the sentence is
// done, but marking no longer decides WHETHER a word is quizzed.
// ---------------------------------------------------------------------------

interface VocabPickState {
  wrongPicks: Record<string, string[]>;
  tries: Record<string, number>;
  firstPick: Record<string, string>;
  status: Record<string, "right" | "wrong" | undefined>;
  setWrongPicks: Dispatch<SetStateAction<Record<string, string[]>>>;
  setTries: Dispatch<SetStateAction<Record<string, number>>>;
  setFirstPick: Dispatch<SetStateAction<Record<string, string>>>;
  setStatus: Dispatch<
    SetStateAction<Record<string, "right" | "wrong" | undefined>>
  >;
}

function useVocabPickState(): VocabPickState {
  const [wrongPicks, setWrongPicks] = useState<Record<string, string[]>>({});
  const [tries, setTries] = useState<Record<string, number>>({});
  const [firstPick, setFirstPick] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<
    Record<string, "right" | "wrong" | undefined>
  >({});
  return {
    wrongPicks,
    tries,
    firstPick,
    status,
    setWrongPicks,
    setTries,
    setFirstPick,
    setStatus,
  };
}

function quizKey(q: VocabQuiz): string {
  return q.lemma.trim().toLowerCase();
}

function quizFirstTryRight(
  q: VocabQuiz,
  firstPick: Record<string, string>,
): boolean {
  const fp = firstPick[quizKey(q)];
  return fp !== undefined && fp.trim() === q.mean.trim();
}

/** The chunkBlanks payload for recordSentenceResult, same recall
 *  convention as vocabBlanks: the printed chunk text when the first
 *  pick was right, the picked meaning when wrong, "" when never
 *  attempted. Chunk pick state is keyed by the quiz's `key`. */
function buildChunkPayload(
  quizzes: ChunkQuiz[],
  tries: Record<string, number>,
  firstPick: Record<string, string>,
): { text: string; typed: string; attempts: number }[] {
  return quizzes.map((q) => {
    const fp = firstPick[q.key];
    return {
      text: q.lemma,
      typed:
        fp === undefined
          ? ""
          : fp.trim() === q.mean.trim()
            ? q.text
            : fp,
      attempts: Math.max(tries[q.key] ?? 0, 1),
    };
  });
}

/** The vocabBlanks payload for recordSentenceResult, recall convention:
 *  the printed form when the first pick was right, the picked meaning
 *  when wrong, "" when never attempted. */
function buildVocabPayload(
  quizzes: VocabQuiz[],
  tries: Record<string, number>,
  firstPick: Record<string, string>,
): { lemma: string; typed: string; attempts: number }[] {
  return quizzes.map((q) => {
    const key = quizKey(q);
    const fp = firstPick[key];
    return {
      lemma: q.lemma,
      typed:
        fp === undefined
          ? ""
          : fp.trim() === q.mean.trim()
            ? q.surface
            : fp,
      attempts: Math.max(tries[key] ?? 0, 1),
    };
  });
}

/**
 * The meaning quizzes for the current sentence: the server attaches one
 * for EVERY non-blanked 真经 word at session load. On top of that, a
 * custom word marked during this session is not in the payload's vocab
 * yet (the payload predates the mark) — detect it in the raw sentence
 * text and fetch its quiz on demand via getWordQuiz.
 */
function useSentenceQuizzes(
  sentence: Sentence,
  markedLemmas: ReadonlySet<string>,
  mode?: "fill" | "recall",
): VocabQuiz[] {
  const [fetched, setFetched] = useState<VocabQuiz[]>([]);
  const serverQuizzes = sentence.vocabQuizzes;
  const merged = useMemo(() => {
    const byKey = new Map<string, VocabQuiz>();
    for (const q of serverQuizzes) byKey.set(quizKey(q), q);
    for (const q of fetched) {
      if (!byKey.has(quizKey(q))) byKey.set(quizKey(q), q);
    }
    return [...byKey.values()];
  }, [serverQuizzes, fetched]);
  const neededKey = (() => {
    const covered = new Set([
      ...serverQuizzes.map((q) => quizKey(q)),
      ...sentence.vocab
        .filter((w) => !w.blanked)
        .map((w) => w.lemma.trim().toLowerCase()),
    ]);
    return [...markedLemmas]
      .filter((l) => !covered.has(l) && sentenceHasLemma(sentence.en, l))
      .join(",");
  })();
  useEffect(() => {
    if (!neededKey) return;
    const missing = neededKey
      .split(",")
      .filter((k) => !merged.some((q) => quizKey(q) === k));
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(
      missing.map((lemma) =>
        api.getWordQuiz({ sid: sentence.sid, word: lemma, mode }),
      ),
    )
      .then((rs) => {
        if (cancelled) return;
        const got = rs.flatMap((r) => (r.quiz ? [r.quiz] : []));
        if (got.length > 0) setFetched((prev) => [...prev, ...got]);
      })
      .catch(() => {
        // The quiz simply doesn't appear this time; marking itself
        // already went through, so the word is still in the book.
      });
    return () => {
      cancelled = true;
    };
  }, [neededKey, sentence.sid, merged]);
  return merged;
}

/** One 6-way meaning-choice group for a single non-blanked 真经 word. */
function VocabQuizItem({
  q,
  state,
  markedLemmas,
  onPick,
  sid,
  correctedMean,
}: {
  q: VocabQuiz;
  state: VocabPickState;
  markedLemmas: ReadonlySet<string>;
  onPick: (q: VocabQuiz, text: string) => void;
  sid?: string;
  correctedMean?: string;
}) {
  const key = quizKey(q);
  return (
    <div>
      <p className="mb-1.5 text-sm" style={{ color: "var(--dim)" }}>
        <span
          className="text-base font-bold"
          style={{ fontFamily: SERIF, color: "var(--text)" }}
          lang="en"
        >
          {q.surface}
        </span>{" "}
        在这句里是什么意思？
        {markedLemmas.has(key) && (
          <span
            className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
            style={{
              background: "color-mix(in srgb, var(--accent) 12%, transparent)",
              color: "var(--accent)",
            }}
          >
            你标记的词
          </span>
        )}
        {state.status[key] === "wrong" && (
          <span style={{ color: "var(--bad)" }}> · 不对，再想想</span>
        )}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {q.choices.map((opt) => {
          const isWrongPick = (state.wrongPicks[key] ?? []).includes(opt.text);
          return (
            <button
              key={opt.text}
              type="button"
              disabled={isWrongPick}
              aria-label={`${q.surface} 的意思选项：${opt.text}`}
              onClick={() => onPick(q, opt.text)}
              className="rounded-lg px-3 py-2.5 text-left disabled:opacity-60"
              style={{
                background: isWrongPick
                  ? "color-mix(in srgb, var(--bad) 12%, transparent)"
                  : "var(--sand)",
                border: `2px solid ${isWrongPick ? "var(--bad)" : "var(--border)"}`,
                color: isWrongPick ? "var(--dim)" : "var(--text)",
              }}
            >
              {opt.pos && (
                <span className="mr-1.5 text-sm" style={{ color: "var(--dim)" }}>
                  {opt.pos}
                </span>
              )}
              <span
                style={{
                  textDecoration: isWrongPick ? "line-through" : undefined,
                }}
              >
                {opt.text}
              </span>
              {/* A wrong pick names whose meaning it was: missing once
                  should teach "this meaning belongs to THAT word",
                  not just "you were wrong". */}
              {isWrongPick && opt.lemma && (
                <span
                  className="ml-1.5"
                  style={{ fontFamily: SERIF, color: "var(--dim)" }}
                  lang="en"
                >
                  （{opt.lemma}）
                </span>
              )}
            </button>
          );
        })}
      </div>
      {sid && (
        <CorrectionControl
          sid={sid}
          lemma={q.lemma}
          word={q.surface || q.lemma}
          currentMean={q.mean}
          correctedMean={correctedMean}
        />
      )}
    </div>
  );
}

/**
 * The six selectable cards of one recognition-mode question.
 * Selecting never judges: the tapped card is simply the standing
 * selection (accent outline) and can be changed freely until the
 * whole sentence is submitted — only then is the standing card
 * scored as the first pick.
 */
function RecallCardOptions({
  options,
  selected,
  wordLabel,
  onSelect,
}: {
  options: { text: string; pos: string }[];
  selected: number | undefined;
  wordLabel: string;
  onSelect: (index: number) => void;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((opt, oi) => {
        const isSel = selected === oi;
        return (
          <button
            key={`${opt.pos}-${opt.text}-${oi}`}
            type="button"
            aria-pressed={isSel}
            aria-label={`${wordLabel} 的意思选项：${opt.pos} ${opt.text}`}
            onClick={() => onSelect(oi)}
            className="rounded-lg px-3 py-2.5 text-left"
            style={{
              background: isSel
                ? "color-mix(in srgb, var(--accent) 14%, transparent)"
                : "var(--sand)",
              border: `2px solid ${isSel ? "var(--accent)" : "var(--border)"}`,
              color: "var(--text)",
            }}
          >
            {opt.pos && (
              <span className="mr-1.5 text-sm" style={{ color: "var(--dim)" }}>
                {opt.pos}
              </span>
            )}
            <span>{opt.text}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The 6-way meaning-choice groups for the sentence's non-blanked
 *  真经 words, while answering — every one of them is quizzed. */
function VocabQuizGroups({
  quizzes,
  state,
  markedLemmas,
  onPick,
}: {
  quizzes: VocabQuiz[];
  state: VocabPickState;
  markedLemmas: ReadonlySet<string>;
  onPick: (q: VocabQuiz, text: string) => void;
}) {
  const open = quizzes.filter(
    (q) => state.status[quizKey(q)] !== "right",
  );
  if (open.length === 0) return null;
  return (
    <div className="mt-4 space-y-4">
      <p className="text-sm font-medium" style={{ color: "var(--dim)" }}>
        句中词也要猜意思（6 选 1）
      </p>
      {open.map((q) => (
        <VocabQuizItem
          key={quizKey(q)}
          q={q}
          state={state}
          markedLemmas={markedLemmas}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

/** Post-answer feedback lines for 句中词 missed on the first pick.
 *  Fill mode judges picks by text against the word's gloss (the
 *  legacy rule). Recall mode's structured cards carry standardised
 *  glosses, so its picks are judged by the card's correct flag at
 *  submit time — the card passes that judgement in as `rightMap`,
 *  and `firstPick` then holds the picked card's display label. */
function VocabFeedback({
  quizzes,
  firstPick,
  markedLemmas,
  rightMap,
}: {
  quizzes: VocabQuiz[];
  firstPick: Record<string, string>;
  markedLemmas: ReadonlySet<string>;
  rightMap?: Readonly<Record<string, boolean>>;
}) {
  const missed = quizzes.filter((q) =>
    rightMap
      ? rightMap[quizKey(q)] !== true
      : !quizFirstTryRight(q, firstPick),
  );
  if (missed.length === 0) return null;
  return (
    <div
      className="mt-3 space-y-2 rounded-xl px-4 py-3"
      style={{ background: "var(--sand)" }}
      aria-label="句中词反馈"
    >
      {missed.map((q) => {
        const fp = firstPick[quizKey(q)];
        return (
          <p key={quizKey(q)} className="text-sm leading-relaxed">
            <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
              {q.surface}
            </span>{" "}
            <span style={{ color: "var(--dim)" }}>
              {q.pos} {q.ph}
            </span>{" "}
            {q.mean}
            {markedLemmas.has(quizKey(q)) && (
              <span
                className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                style={{
                  background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                  color: "var(--accent)",
                }}
              >
                你标记的词
              </span>
            )}
            {fp !== undefined ? (
              <span style={{ color: "var(--bad)" }}>
                {" "}—— 你首选了「{fp}」。
              </span>
            ) : (
              <span style={{ color: "var(--dim)" }}>（看了答案）</span>
            )}
          </p>
        );
      })}
    </div>
  );
}

/**
 * One chunk quiz in the tap-to-judge flow (fill mode): the chunk is
 * shown as ONE unit — its whole text, never its words separately —
 * and the learner picks its whole meaning from 6 options. Same
 * first-pick rule as every other question on the board.
 */
function ChunkQuizItem({
  q,
  state,
  onPick,
}: {
  q: ChunkQuiz;
  state: VocabPickState;
  onPick: (q: ChunkQuiz, text: string) => void;
}) {
  const key = q.key;
  return (
    <div>
      <p className="mb-1.5 text-sm" style={{ color: "var(--dim)" }}>
        <span
          className="rounded px-1 py-0.5 text-base font-bold"
          style={{
            fontFamily: SERIF,
            color: "var(--text)",
            background: "color-mix(in srgb, var(--accent) 18%, transparent)",
          }}
          lang="en"
        >
          {q.text}
        </span>{" "}
        这个语块是什么意思？
        {state.status[key] === "wrong" && (
          <span style={{ color: "var(--bad)" }}> · 不对，再想想</span>
        )}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {q.choices.map((opt) => {
          const isWrongPick = (state.wrongPicks[key] ?? []).includes(opt.text);
          return (
            <button
              key={opt.text}
              type="button"
              disabled={isWrongPick}
              aria-label={`${q.text} 的意思选项：${opt.text}`}
              onClick={() => onPick(q, opt.text)}
              className="rounded-lg px-3 py-2.5 text-left disabled:opacity-60"
              style={{
                background: isWrongPick
                  ? "color-mix(in srgb, var(--bad) 12%, transparent)"
                  : "var(--sand)",
                border: `2px solid ${isWrongPick ? "var(--bad)" : "var(--border)"}`,
                color: isWrongPick ? "var(--dim)" : "var(--text)",
              }}
            >
              {opt.pos && (
                <span className="mr-1.5 text-sm" style={{ color: "var(--dim)" }}>
                  {opt.pos}
                </span>
              )}
              <span
                style={{
                  textDecoration: isWrongPick ? "line-through" : undefined,
                }}
              >
                {opt.text}
              </span>
              {isWrongPick && opt.lemma && (
                <span
                  className="ml-1.5"
                  style={{ fontFamily: SERIF, color: "var(--dim)" }}
                  lang="en"
                >
                  （{opt.lemma}）
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The chunk quiz group: chunks come FIRST in a sentence's practice
 * — before the blank options and before every single-word quiz —
 * because chunk recognition is the primary skill (the learner's
 * rule: 先认语块，再认单词）. The header is deliberately more
 * prominent than the word-quiz header below it.
 */
function ChunkQuizGroups({
  quizzes,
  state,
  onPick,
}: {
  quizzes: ChunkQuiz[];
  state: VocabPickState;
  onPick: (q: ChunkQuiz, text: string) => void;
}) {
  const open = quizzes.filter((q) => state.status[q.key] !== "right");
  if (open.length === 0) return null;
  return (
    <div className="mt-4 space-y-4">
      <p className="text-base font-bold" style={{ color: "var(--accent)" }}>
        先认语块（6 选 1）
      </p>
      {open.map((q) => (
        <ChunkQuizItem key={q.key} q={q} state={state} onPick={onPick} />
      ))}
    </div>
  );
}

/** Post-answer feedback lines for chunks missed on the first pick. */
function ChunkFeedback({
  quizzes,
  firstPick,
  rightMap,
}: {
  quizzes: ChunkQuiz[];
  firstPick: Record<string, string>;
  rightMap?: Readonly<Record<string, boolean>>;
}) {
  const missed = quizzes.filter((q) =>
    rightMap
      ? rightMap[q.key] !== true
      : (() => {
          const fp = firstPick[q.key];
          return fp === undefined || fp.trim() !== q.mean.trim();
        })(),
  );
  if (missed.length === 0) return null;
  return (
    <div
      className="mt-3 space-y-2 rounded-xl px-4 py-3"
      style={{ background: "var(--sand)" }}
      aria-label="语块反馈"
    >
      {missed.map((q) => {
        const fp = firstPick[q.key];
        return (
          <p key={q.key} className="text-sm leading-relaxed">
            <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
              {q.text}
            </span>{" "}
            <span
              className="rounded-full px-1.5 py-0.5 align-middle text-xs"
              style={{
                background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                color: "var(--accent)",
              }}
            >
              语块
            </span>{" "}
            {q.mean}
            {fp !== undefined ? (
              <span style={{ color: "var(--bad)" }}>
                {" "}—— 你首选了「{fp}」。
              </span>
            ) : (
              <span style={{ color: "var(--dim)" }}>（看了答案）</span>
            )}
          </p>
        );
      })}
    </div>
  );
}

/** The sentence's chunks with their whole meanings, after finishing
 *  — the chunk-level counterpart of 本句生词， shown before it. */
function ChunkList({ chunks }: { chunks: ChunkQuiz[] }) {
  if (chunks.length === 0) return null;
  return (
    <section
      className="mt-3 rounded-xl px-4 py-3"
      style={{ border: "1px solid var(--border)" }}
      aria-label="本句语块"
    >
      <p className="font-bold">
        本句语块
        <span
          className="ml-2 text-sm font-normal"
          style={{ color: "var(--dim)" }}
        >
          {chunks.length} 个 · 整块记
        </span>
      </p>
      <div className="mt-2 space-y-2">
        {chunks.map((q) => (
          <p key={q.key} className="leading-snug">
            <span
              className="rounded px-1 py-0.5 font-bold"
              style={{
                fontFamily: SERIF,
                background:
                  "color-mix(in srgb, var(--accent) 14%, transparent)",
              }}
              lang="en"
            >
              {q.text}
            </span>{" "}
            <span className="text-sm">{q.mean}</span>
          </p>
        ))}
      </div>
    </section>
  );
}

/**
 * The learner's own note on a word (or on a whole sentence). Notes
 * live on the server, keyed by the word — a note on `vulnerable`
 * follows the word into every sentence, review and the wrong-word
 * book, across days and sessions. Collapsed by default: a one-line
 * chip (label + a short preview) that never takes over the layout;
 * tap to read the full text, tap again to fold it away. Writing and
 * editing happen inline. The note is HIS writing (易混提醒、联想）,
 * never a system gloss — and like all Chinese content it only ever
 * renders after a sentence is finished.
 */
function NoteBlock({
  note,
  subject,
  onSave,
}: {
  note: string | null;
  /** 词 / 词组 / 这句 — used in the labels. */
  subject: string;
  onSave: (text: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const startEdit = () => {
    setDraft(note ?? "");
    setSaveError(null);
    setEditing(true);
  };
  const save = async (text: string) => {
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(text);
      setEditing(false);
      setExpanded(true);
    } catch {
      setSaveError("没存上，再试一次。");
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div className="mt-1.5">
        <textarea
          maxLength={FIELDS.saveWordNote.note.maxLength}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          autoFocus
          placeholder="写下你自己的提醒：容易看混的词、联想、例句…"
          aria-label={`给${subject}写笔记`}
          className="w-full rounded-lg px-3 py-2 text-sm leading-relaxed"
          style={{
            background: "var(--bg)",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        />
        {saveError && (
          <p className="mt-1 text-sm" style={{ color: "var(--bad)" }}>
            {saveError}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap gap-2">
          <button
            type="button"
            className="rounded-lg px-3 py-1.5 text-sm font-medium"
            style={{ background: "var(--accent)", color: "#fff", minHeight: "auto" }}
            disabled={saving}
            onClick={() => void save(draft)}
          >
            {saving ? "正在保存…" : "保存笔记"}
          </button>
          <button
            type="button"
            className="rounded-lg px-3 py-1.5 text-sm"
            style={{ background: "var(--sand)", minHeight: "auto" }}
            disabled={saving}
            onClick={() => setEditing(false)}
          >
            取消
          </button>
          {note && (
            <button
              type="button"
              className="rounded-lg px-3 py-1.5 text-sm"
              style={{ background: "var(--sand)", color: "var(--bad)", minHeight: "auto" }}
              disabled={saving}
              onClick={() => void save("")}
            >
              删除笔记
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!note) {
    return (
      <button
        type="button"
        className="mt-1 text-sm"
        style={{ color: "var(--dim)", minHeight: "auto" }}
        aria-label={`给${subject}写笔记`}
        onClick={startEdit}
      >
        ＋ 写笔记
      </button>
    );
  }

  const preview = note.length > 24 ? `${note.slice(0, 24)}…` : note;
  return (
    <div className="mt-1.5">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-left text-sm"
        style={{ color: "var(--dim)", minHeight: "auto" }}
        aria-expanded={expanded}
        aria-label={expanded ? "收起我的笔记" : "展开我的笔记"}
        onClick={() => setExpanded((e) => !e)}
      >
        <span
          className="shrink-0 font-medium"
          style={{ color: "var(--accent)" }}
        >
          我的笔记
        </span>
        {!expanded && <span className="min-w-0 flex-1 truncate">{preview}</span>}
        <span className="shrink-0">{expanded ? "▾" : "▸"}</span>
      </button>
      {expanded && (
        <>
          <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap">
            {note}
          </p>
          <button
            type="button"
            className="mt-1 text-sm"
            style={{ color: "var(--dim)", minHeight: "auto" }}
            onClick={startEdit}
          >
            编辑笔记
          </button>
        </>
      )}
    </div>
  );
}

/**
 * 纠错 (meaning correction) control for ONE word question: the
 * learner says the board's gloss for this word in THIS sentence is
 * wrong and types the right Chinese meaning. Submitting stores the
 * correction (the sentence uses it from then on) and clears the
 * word's stored model cards. Regeneration is LAZY: nothing is
 * spawned here — once the learner finishes and submits this
 * sentence, the server regenerates the question in the
 * background under the corrected meaning. An existing
 * correction shows as a badge with edit/delete.
 */
function CorrectionControl({
  sid,
  lemma,
  word,
  currentMean,
  correctedMean,
}: {
  sid: string;
  lemma: string;
  word: string;
  currentMean: string;
  correctedMean?: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const submit = useMutation({
    mutationFn: async (mean: string) =>
      await api.submitCorrection({ sid, lemma, mean }),
    onSuccess: () => {
      setOpen(false);
      setError("");
      setJustSaved(true);
      queryClient.invalidateQueries({ queryKey: ["session"] });
      queryClient.invalidateQueries({ queryKey: ["corrections"] });
    },
    onError: (e) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: async () => await api.deleteCorrection({ sid, lemma }),
    onSuccess: () => {
      setError("");
      setJustSaved(false);
      queryClient.invalidateQueries({ queryKey: ["session"] });
      queryClient.invalidateQueries({ queryKey: ["corrections"] });
    },
    onError: (e) => setError(e.message),
  });
  return (
    <div className="mt-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {correctedMean ? (
          <span
            className="rounded-full px-2 py-0.5 text-xs"
            style={{
              background:
                "color-mix(in srgb, var(--good) 14%, transparent)",
              color: "var(--good)",
            }}
          >
            已纠错：本句是「{correctedMean}」
          </span>
        ) : null}
        {justSaved && !correctedMean ? (
          <span className="text-xs" style={{ color: "var(--good)" }}>
            已记录，答完这句后会在后台按新意思重新生成这道题
          </span>
        ) : null}
        <button
          type="button"
          className="text-xs underline"
          style={{ color: "var(--dim)" }}
          aria-label={`纠正 ${word} 在这句里的意思`}
          onClick={() => {
            setText(correctedMean ?? "");
            setError("");
            setOpen((v) => !v);
          }}
        >
          {correctedMean ? "改纠错" : "意思不对？纠错"}
        </button>
        {correctedMean ? (
          <button
            type="button"
            className="text-xs underline"
            style={{ color: "var(--dim)" }}
            aria-label={`删除 ${word} 的纠错`}
            onClick={() => remove.mutate()}
          >
            删除纠错
          </button>
        ) : null}
      </div>
      {open && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="text-sm" style={{ color: "var(--dim)" }}>
            <span lang="en" style={{ fontFamily: SERIF }}>
              {word}
            </span>{" "}
            在这句里的正确意思：
          </label>
          <input
            {...FIELDS.submitCorrection.mean}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={`现在标的是「${currentMean}」`}
            aria-label={`${word} 的正确中文意思`}
            className="min-w-40 flex-1 rounded-lg px-3 py-2 text-sm"
            style={{
              background: "var(--bg)",
              border: "1px solid var(--border)",
              color: "var(--text)",
            }}
          />
          <button
            type="button"
            className="rounded-lg px-3 py-2 text-sm font-medium"
            style={{ background: "var(--accent)", color: "#fff" }}
            disabled={submit.isPending}
            onClick={() => {
              const mean = text.trim();
              if (!mean) {
                setError("先填上正确的意思再提交。");
                return;
              }
              submit.mutate(mean);
            }}
          >
            提交纠错
          </button>
        </div>
      )}
      {error && (
        <p className="mt-1 text-xs" style={{ color: "var(--bad)" }}>
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * 黑白名单 panel: quick-add for the sentence on screen (chips for
 * its questions), the blacklist pair form, and both lists with
 * delete. Rendered in a finished sentence card (with `sentence`)
 * and on the home page (without — forms and lists only).
 */
function NameListsPanel({ sentence }: { sentence?: Sentence }) {
  const queryClient = useQueryClient();
  const lists = useQuery({
    queryKey: ["nameLists"],
    queryFn: () => api.getNameLists({}),
  });
  const [pairA, setPairA] = useState("");
  const [pairB, setPairB] = useState("");
  const [manualText, setManualText] = useState("");
  const [error, setError] = useState("");
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["nameLists"] });
    queryClient.invalidateQueries({ queryKey: ["session"] });
  };
  const addPair = useMutation({
    mutationFn: async (v: { a: string; b: string }) =>
      await api.addBlacklistPair(v),
    onSuccess: () => {
      setPairA("");
      setPairB("");
      setError("");
      invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const removePair = useMutation({
    mutationFn: async (id: number) =>
      await api.removeBlacklistPair({ id }),
    onSuccess: invalidate,
    onError: (e) => setError(e.message),
  });
  const addItem = useMutation({
    mutationFn: async (v: {
      text: string;
      kind?: "word" | "chunk";
      pos?: string;
      mean?: string;
      ph?: string;
    }) => await api.addWhitelistItem(v),
    onSuccess: () => {
      setManualText("");
      setError("");
      invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const removeItem = useMutation({
    mutationFn: async (key: string) =>
      await api.removeWhitelistItem({ key }),
    onSuccess: invalidate,
    onError: (e) => setError(e.message),
  });
  const data = lists.data;
  const whiteKeys = new Set((data?.whitelist ?? []).map((w) => w.key));
  const chips: Array<{
    key: string;
    label: string;
    kind: "word" | "chunk";
    text: string;
    pos?: string;
    mean?: string;
    ph?: string;
  }> = [];
  if (sentence) {
    const seen = new Set<string>();
    for (const q of sentence.vocabQuizzes) {
      const key = q.lemma.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({
        key,
        label: q.surface || q.lemma,
        kind: "word",
        text: q.lemma,
        pos: q.pos,
        mean: q.mean,
        ph: q.ph,
      });
    }
    for (const b of sentence.blanks) {
      const key = b.lemma.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({
        key,
        label: b.answer,
        kind: "word",
        text: b.lemma,
        pos: b.pos,
        mean: b.mean,
        ph: b.ph,
      });
    }
    for (const c of sentence.chunkQuizzes) {
      const key = c.text.trim().toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({
        key,
        label: c.text,
        kind: "chunk",
        text: c.text,
        mean: c.mean,
      });
    }
  }
  return (
    <section
      className="mt-4 rounded-xl p-4"
      style={{ background: "var(--sand)" }}
      aria-label="黑白名单"
    >
      <p className="text-sm font-bold">黑白名单</p>
      {sentence && chips.length > 0 && (
        <div className="mt-2">
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            把这句的词 / 语块加进白名单（以后出现就考）：
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {chips.map((chip) => {
              const added = whiteKeys.has(chip.key);
              return (
                <button
                  key={chip.key}
                  type="button"
                  disabled={added || addItem.isPending}
                  aria-label={`把 ${chip.label} 加进白名单`}
                  onClick={() =>
                    addItem.mutate({
                      text: chip.text,
                      kind: chip.kind,
                      pos: chip.pos,
                      mean: chip.mean,
                      ph: chip.ph,
                    })
                  }
                  className="rounded-full px-2.5 py-1 text-xs disabled:opacity-70"
                  style={{
                    background: "var(--surface)",
                    border: "1px solid var(--border)",
                    color: added ? "var(--good)" : "var(--text)",
                  }}
                >
                  {added ? "✓ " : "＋ "}
                  <span lang="en" style={{ fontFamily: SERIF }}>
                    {chip.label}
                  </span>
                  {chip.kind === "chunk" ? "（语块）" : ""}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          {...FIELDS.addWhitelistItem.text}
          value={manualText}
          onChange={(e) => setManualText(e.target.value)}
          placeholder="输入一个词或语块，加进白名单"
          aria-label="手动加进白名单的词或语块"
          className="min-w-44 flex-1 rounded-lg px-3 py-2 text-sm"
          style={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        />
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          disabled={addItem.isPending}
          onClick={() => {
            const t = manualText.trim();
            if (!t) {
              setError("先输入要加的词或语块。");
              return;
            }
            addItem.mutate({ text: t });
          }}
        >
          加进白名单
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span className="text-xs" style={{ color: "var(--dim)" }}>
          黑名单一对词（不要同题出现）：
        </span>
        <input
          {...FIELDS.addBlacklistPair.a}
          value={pairA}
          onChange={(e) => setPairA(e.target.value)}
          placeholder="词一，如 耐受"
          aria-label="黑名单第一个词"
          className="w-28 rounded-lg px-3 py-2 text-sm"
          style={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        />
        <input
          {...FIELDS.addBlacklistPair.b}
          value={pairB}
          onChange={(e) => setPairB(e.target.value)}
          placeholder="词二，如 忍受"
          aria-label="黑名单第二个词"
          className="w-28 rounded-lg px-3 py-2 text-sm"
          style={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        />
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
          disabled={addPair.isPending}
          onClick={() => {
            const a = pairA.trim();
            const b = pairB.trim();
            if (!a || !b) {
              setError("黑名单要一次填两个词。");
              return;
            }
            addPair.mutate({ a, b });
          }}
        >
          记下这一对
        </button>
      </div>
      {error && (
        <p className="mt-2 text-xs" style={{ color: "var(--bad)" }}>
          {error}
        </p>
      )}
      {data && data.blacklist.length > 0 && (
        <div className="mt-3">
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            黑名单（同题绝不同时出现）：
          </p>
          <ul className="mt-1 space-y-1">
            {data.blacklist.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span>
                  {p.a} / {p.b}
                </span>
                <button
                  type="button"
                  className="text-xs underline"
                  style={{ color: "var(--dim)" }}
                  aria-label={`删除黑名单 ${p.a} 和 ${p.b}`}
                  onClick={() => removePair.mutate(p.id)}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data && data.whitelist.length > 0 && (
        <div className="mt-3">
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            白名单（出现就考）：
          </p>
          <ul className="mt-1 space-y-1">
            {data.whitelist.map((w) => (
              <li
                key={w.key}
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span>
                  <span lang="en" style={{ fontFamily: SERIF }}>
                    {w.text}
                  </span>
                  {w.kind === "chunk" ? "（语块）" : ""}{" "}
                  <span style={{ color: "var(--dim)" }}>{w.mean}</span>
                </span>
                <button
                  type="button"
                  className="text-xs underline"
                  style={{ color: "var(--dim)" }}
                  aria-label={`把 ${w.text} 移出白名单`}
                  onClick={() => removeItem.mutate(w.key)}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * 纠错记录 panel (home): every recorded correction with its
 * sentence, an editable meaning （保存 = resubmit the correction;
 * the question itself regenerates lazily, in the background,
 * after that sentence is next submitted) and delete.
 */
function CorrectionsPanel() {
  const queryClient = useQueryClient();
  const corrections = useQuery({
    queryKey: ["corrections"],
    queryFn: () => api.getCorrections({}),
  });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["corrections"] });
    queryClient.invalidateQueries({ queryKey: ["session"] });
  };
  const save = useMutation({
    mutationFn: async (v: { sid: string; lemma: string; mean: string }) =>
      await api.submitCorrection(v),
    onSuccess: () => {
      setError("");
      invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: async (v: { sid: string; lemma: string }) =>
      await api.deleteCorrection(v),
    onSuccess: invalidate,
    onError: (e) => setError(e.message),
  });
  const rows = corrections.data?.corrections ?? [];
  if (corrections.isPending || rows.length === 0) return null;
  return (
    <section
      className="mt-4 rounded-2xl p-5"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      aria-label="纠错记录"
    >
      <p className="font-bold">纠错记录</p>
      {error && (
        <p className="mt-2 text-xs" style={{ color: "var(--bad)" }}>
          {error}
        </p>
      )}
      <ul className="mt-3 space-y-4">
        {rows.map((r) => {
          const draftKey = `${r.sid}\n${r.lemma}`;
          const draft = drafts[draftKey] ?? r.mean;
          return (
            <li key={draftKey}>
              <p
                className="text-sm"
                style={{ fontFamily: SERIF }}
                lang="en"
              >
                {r.en}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <span
                  className="text-sm font-bold"
                  style={{ fontFamily: SERIF }}
                  lang="en"
                >
                  {r.lemma}
                </span>
                <span className="text-sm" style={{ color: "var(--dim)" }}>
                  在这句里是
                </span>
                <input
                  {...FIELDS.submitCorrection.mean}
                  value={draft}
                  onChange={(e) =>
                    setDrafts((d) => ({ ...d, [draftKey]: e.target.value }))
                  }
                  aria-label={`${r.lemma} 的纠错意思`}
                  className="w-36 rounded-lg px-3 py-1.5 text-sm"
                  style={{
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                  }}
                />
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5 text-sm"
                  style={{
                    background: "var(--sand)",
                    border: "1px solid var(--border)",
                  }}
                  disabled={save.isPending || draft.trim() === r.mean}
                  onClick={() => {
                    const mean = draft.trim();
                    if (!mean) {
                      setError("纠错的意思不能为空。");
                      return;
                    }
                    save.mutate({ sid: r.sid, lemma: r.lemma, mean });
                  }}
                >
                  保存
                </button>
                <button
                  type="button"
                  className="text-xs underline"
                  style={{ color: "var(--dim)" }}
                  aria-label={`删除 ${r.lemma} 的纠错`}
                  onClick={() =>
                    remove.mutate({ sid: r.sid, lemma: r.lemma })
                  }
                >
                  删除
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The word popup: opens when a word in a FINISHED sentence is tapped.
 * Two jobs — ① show the word's Chinese meaning (the bank's own gloss
 * for bank words; for words outside the bank, the book HTML's bundled
 * dictionary, consulted locally like the original index.html did —
 * instant; only words that dictionary doesn't gloss go to a server
 * lookup in this sentence's context), ② ask whether to add the word
 * to the wrong-word book (or remove it, when it's already there).
 */
function WordMarkDialog({
  surface,
  lemmaHint,
  sentence,
  markedLemmas,
  resolvedEntries,
  wordNotes,
  onSaveWordNote,
  busy,
  error,
  onClose,
  onMark,
  onUnmark,
}: {
  surface: string;
  lemmaHint?: string;
  sentence: Sentence;
  markedLemmas: ReadonlySet<string>;
  resolvedEntries: ReadonlyMap<string, WordEntryInfo>;
  wordNotes: ReadonlyMap<string, string>;
  onSaveWordNote: (lemma: string, text: string) => Promise<void>;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  /** Optimistic mark: receives the locally resolved entry when there
   *  is one (null while the meaning is still being looked up) — the
   *  parent marks the word instantly and reconciles in the
   *  background, so this never waits on the server. */
  onMark: (entry: WordEntryInfo | null) => void;
  onUnmark: (lemma: string) => void;
}) {
  // The entry is often already on the client: the sentence's vocab list
  // (bank words and previously-marked custom words), its blanks, or an
  // entry resolved earlier this session. Only a word with no local
  // entry goes to the server lookup.
  const localEntry = useMemo<WordEntryInfo | null>(() => {
    const fromVocab = (w: VocabWordT): WordEntryInfo => ({
      lemma: w.lemma,
      pos: w.pos,
      mean: w.mean,
      ph: w.ph,
      custom: false,
      altSenses: w.altSenses,
    });
    if (lemmaHint) {
      const key = lemmaHint.trim().toLowerCase();
      const v = sentence.vocab.find(
        (w) => w.lemma.trim().toLowerCase() === key,
      );
      if (v) return fromVocab(v);
      const b = sentence.blanks.find(
        (x) => x.lemma.trim().toLowerCase() === key,
      );
      if (b) return { ...b, custom: false };
      const r = resolvedEntries.get(key);
      if (r) return r;
    }
    const surfaceKey = surface.trim().toLowerCase();
    const bySurface = sentence.vocab.find(
      (w) => w.surface.trim().toLowerCase() === surfaceKey,
    );
    if (bySurface) return fromVocab(bySurface);
    const cands = wordKeyCandidates(surface);
    const byCand = sentence.vocab.find((w) =>
      cands.includes(w.lemma.trim().toLowerCase()),
    );
    if (byCand) return fromVocab(byCand);
    for (const c of cands) {
      const r = resolvedEntries.get(c);
      if (r) return r;
    }
    // The book HTML's bundled dictionary, consulted locally exactly
    // like the original index.html did — instant, no server round
    // trip. Only words it doesn't gloss fall through to the server.
    if (lemmaHint) {
      const d = dictLookup(lemmaHint);
      if (d) return d;
    }
    return dictLookup(surface);
  }, [surface, lemmaHint, sentence, resolvedEntries]);

  // A bundled-dictionary hit without a Chinese gloss (phonetic/pos
  // only): the popup can still show the word and its phonetic right
  // away while the meaning is fetched.
  const dictPartial = useMemo(
    () => (localEntry ? null : dictEntryFor(surface)),
    [localEntry, surface],
  );

  const lookup = useQuery({
    queryKey: ["lookup", sentence.sid, surface],
    queryFn: () => api.lookupWord({ word: surface, sid: sentence.sid }),
    enabled: localEntry === null,
    // No automatic retries: a word the local tables don't cover goes
    // to a background in-context lookup that can take seconds, and
    // retrying it silently would leave the popup hanging on
    // 正在查意思… — a failure should surface so he can tap again.
    retry: false,
  });
  const looked: LookupData | undefined = lookup.data;
  const entry: WordEntryInfo | null =
    localEntry ??
    (looked
      ? {
          lemma: looked.lemma,
          pos: looked.pos,
          mean: looked.mean,
          ph: looked.ph,
          custom: looked.custom,
          fromDict: looked.fromDict,
          altSenses: looked.altSenses,
        }
      : null);

  const markedLemma: string | undefined = (() => {
    if (entry && markedLemmas.has(entry.lemma.trim().toLowerCase())) {
      return entry.lemma;
    }
    const hit = wordKeyCandidates(surface).find((k) => markedLemmas.has(k));
    if (hit) return hit;
    // The book may store another form of this word ("smaller" for a
    // tap on "small"): the form family decides, so the popup shows
    // the word as already in the book instead of offering to add a
    // second form of it.
    const tapKeys = new Set([
      surface.trim().toLowerCase(),
      ...wordKeyCandidates(surface),
      ...lemmaFamilyKeys(surface),
    ]);
    const famHit = [...markedLemmas].find((m) =>
      lemmaFamilyKeys(m).some((k) => tapKeys.has(k)),
    );
    if (famHit) return famHit;
    if (looked?.marked) return looked.lemma;
    return undefined;
  })();
  const isMarked = markedLemma !== undefined;
  // A phrase (held in, run away) is marked and quizzed as a whole —
  // the popup speaks of the 词组， never of its first word alone.
  const unit = /\s/.test((entry?.lemma ?? surface).trim()) ? "词组" : "词";
  // His own note on this word, if he wrote one — from the session's
  // note map, or from the server lookup for words resolved that way.
  const noteKey = entry?.lemma.trim().toLowerCase();
  const storedNote = noteKey
    ? (wordNotes.get(noteKey) ?? looked?.note ?? null)
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={`单词 ${surface}`}
    >
      <div
        className="absolute inset-0"
        style={{ background: "rgba(0,0,0,0.45)" }}
        onClick={onClose}
      />
      <div
        className="relative m-3 w-full max-w-md rounded-2xl p-5"
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
        }}
      >
        <p
          className="text-2xl font-bold"
          style={{ fontFamily: SERIF }}
          lang="en"
        >
          {entry?.lemma ?? dictPartial?.lemma ?? surface}
          {unit === "词组" && (
            <span
              className="ml-2 rounded-full px-2 py-0.5 align-middle text-xs font-medium"
              style={{
                background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                color: "var(--accent)",
                fontFamily: "inherit",
              }}
            >
              词组
            </span>
          )}
        </p>
        {(entry ?? dictPartial) &&
          (entry ?? dictPartial)?.lemma.trim().toLowerCase() !==
            surface.trim().toLowerCase() && (
            <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
              句中是 {surface}
            </p>
          )}
        {entry ? (
          <>
            {(entry.pos || entry.ph) && (
              <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                {entry.pos} {entry.ph}
              </p>
            )}
            <p className="mt-2 text-lg leading-relaxed">{entry.mean}</p>
            {entry.altSenses && entry.altSenses.length > 0 && (
              <p className="mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
                这个词在书里还有其他意思：
                {entry.altSenses
                  .map((a) => `${a.pos} ${a.mean}`)
                  .join("；")}
              </p>
            )}
            {entry.custom && entry.fromDict && (
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                这个词不在真经词库里，释义来自原书附带的词典。
              </p>
            )}
            {entry.custom && !entry.fromDict && (
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                这个词不在真经词库里，释义是按这句话现查的。
              </p>
            )}
          </>
        ) : lookup.isError ? (
          <p className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
            意思没查出来，关掉再点一次试试。
          </p>
        ) : (
          <>
            {dictPartial && (dictPartial.pos || dictPartial.ph) && (
              <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                {dictPartial.pos} {dictPartial.ph}
              </p>
            )}
            <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
              正在查意思…
            </p>
            <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
              这个词本地词典里没有现成释义，正在后台现查。不用等它——下面直接加入错词本就行，意思查到后会自动补上。
            </p>
          </>
        )}
        {entry && (
          <div className="mt-3">
            <NoteBlock
              note={storedNote}
              subject={unit}
              onSave={(text) => onSaveWordNote(entry.lemma, text)}
            />
          </div>
        )}
        {error && (
          <p className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
            {error}
          </p>
        )}
        <div className="mt-4 border-t pt-4" style={{ borderColor: "var(--border)" }}>
          {isMarked ? (
            <>
              <p className="text-sm" style={{ color: "var(--dim)" }}>
                这个{unit}已经在错词本里了，下次再出现在句子里，会用 6 选 1 考你它的意思。
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className="rounded-lg px-4 py-2"
                  style={{ background: "var(--sand)" }}
                  disabled={busy || !markedLemma}
                  onClick={() => markedLemma && onUnmark(markedLemma)}
                >
                  {busy ? "正在移除…" : "从错词本移除"}
                </button>
                <button
                  type="button"
                  className="rounded-lg px-4 py-2 font-medium"
                  style={{ background: "var(--accent)", color: "#fff" }}
                  onClick={onClose}
                >
                  关闭
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="font-medium">把这个{unit}加入错词本？</p>
              <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                加入后，下次它再出现在句子里，会用 6 选 1 考你它的意思。
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className="rounded-lg px-4 py-2 font-medium"
                  style={{ background: "var(--accent)", color: "#fff" }}
                  onClick={() => onMark(entry)}
                >
                  加入错词本
                </button>
                <button
                  type="button"
                  className="rounded-lg px-4 py-2"
                  style={{ background: "var(--sand)" }}
                  onClick={onClose}
                >
                  不用了
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** The mark/unmark toggle shown next to a word in the 本句生词 list. */
function MarkToggleButton({
  word,
  marked,
  onToggle,
}: {
  word: VocabWordT;
  marked: boolean;
  onToggle: (lemma: string) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={marked}
      aria-label={
        marked ? `取消标记 ${word.lemma}` : `把 ${word.lemma} 标记为不认识`
      }
      className="mt-1 rounded-full px-2.5 py-1 text-xs"
      style={{
        minHeight: "auto",
        background: marked
          ? "color-mix(in srgb, var(--bad) 14%, transparent)"
          : "var(--sand)",
        color: marked ? "var(--bad)" : "var(--dim)",
        border: `1px solid ${marked ? "var(--bad)" : "var(--border)"}`,
      }}
      onClick={() => onToggle(word.lemma)}
    >
      {marked ? "已标记 · 点此取消" : "标记为不认识"}
    </button>
  );
}

function SentenceCard({
  sentence,
  position,
  total,
  sessionKind,
  isLast,
  markedLemmas,
  onToggleMark,
  onWordTap,
  onPhraseSaved,
  onPhraseOptimistic,
  onPhraseRollback,
  wordNotes,
  onSaveWordNote,
  sentenceNotes,
  onSaveSentenceNote,
  onDone,
}: {
  sentence: Sentence;
  position: number;
  total: number;
  sessionKind: "new" | "review" | "custom";
  isLast: boolean;
  markedLemmas: ReadonlySet<string>;
  onToggleMark: (lemma: string, sid: string) => void;
  onWordTap: (info: WordTapInfo) => void;
  onPhraseSaved: (entry: WordEntryInfo, optimisticKey?: string) => void;
  onPhraseOptimistic: (key: string) => void;
  onPhraseRollback: (key: string, message: string) => void;
  wordNotes: ReadonlyMap<string, string>;
  onSaveWordNote: (lemma: string, text: string) => Promise<void>;
  sentenceNotes: ReadonlyMap<string, string>;
  onSaveSentenceNote: (sid: string, text: string) => Promise<void>;
  onDone: (r: SentenceResult) => void;
}) {
  const queryClient = useQueryClient();
  const segments = useMemo(() => segmentSentence(sentence), [sentence]);

  // Blanking follows the book exactly: every blank printed in the
  // index.html sentence is practised, and nothing else is blanked.
  const activeBlanks = useMemo<number[]>(
    () => sentence.blanks.map((_, i) => i),
    [sentence],
  );

  const [wrongPicks, setWrongPicks] = useState<Record<number, string[]>>({});
  const [tries, setTries] = useState<Record<number, number>>({});
  const [firstTyped, setFirstTyped] = useState<Record<number, string>>({});
  const [status, setStatus] = useState<
    Record<number, "right" | "wrong" | undefined>
  >({});
  const [revealed, setRevealed] = useState(false);
  const [hideMeanings, setHideMeanings] = useState(false);
  const [peeked, setPeeked] = useState<ReadonlySet<string>>(new Set());
  const [finalized, setFinalized] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const shownAtRef = useRef(Date.now());

  // Meaning quizzes for every non-blanked 真经 word in this sentence.
  const quizzes = useSentenceQuizzes(sentence, markedLemmas);
  const mq = useVocabPickState();

  // Chunk quizzes （语块）: the sentence's primary questions. A word
  // covered by a chunk has no word quiz (the server dropped it), so
  // nothing is asked twice.
  const chunkQuizzes = sentence.chunkQuizzes;
  const cq = useVocabPickState();

  // 选词： in the finished sentence, word taps toggle picks to
  // words to save as a phrase instead of opening the word popup.
  const ps = usePhraseSelection(sentence, {
    onSaved: onPhraseSaved,
    onOptimistic: onPhraseOptimistic,
    onRollback: onPhraseRollback,
  });
  const handleWordTap = (info: WordTapInfo) => {
    if (ps.mode) ps.tapWord(info);
    else onWordTap(info);
  };

  const record = useMutation({
    mutationFn: async (payload: {
      blanks: { blankIndex: number; typed: string; attempts: number }[];
      vocabBlanks: { lemma: string; typed: string; attempts: number }[];
      chunkBlanks: { text: string; typed: string; attempts: number }[];
      durationMs: number;
    }) => await api.recordSentenceResult({
      sid: sentence.sid,
      sessionKind,
      durationMs: payload.durationMs,
      blanks: payload.blanks,
      vocabBlanks:
        payload.vocabBlanks.length > 0 ? payload.vocabBlanks : undefined,
      chunkBlanks:
        payload.chunkBlanks.length > 0 ? payload.chunkBlanks : undefined,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["wrong"] });
      queryClient.invalidateQueries({ queryKey: ["stats"] });
    },
    onError: () => setSaveError(true),
  });

  const pendingResultRef = useRef<SentenceResult | null>(null);

  const finalize = (
    finalStatus: Record<number, "right" | "wrong" | undefined>,
    triesMap: Record<number, number>,
    firstMap: Record<number, string>,
    mqTries: Record<string, number>,
    mqFirst: Record<string, string>,
    cqTries: Record<string, number> = cq.tries,
    cqFirst: Record<string, string> = cq.firstPick,
  ) => {
    const durationMs = Date.now() - shownAtRef.current;
    const payloadBlanks = activeBlanks.map((bi) => ({
      blankIndex: bi,
      typed: firstMap[bi] ?? "",
      attempts: Math.max(triesMap[bi] ?? 0, 1),
    }));
    const payloadVocab = buildVocabPayload(quizzes, mqTries, mqFirst);
    const payloadChunk = buildChunkPayload(chunkQuizzes, cqTries, cqFirst);
    const firstTryCorrect =
      activeBlanks.filter((bi) => finalStatus[bi] === "right").length +
      quizzes.filter((q) => quizFirstTryRight(q, mqFirst)).length +
      chunkQuizzes.filter((q) => {
        const fp = cqFirst[q.key];
        return fp !== undefined && fp.trim() === q.mean.trim();
      }).length;
    setFinalized(true);
    record.mutate({
      blanks: payloadBlanks,
      vocabBlanks: payloadVocab,
      chunkBlanks: payloadChunk,
      durationMs,
    });
    pendingResultRef.current = {
      sid: sentence.sid,
      blanks: activeBlanks.length + quizzes.length + chunkQuizzes.length,
      firstTryCorrect,
      durationMs,
    };
  };

  /** Finalize only when every blank, every chunk quiz AND every
   *  vocab-word quiz is right. */
  const tryAutoFinalize = (
    nextStatus: Record<number, "right" | "wrong" | undefined>,
    nextTries: Record<number, number>,
    nextFirst: Record<number, string>,
    nextMqStatus: Record<string, "right" | "wrong" | undefined>,
    nextMqTries: Record<string, number>,
    nextMqFirst: Record<string, string>,
    nextCqStatus: Record<string, "right" | "wrong" | undefined> = cq.status,
    nextCqTries: Record<string, number> = cq.tries,
    nextCqFirst: Record<string, string> = cq.firstPick,
  ) => {
    const blanksDone = activeBlanks.every((x) => nextStatus[x] === "right");
    const quizzesDone = quizzes.every(
      (q) => nextMqStatus[quizKey(q)] === "right",
    );
    const chunksDone = chunkQuizzes.every(
      (q) => nextCqStatus[q.key] === "right",
    );
    if (blanksDone && quizzesDone && chunksDone) {
      finalize(
        nextStatus,
        nextTries,
        nextFirst,
        nextMqTries,
        nextMqFirst,
        nextCqTries,
        nextCqFirst,
      );
    }
  };

  const tapOption = (bi: number, option: string) => {
    if (finalized || status[bi] === "right") return;
    if ((wrongPicks[bi] ?? []).includes(option)) return;
    const blank = sentence.blanks[bi] as Blank;
    const nextTries = { ...tries, [bi]: (tries[bi] ?? 0) + 1 };
    const nextFirst = { ...firstTyped };
    if (nextFirst[bi] === undefined) nextFirst[bi] = option;
    const isRight =
      option.trim().toLowerCase() === blank.answer.trim().toLowerCase();
    const nextStatus = {
      ...status,
      [bi]: isRight ? ("right" as const) : ("wrong" as const),
    };
    setTries(nextTries);
    setFirstTyped(nextFirst);
    setStatus(nextStatus);
    if (!isRight) {
      setWrongPicks((prev) => ({
        ...prev,
        [bi]: [...(prev[bi] ?? []), option],
      }));
      return;
    }
    tryAutoFinalize(
      nextStatus,
      nextTries,
      nextFirst,
      mq.status,
      mq.tries,
      mq.firstPick,
    );
  };

  const tapVocabOption = (q: VocabQuiz, text: string) => {
    if (finalized) return;
    const key = quizKey(q);
    if (mq.status[key] === "right") return;
    if ((mq.wrongPicks[key] ?? []).includes(text)) return;
    const nextTries = { ...mq.tries, [key]: (mq.tries[key] ?? 0) + 1 };
    const nextFirst = { ...mq.firstPick };
    if (nextFirst[key] === undefined) nextFirst[key] = text;
    const isRight = text.trim() === q.mean.trim();
    const nextStatus = {
      ...mq.status,
      [key]: isRight ? ("right" as const) : ("wrong" as const),
    };
    mq.setTries(nextTries);
    mq.setFirstPick(nextFirst);
    mq.setStatus(nextStatus);
    if (!isRight) {
      mq.setWrongPicks((prev) => ({
        ...prev,
        [key]: [...(prev[key] ?? []), text],
      }));
      return;
    }
    tryAutoFinalize(status, tries, firstTyped, nextStatus, nextTries, nextFirst);
  };

  const tapChunkOption = (q: ChunkQuiz, text: string) => {
    if (finalized) return;
    const key = q.key;
    if (cq.status[key] === "right") return;
    if ((cq.wrongPicks[key] ?? []).includes(text)) return;
    const nextTries = { ...cq.tries, [key]: (cq.tries[key] ?? 0) + 1 };
    const nextFirst = { ...cq.firstPick };
    if (nextFirst[key] === undefined) nextFirst[key] = text;
    const isRight = text.trim() === q.mean.trim();
    const nextStatus = {
      ...cq.status,
      [key]: isRight ? ("right" as const) : ("wrong" as const),
    };
    cq.setTries(nextTries);
    cq.setFirstPick(nextFirst);
    cq.setStatus(nextStatus);
    if (!isRight) {
      cq.setWrongPicks((prev) => ({
        ...prev,
        [key]: [...(prev[key] ?? []), text],
      }));
      return;
    }
    tryAutoFinalize(
      status,
      tries,
      firstTyped,
      mq.status,
      mq.tries,
      mq.firstPick,
      nextStatus,
      nextTries,
      nextFirst,
    );
  };

  const revealAnswers = () => {
    if (finalized) return;
    setRevealed(true);
    finalize(status, tries, firstTyped, mq.tries, mq.firstPick);
  };

  const resetSentence = () => {
    setWrongPicks({});
    setTries({});
    setFirstTyped({});
    setStatus({});
    mq.setWrongPicks({});
    mq.setTries({});
    mq.setFirstPick({});
    mq.setStatus({});
    cq.setWrongPicks({});
    cq.setTries({});
    cq.setFirstPick({});
    cq.setStatus({});
    setRevealed(false);
    shownAtRef.current = Date.now();
  };

  const goNext = () => {
    const r = pendingResultRef.current;
    if (r) onDone(r);
  };

  // A blank counts as missed when its first tap wasn't the answer (or it
  // was never tapped before revealing) — the same first-try rule the
  // server uses for the review schedule and the wrong-word book.
  const firstTryWrong = (bi: number) =>
    (firstTyped[bi] ?? "").trim().toLowerCase() !==
    (sentence.blanks[bi] as Blank).answer.trim().toLowerCase();
  const feedbackBlanks = finalized
    ? activeBlanks.filter((bi) => firstTryWrong(bi))
    : [];

  // Once the sentence is finished, mark the other 真经 words that appear
  // in it (not blanked — they were just quizzed above; the in-place
  // marks are for review). Only words that actually had a quiz get a
  // mark — a basic word filtered out of the quizzes (understand) is
  // not marked as a test point here either; it stays tappable like
  // every other word. Spans come from the server's vocab match; any
  // span overlapping a blank's own span is dropped so a mark never
  // sits on top of a filled blank.
  const markSpans = useMemo<MarkSpan[]>(() => {
    if (!finalized) return [];
    const blankSpans = segments
      .filter((s) => s.spanStart !== undefined && s.spanEnd !== undefined)
      .map((s) => ({ start: s.spanStart as number, end: s.spanEnd as number }));
    const quizKeys = new Set(
      quizzes.map((q) => q.lemma.trim().toLowerCase()),
    );
    const quizByLemma = new Map(
      quizzes.map((q) => [q.lemma.trim().toLowerCase(), q] as const),
    );
    return sentence.vocab
      .filter((w) => !w.blanked && w.at >= 0 && w.surface.length > 0)
      .filter((w) => quizKeys.has(w.lemma.trim().toLowerCase()))
      .map((w) => {
        const q = quizByLemma.get(w.lemma.trim().toLowerCase());
        return {
          start: w.at,
          end: w.at + w.surface.length,
          lemma: w.lemma,
          // Green when the word's first try was right, red only for
          // a real miss — the same rule the blank targets follow.
          wrong: q ? !quizFirstTryRight(q, mq.firstPick) : false,
        };
      })
      .filter(
        (span) =>
          !blankSpans.some((b) => span.start < b.end && b.start < span.end),
      )
      .sort((a, b) => a.start - b.start);
  }, [finalized, segments, sentence, markedLemmas, quizzes, mq.firstPick]);

  // While answering, the quizzed in-sentence words are highlighted in
  // place with the same treatment the target words get — the learner
  // must be able to SEE which words in the sentence are being asked.
  const quizSpans = useMemo(
    () => buildQuizSpans(sentence, segments, quizzes),
    [sentence, segments, quizzes],
  );

  // ALL still-open questions of this sentence in ONE ordered list —
  // chunk quizzes, blank options and vocab quizzes mixed by the
  // stored items order when it covers them all, else by sentence
  // position (the same order). Never grouped by kind.
  const fillOrderIndex = new Map(
    (sentence.itemOrder ?? []).map((k, i) => [k, i] as const),
  );
  const fillItems: Array<{
    pos: number;
    order: number;
    seq: number;
    node: ReactNode;
  }> = [];
  if (!finalized) {
    chunkQuizzes
      .filter((q) => cq.status[q.key] !== "right")
      .forEach((q, ci) => {
        fillItems.push({
          pos: q.at,
          order: fillOrderIndex.get(q.key) ?? Number.MAX_SAFE_INTEGER,
          seq: ci,
          node: (
            <ChunkQuizItem
              key={`fc-${q.key}`}
              q={q}
              state={cq}
              onPick={tapChunkOption}
            />
          ),
        });
      });
    activeBlanks
      .filter((bi) => status[bi] !== "right")
      .forEach((bi) => {
        const blank = sentence.blanks[bi] as Blank;
        const options = sentence.choices[bi] ?? [
          {
            text: blank.answer,
            lemma: blank.lemma,
            pos: blank.pos,
            mean: blank.mean,
            ph: blank.ph,
          },
        ];
        const order = activeBlanks.indexOf(bi);
        const seg = segments.find((s) => s.blankIndex === bi);
        let pos = seg?.spanStart;
        if (pos === undefined) {
          const at = findSurfaceOffset(sentence.en, blank.answer);
          pos = at >= 0 ? at : Number.MAX_SAFE_INTEGER;
        }
        fillItems.push({
          pos,
          order: fillOrderIndex.get(`b:${bi}`) ?? Number.MAX_SAFE_INTEGER,
          seq: 100 + bi,
          node: (
            <div key={`fb-${bi}`}>
              <p className="mb-1.5 text-sm" style={{ color: "var(--dim)" }}>
                {activeBlanks.length > 1
                  ? `第 ${order + 1} 空，选一个词`
                  : "选一个词填空"}
                {status[bi] === "wrong" && (
                  <span style={{ color: "var(--bad)" }}> · 不对，再想想</span>
                )}
              </p>
              <div className="grid grid-cols-2 gap-2">
                {options.map((opt) => {
                  const optText = opt.text;
                  const isWrongPick = (wrongPicks[bi] ?? []).includes(optText);
                  return (
                    <button
                      key={optText}
                      type="button"
                      disabled={isWrongPick}
                      aria-label={`第 ${order + 1} 空选项 ${optText}`}
                      onClick={() => tapOption(bi, optText)}
                      className="rounded-lg px-3 py-2.5 text-left disabled:opacity-60"
                      style={{
                        fontFamily: SERIF,
                        background: isWrongPick
                          ? "color-mix(in srgb, var(--bad) 12%, transparent)"
                          : "var(--sand)",
                        border: `2px solid ${isWrongPick ? "var(--bad)" : "var(--border)"}`,
                        color: isWrongPick ? "var(--dim)" : "var(--text)",
                        textDecoration: isWrongPick
                          ? "line-through"
                          : undefined,
                      }}
                    >
                      {optText}
                    </button>
                  );
                })}
              </div>
            </div>
          ),
        });
      });
    quizzes
      .filter((q) => mq.status[quizKey(q)] !== "right")
      .forEach((q, qi) => {
        const span = quizSpans.find(
          (s) => s.lemma.trim().toLowerCase() === quizKey(q),
        );
        let pos = span?.start;
        if (pos === undefined) {
          const at = findSurfaceOffset(sentence.en, q.surface);
          pos = at >= 0 ? at : Number.MAX_SAFE_INTEGER;
        }
        fillItems.push({
          pos,
          order:
            fillOrderIndex.get(`v:${quizKey(q)}`) ??
            Number.MAX_SAFE_INTEGER,
          seq: 200 + qi,
          node: (
            <VocabQuizItem
              key={`fv-${quizKey(q)}`}
              q={q}
              state={mq}
              markedLemmas={markedLemmas}
              onPick={tapVocabOption}
              sid={sentence.sid}
              correctedMean={
                sentence.corrections[q.lemma.trim().toLowerCase()]
              }
            />
          ),
        });
      });
    const allOrdered =
      fillItems.length > 0 &&
      fillItems.every((it) => it.order !== Number.MAX_SAFE_INTEGER);
    fillItems.sort((a, b) =>
      allOrdered
        ? a.order - b.order || a.seq - b.seq
        : a.pos - b.pos || a.seq - b.seq,
    );
  }

  return (
    <article
      className="rounded-2xl p-5"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
    >
      {/* While answering, the top of the card carries NO hints at all:
          no chapter/subset line, no title in either language, no Chinese
          translation and no peek control — only the position counter.
          All of it appears once the sentence is finished. */}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        {finalized ? (
          <p className="text-sm" style={{ color: "var(--dim)" }}>
            {sentence.chapterTitle} · {sentence.subsetTitle}
            {sentence.genre ? ` · ${sentence.genre}` : ""}
          </p>
        ) : (
          <span />
        )}
        <p className="text-sm tabular-nums" style={{ color: "var(--dim)" }}>
          {position} / {total}
        </p>
      </div>
      {finalized && (sentence.titleCn || sentence.titleEn) && (
        <h3 className="mt-1 text-lg font-bold">
          {sentence.titleCn}
          {sentence.titleEn && (
            <span
              className={sentence.titleCn ? "ml-2 text-base font-normal" : "text-base font-normal"}
              style={{ fontFamily: SERIF, color: "var(--dim)" }}
            >
              {sentence.titleEn}
            </span>
          )}
        </h3>
      )}

      {finalized && sentence.cn ? (
        <p className="mt-3 leading-relaxed" style={{ color: "var(--dim)" }}>
          {sentence.cn}
        </p>
      ) : null}

      <p
        className="mt-2 text-lg leading-loose"
        style={{ fontFamily: SERIF }}
        lang="en"
      >
        {segments.map((seg, i) => {
          if (seg.blankIndex === undefined) {
            return (
              <span key={i}>
                {finalized
                  ? renderClickableText(
                      seg.text ?? "",
                      seg.start ?? 0,
                      mergePhraseSpans(markSpans, ps.savedSpans),
                      handleWordTap,
                      `seg${i}`,
                      ps.selectedStarts,
                    )
                  : renderQuizzedText(
                      seg.text ?? "",
                      seg.start ?? 0,
                      quizSpans,
                      mq.status,
                      `qseg${i}`,
                      chunkQuizzes.map((q) => ({
                        start: q.at,
                        end: q.at + q.text.length,
                        key: q.key,
                      })),
                      cq.status,
                    )}
              </span>
            );
          }
          const bi = seg.blankIndex;
          const blank = sentence.blanks[bi] as Blank;
          const st = status[bi];
          const filled = st === "right" || revealed;
          const blankSelected =
            seg.spanStart !== undefined &&
            !!ps.selectedStarts &&
            ps.selectedStarts.has(seg.spanStart);
          return (
            <span key={i} className="mx-0.5 inline-flex flex-col align-middle">
              <span
                role={finalized && filled ? "button" : undefined}
                tabIndex={finalized && filled ? 0 : undefined}
                aria-label={
                  finalized && filled
                    ? `单词 ${blank.answer}：点开看意思，可加入错词本`
                    : `第 ${activeBlanks.indexOf(bi) + 1} 个空${filled ? `：${blank.answer}` : ""}`
                }
                onClick={
                  finalized && filled
                    ? () =>
                        handleWordTap({
                          surface: blank.answer,
                          lemma: blank.lemma,
                          at: seg.spanStart,
                        })
                    : undefined
                }
                onKeyDown={
                  finalized && filled
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleWordTap({
                            surface: blank.answer,
                            lemma: blank.lemma,
                            at: seg.spanStart,
                          });
                        }
                      }
                    : undefined
                }
                className="rounded-md px-1.5 py-0.5 text-center"
                style={{
                  // Fixed width for every blank: the box must not leak
                  // the answer's length (no hints of any kind).
                  minWidth: "7ch",
                  fontFamily: SERIF,
                  cursor: finalized && filled ? "pointer" : undefined,
                  background:
                    st === "right"
                      ? "color-mix(in srgb, var(--good) 15%, transparent)"
                      : st === "wrong"
                        ? "color-mix(in srgb, var(--bad) 12%, transparent)"
                        : "var(--sand)",
                  border: `2px solid ${
                    st === "right"
                      ? "var(--good)"
                      : st === "wrong"
                        ? "var(--bad)"
                        : "var(--border)"
                  }`,
                  color:
                    st === "right"
                      ? "var(--good)"
                      : revealed
                        ? "var(--bad)"
                        : "var(--text)",
                  outline: blankSelected
                    ? "2px solid var(--accent)"
                    : undefined,
                  outlineOffset: blankSelected ? "1px" : undefined,
                }}
              >
                {filled ? blank.answer : " "}
              </span>
            </span>
          );
        })}
      </p>

      {finalized && (
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {markSpans.length > 0
            ? "句中标出的也是真经词，刚才都考过意思了。点句中任何单词，看它的意思，还能把它加入错词本；词组点其中任何一个词，按整个词组算。"
            : "点句中任何单词，看它的意思，还能把它加入错词本。"}
        </p>
      )}
      {finalized && <PhraseSelectBar ps={ps} />}

      {/* Every still-open question in ONE list, in items /
          sentence order — chunk quizzes, blank options and vocab
          quizzes mixed, never grouped by kind. */}
      {!finalized && fillItems.length > 0 && (
        <div className="mt-4 space-y-4">
          {fillItems.map((it) => it.node)}
        </div>
      )}

      {/* Chunk feedback for first-pick misses, after finishing */}
      {finalized && (
        <ChunkFeedback quizzes={chunkQuizzes} firstPick={cq.firstPick} />
      )}

      {/* Vocab-word feedback for first-pick misses, after finishing */}
      {finalized && (
        <VocabFeedback
          quizzes={quizzes}
          firstPick={mq.firstPick}
          markedLemmas={markedLemmas}
        />
      )}

      {/* The sentence's chunks with their whole meanings */}
      {finalized && <ChunkList chunks={chunkQuizzes} />}

      {/* Feedback for first-try-wrong / revealed blanks, after finishing */}
      {feedbackBlanks.length > 0 && (
        <div
          className="mt-3 space-y-2 rounded-xl px-4 py-3"
          style={{ background: "var(--sand)" }}
        >
          {feedbackBlanks.map((bi) => {
            const blank = sentence.blanks[bi] as Blank;
            const picked = (firstTyped[bi] ?? "").trim();
            return (
              <p key={bi} className="text-sm leading-relaxed">
                <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
                  {blank.answer}
                </span>{" "}
                <span style={{ color: "var(--dim)" }}>
                  {blank.pos} {blank.ph}
                </span>{" "}
                {blank.mean}
                {picked ? (
                  <span style={{ color: "var(--bad)" }}>
                    {" "}
                    —— 你先选了 {picked}。
                  </span>
                ) : (
                  <span style={{ color: "var(--dim)" }}>（看了答案）</span>
                )}
              </p>
            );
          })}
        </div>
      )}

      {/* 选项释义： after finishing, show what all 4 options mean — they are
          also 真经考点词, recognition only. Hidden while answering so no
          Chinese leaks. */}
      {finalized && sentence.choices.length > 0 && (
        <section
          className="mt-3 rounded-xl px-4 py-3"
          style={{ border: "1px solid var(--border)" }}
          aria-label="选项释义"
        >
          <p className="font-bold">
            选项释义
            <span
              className="ml-2 text-sm font-normal"
              style={{ color: "var(--dim)" }}
            >
              4 个选项都是考点词，顺便认一认
            </span>
          </p>
          <div className="mt-3 space-y-4">
            {activeBlanks.map((bi) => {
              const blank = sentence.blanks[bi] as Blank;
              const opts = sentence.choices[bi] ?? [];
              if (opts.length === 0) return null;
              const order = activeBlanks.indexOf(bi);
              const firstPick = (firstTyped[bi] ?? "").trim().toLowerCase();
              return (
                <div key={bi}>
                  {activeBlanks.length > 1 && (
                    <p
                      className="mb-1.5 text-sm font-medium"
                      style={{ color: "var(--dim)" }}
                    >
                      第 {order + 1} 空
                    </p>
                  )}
                  <div className="grid gap-2 sm:grid-cols-2">
                    {opts.map((opt) => {
                      const isAnswer =
                        opt.text.trim().toLowerCase() ===
                        blank.answer.trim().toLowerCase();
                      const isFirstWrongPick =
                        firstPick === opt.text.trim().toLowerCase() &&
                        !isAnswer;
                      const wasWrongTapped = (wrongPicks[bi] ?? []).some(
                        (w) => w.trim().toLowerCase() === opt.text.trim().toLowerCase(),
                      );
                      return (
                        <div
                          key={opt.text}
                          className="rounded-lg px-3 py-2"
                          style={{
                            background: isAnswer
                              ? "color-mix(in srgb, var(--good) 10%, transparent)"
                              : "var(--sand)",
                            border: `1px solid ${isAnswer ? "var(--good)" : "var(--border)"}`,
                          }}
                        >
                          <p className="leading-snug">
                            <span
                              className="font-bold"
                              style={{ fontFamily: SERIF }}
                              lang="en"
                            >
                              {opt.text}
                            </span>{" "}
                            <span
                              className="text-sm"
                              style={{ color: "var(--dim)" }}
                            >
                              {opt.pos} {opt.ph}
                            </span>
                            {isAnswer && (
                              <span
                                className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs font-medium"
                                style={{
                                  background:
                                    "color-mix(in srgb, var(--good) 16%, transparent)",
                                  color: "var(--good)",
                                }}
                              >
                                正确答案
                              </span>
                            )}
                            {(isFirstWrongPick || wasWrongTapped) && (
                              <span
                                className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                                style={{
                                  background:
                                    "color-mix(in srgb, var(--bad) 12%, transparent)",
                                  color: "var(--bad)",
                                }}
                              >
                                你选过
                              </span>
                            )}
                          </p>
                          <p className="mt-0.5 text-sm leading-snug">
                            {opt.mean}
                            {opt.lemma &&
                              opt.lemma.trim().toLowerCase() !==
                                opt.text.trim().toLowerCase() && (
                                <span style={{ color: "var(--dim)" }}>
                                  {" "}
                                  （原形 {opt.lemma}）
                                </span>
                              )}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 本句生词： every 真经 word in this sentence, recognition only */}
      {finalized && sentence.vocab.length > 0 && (
        <section
          className="mt-3 rounded-xl px-4 py-3"
          style={{ border: "1px solid var(--border)" }}
          aria-label="本句生词"
        >
          <div className="flex items-center justify-between gap-3">
            <p className="font-bold">
              本句生词
              <span
                className="ml-2 text-sm font-normal"
                style={{ color: "var(--dim)" }}
              >
                {sentence.vocab.length} 个 · 看英文想中文
              </span>
            </p>
            <button
              type="button"
              className="shrink-0 rounded-full px-3 py-1.5 text-sm"
              style={{ background: "var(--sand)" }}
              aria-pressed={hideMeanings}
              onClick={() => {
                setHideMeanings((h) => !h);
                setPeeked(new Set());
              }}
            >
              {hideMeanings ? "显示释义" : "遮住释义自测"}
            </button>
          </div>
          <div className="mt-2 grid gap-x-5 gap-y-2.5 sm:grid-cols-2">
            {sentence.vocab.map((w) => {
              const hidden = hideMeanings && !peeked.has(w.lemma);
              const isMarked = markedLemmas.has(
                w.lemma.trim().toLowerCase(),
              );
              return (
                <div key={w.lemma}>
                  <p className="leading-snug">
                    <span
                      className="font-bold"
                      style={{ fontFamily: SERIF }}
                      lang="en"
                    >
                      {w.lemma}
                    </span>{" "}
                    <span className="text-sm" style={{ color: "var(--dim)" }}>
                      {w.pos} {w.ph}
                    </span>
                    {w.blanked ? (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{
                          background:
                            "color-mix(in srgb, var(--accent) 12%, transparent)",
                          color: "var(--accent)",
                        }}
                      >
                        填空词
                      </span>
                    ) : (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{
                          background: "var(--sand)",
                          color: "var(--dim)",
                        }}
                      >
                        {/\s/.test(w.lemma.trim()) ? "词组" : "句中词"}
                      </span>
                    )}
                    {!w.blanked && isMarked && (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{
                          background:
                            "color-mix(in srgb, var(--bad) 12%, transparent)",
                          color: "var(--bad)",
                        }}
                      >
                        已标记
                      </span>
                    )}
                  </p>
                  {hidden ? (
                    <button
                      type="button"
                      className="text-left text-sm"
                      style={{ color: "var(--dim)", minHeight: "auto" }}
                      aria-label={`看 ${w.lemma} 的释义`}
                      onClick={() =>
                        setPeeked((prev) => new Set(prev).add(w.lemma))
                      }
                    >
                      想好了？点这里看释义
                    </button>
                  ) : (
                    <p className="text-sm leading-snug">{w.mean}</p>
                  )}
                  {!hidden && w.altSenses.length > 0 && (
                    <p
                      className="text-xs leading-snug"
                      style={{ color: "var(--dim)" }}
                    >
                      另有{" "}
                      {w.altSenses
                        .map((a) => `${a.pos} ${a.mean}`)
                        .join("；")}
                    </p>
                  )}
                  {!hidden && (
                    <NoteBlock
                      note={wordNotes.get(w.lemma.trim().toLowerCase()) ?? null}
                      subject={/\s/.test(w.lemma.trim()) ? "词组" : "词"}
                      onSave={(text) => onSaveWordNote(w.lemma, text)}
                    />
                  )}
                  {!w.blanked && (
                    <MarkToggleButton
                      word={w}
                      marked={isMarked}
                      onToggle={(lemma) => onToggleMark(lemma, sentence.sid)}
                    />
                  )}
                  {!hidden && (
                    <CorrectionControl
                      sid={sentence.sid}
                      lemma={w.lemma}
                      word={w.surface || w.lemma}
                      currentMean={w.mean}
                      correctedMean={
                        sentence.corrections[
                          w.lemma.trim().toLowerCase()
                        ]
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {finalized && (
        <div className="mt-3 flex items-start gap-3">
          <span
            className="shrink-0 pt-1 text-sm font-medium"
            style={{ color: "var(--dim)" }}
          >
            这句的笔记
          </span>
          <div className="min-w-0 flex-1">
            <NoteBlock
              note={sentenceNotes.get(sentence.sid) ?? null}
              subject="这句"
              onSave={(text) => onSaveSentenceNote(sentence.sid, text)}
            />
          </div>
        </div>
      )}
      {finalized && <NameListsPanel sentence={sentence} />}

      {saveError && (
        <p className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
          这句的记录没存上，网络恢复后再点一次「下一句」前先别离开。
        </p>
      )}

      {/* Controls */}
      <div className="mt-4 flex flex-wrap gap-2">
        {!finalized ? (
          <>
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              onClick={revealAnswers}
            >
              答案
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              onClick={resetSentence}
            >
              重做
            </button>
          </>
        ) : (
          <button
            type="button"
            className="rounded-lg px-4 py-2 font-medium"
            style={{ background: "var(--accent)", color: "#fff" }}
            onClick={goNext}
          >
            {isLast ? "完成本组" : "下一句"}
          </button>
        )}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// One sentence, NOT blanked — pick each word's meaning, 6 options （看句认词）
// The sentence stays whole; the book's blank words are marked in place.
// EVERY 真经 word in the sentence is asked: each blank word and each
// other 真经 word that appears gets a 6-way multiple choice of Chinese
// meanings (its own + 5 distractor meanings of other 真经 words, built
// server side). The first tap per word is the recorded first try — the
// same rule as fill mode — so a wrong first pick enters the wrong-word
// book (with the picked meaning kept as the "typed" text) and the
// sentence follows the same review ladder. No self-judging anywhere.
// No Chinese sentence content before finishing, same no-hints rule.
// ---------------------------------------------------------------------------

function RecallSentenceCard({
  sentence,
  position,
  total,
  sessionKind,
  isLast,
  markedLemmas,
  onToggleMark,
  onWordTap,
  onPhraseSaved,
  onPhraseOptimistic,
  onPhraseRollback,
  wordNotes,
  onSaveWordNote,
  sentenceNotes,
  onSaveSentenceNote,
  onDone,
}: {
  sentence: Sentence;
  position: number;
  total: number;
  sessionKind: "new" | "review" | "custom";
  isLast: boolean;
  markedLemmas: ReadonlySet<string>;
  onToggleMark: (lemma: string, sid: string) => void;
  onWordTap: (info: WordTapInfo) => void;
  onPhraseSaved: (entry: WordEntryInfo, optimisticKey?: string) => void;
  onPhraseOptimistic: (key: string) => void;
  onPhraseRollback: (key: string, message: string) => void;
  wordNotes: ReadonlyMap<string, string>;
  onSaveWordNote: (lemma: string, text: string) => Promise<void>;
  sentenceNotes: ReadonlyMap<string, string>;
  onSaveSentenceNote: (sid: string, text: string) => Promise<void>;
  onDone: (r: SentenceResult) => void;
}) {
  const queryClient = useQueryClient();
  const segments = useMemo(() => segmentSentence(sentence), [sentence]);
  // 认词答题方式（2026-12-04 改版）: every question is answered by
  // SELECTING one of its six cards — nothing is judged while
  // selecting, and changing a selection is free. One 提交本句 tap
  // judges the whole sentence at once; the card standing selected
  // at submit is the recorded first pick （提交时选的那张算首选）.
  // Selections are option indexes: blank questions keyed by the
  // asked blank index, 句中词 quizzes keyed by quiz lemma.
  const [blankSel, setBlankSel] = useState<Record<number, number>>({});
  const [quizSel, setQuizSel] = useState<Record<string, number>>({});
  // Chunk selections, keyed by the chunk quiz's key — chunks are
  // the sentence's FIRST questions, ahead of every word question.
  const [chunkSel, setChunkSel] = useState<Record<string, number>>({});
  // 答完自动折叠： a question with a standing selection folds into a
  // one-line summary (the word + the picked card) instead of keeping
  // its six cards on screen, so a long sentence stays short on the
  // phone. Tapping the summary re-opens the question (its key lands
  // in openAnswered); picking a card there — or tapping 收起 — folds
  // it again. Folding never touches the selections themselves:
  // 提交本句 still scores whatever card stands selected.
  const [openAnswered, setOpenAnswered] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const foldQuestion = (key: string) =>
    setOpenAnswered((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  const unfoldQuestion = (key: string) =>
    setOpenAnswered((prev) => new Set(prev).add(key));
  // The judged outcome, filled in at submit: per question, whether
  // the submitted card was right, plus the picked card's display
  // label ("adj. 可能的") for the feedback lines and the record.
  const [blankRight, setBlankRight] = useState<Record<number, boolean>>({});
  const [blankPickLabel, setBlankPickLabel] = useState<
    Record<number, string>
  >({});
  const [quizRight, setQuizRight] = useState<Record<string, boolean>>({});
  const [quizPickLabel, setQuizPickLabel] = useState<Record<string, string>>(
    {},
  );
  const [chunkRight, setChunkRight] = useState<Record<string, boolean>>({});
  const [chunkPickLabel, setChunkPickLabel] = useState<
    Record<string, string>
  >({});
  const [finalized, setFinalized] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [hideMeanings, setHideMeanings] = useState(false);
  const [peeked, setPeeked] = useState<ReadonlySet<string>>(new Set());
  const shownAtRef = useRef(Date.now());
  const pendingResultRef = useRef<SentenceResult | null>(null);

  // Meaning quizzes for every non-blanked 真经 word, same as fill mode.
  const quizzes = useSentenceQuizzes(sentence, markedLemmas, "recall");

  // 选词： in the finished sentence, word taps toggle picks to
  // words to save as a phrase instead of opening the word popup.
  const ps = usePhraseSelection(sentence, {
    onSaved: onPhraseSaved,
    onOptimistic: onPhraseOptimistic,
    onRollback: onPhraseRollback,
  });
  const handleWordTap = (info: WordTapInfo) => {
    if (ps.mode) ps.tapWord(info);
    else onWordTap(info);
  };

  const record = useMutation({
    mutationFn: async (payload: {
      blanks: { blankIndex: number; typed: string; attempts: number }[];
      vocabBlanks: { lemma: string; typed: string; attempts: number }[];
      chunkBlanks: { text: string; typed: string; attempts: number }[];
      durationMs: number;
    }) =>
      await api.recordSentenceResult({
        sid: sentence.sid,
        sessionKind,
        durationMs: payload.durationMs,
        blanks: payload.blanks,
        vocabBlanks:
          payload.vocabBlanks.length > 0 ? payload.vocabBlanks : undefined,
        chunkBlanks:
          payload.chunkBlanks.length > 0 ? payload.chunkBlanks : undefined,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["wrong"] });
      queryClient.invalidateQueries({ queryKey: ["stats"] });
    },
    onError: () => setSaveError(true),
  });

  // 认词去重上限： blanks the server says not to ask again (this
  // lemma + this meaning already answered correctly on first try 3
  // times — the first correct answer plus the 2 allowed repeats).
  // They are not counted, not auto-finalize blockers, and never sent
  // to recordSentenceResult; the word simply stays in the sentence,
  // and tapping it after finishing still opens its meaning as usual.
  const skipSet = useMemo(
    () => new Set(sentence.recallSkipBlanks ?? []),
    [sentence],
  );

  // Judged only at submit: was the card standing selected for this
  // blank's question the correct one? (blankRight is keyed by the
  // asked index — see questionOfMap for peer blanks.)
  const firstTryRight = (bi: number) => blankRight[bi] === true;
  // The book sometimes blanks the SAME word several times in one
  // sentence (upgrade three times in a single line). Its meaning is
  // asked ONCE — the first occurrence carries the question — and a
  // pick there is mirrored onto every other occurrence of the same
  // lemma, so the recorded result still covers every blank while the
  // learner never answers the identical question three times.
  const blankPeers = useMemo(() => {
    const byLemma = new Map<string, number[]>();
    sentence.blanks.forEach((b, i) => {
      const key = b.lemma.trim().toLowerCase();
      const list = byLemma.get(key) ?? [];
      list.push(i);
      byLemma.set(key, list);
    });
    return byLemma;
  }, [sentence]);
  const askedBlankIdx = useMemo(
    () =>
      [...blankPeers.values()].flatMap((list) => {
        // The first occurrence carries the question — unless the cap
        // skips it, in which case the next unskipped occurrence does.
        const first = list.find((i) => !skipSet.has(i));
        return first === undefined ? [] : [first];
      }),
    [blankPeers, skipSet],
  );
  const askedBlankSet = useMemo(
    () => new Set(askedBlankIdx),
    [askedBlankIdx],
  );
  // Every blank occurrence → the asked index carrying its question
  // (peer occurrences of one word share the first unskipped one's
  // question, and its submitted card judges them all).
  const questionOfMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const list of blankPeers.values()) {
      const asked = list.find((i) => !skipSet.has(i));
      if (asked === undefined) continue;
      for (const i of list) map.set(i, asked);
    }
    return map;
  }, [blankPeers, skipSet]);

  const blankOptions = (bi: number) =>
    sentence.meaningChoices[bi] ?? [
      {
        text: (sentence.blanks[bi] as Blank).mean,
        lemma: (sentence.blanks[bi] as Blank).lemma,
        pos: (sentence.blanks[bi] as Blank).pos,
        correct: true,
      },
    ];
  /** A card's display label, exactly as the card reads: "adj. 可能的". */
  const cardLabel = (opt: { pos: string; text: string }) =>
    opt.pos ? `${opt.pos} ${opt.text}` : opt.text;

  const selectBlank = (bi: number, oi: number) => {
    if (finalized) return;
    setBlankSel((prev) => ({ ...prev, [bi]: oi }));
    // Picking a card folds the question (also after a 改选 re-pick).
    foldQuestion(`b-${bi}`);
  };
  const selectQuiz = (q: VocabQuiz, oi: number) => {
    if (finalized) return;
    const key = quizKey(q);
    setQuizSel((prev) => ({ ...prev, [key]: oi }));
    foldQuestion(`v-${key}`);
  };
  const selectChunk = (q: ChunkQuiz, oi: number) => {
    if (finalized) return;
    setChunkSel((prev) => ({ ...prev, [q.key]: oi }));
    foldQuestion(`c-${q.key}`);
  };

  const firstTryCorrectCount = askedBlankIdx.filter((i) =>
    firstTryRight(i),
  ).length;
  // The end-of-sentence summary counts every asked unit: the
  // sentence's chunks first, then the book's blank words plus every
  // other 真经 word quizzed below the sentence.
  const quizRightCount = quizzes.filter(
    (q) => quizRight[quizKey(q)] === true,
  ).length;
  const chunkRightCount = sentence.chunkQuizzes.filter(
    (q) => chunkRight[q.key] === true,
  ).length;
  const totalAsked =
    sentence.chunkQuizzes.length + askedBlankIdx.length + quizzes.length;
  const totalRight = chunkRightCount + firstTryCorrectCount + quizRightCount;
  const missedWords = [
    ...sentence.chunkQuizzes
      .filter((q) => chunkRight[q.key] !== true)
      .map((q) => q.text),
    ...askedBlankIdx
      .filter((i) => !firstTryRight(i))
      .map((i) => (sentence.blanks[i] as Blank).answer),
    ...quizzes
      .filter((q) => quizRight[quizKey(q)] !== true)
      .map((q) => q.surface),
  ];

  /**
   * The one judgement moment for the whole sentence: every question
   * is scored from the card standing selected right now (that card
   * is the recorded first pick; changing selections before this
   * moment never counted). typed follows the board's convention —
   * the answer itself when the submitted card was right (server
   * marks correct), the picked card's display label when wrong
   * (server marks a miss and the wrong-word book shows what was
   * picked), "" when the question was never answered (only
   * reachable via 看答案）.
   */
  const finalize = () => {
    const durationMs = Date.now() - shownAtRef.current;
    const nextBlankRight: Record<number, boolean> = {};
    const nextBlankLabel: Record<number, string> = {};
    const payloadBlanks = sentence.blanks.flatMap((blank, i) => {
      // Cap-skipped blanks are not recorded at all: no attempt, no
      // miss, no effect on this sentence's review schedule.
      if (skipSet.has(i)) return [];
      const qi = questionOfMap.get(i);
      const oi = qi === undefined ? undefined : blankSel[qi];
      const opt =
        qi === undefined || oi === undefined
          ? undefined
          : blankOptions(qi)[oi];
      if (qi !== undefined && nextBlankRight[qi] === undefined) {
        nextBlankRight[qi] = opt?.correct === true;
        if (opt) nextBlankLabel[qi] = cardLabel(opt);
      }
      return [
        {
          blankIndex: i,
          typed:
            opt === undefined
              ? ""
              : opt.correct
                ? blank.answer
                : cardLabel(opt),
          attempts: 1,
        },
      ];
    });
    const nextQuizRight: Record<string, boolean> = {};
    const nextQuizLabel: Record<string, string> = {};
    const payloadVocab = quizzes.map((q) => {
      const key = quizKey(q);
      const oi = quizSel[key];
      const opt = oi === undefined ? undefined : q.choices[oi];
      nextQuizRight[key] = opt?.correct === true;
      if (opt) nextQuizLabel[key] = cardLabel(opt);
      return {
        lemma: q.lemma,
        typed:
          opt === undefined ? "" : opt.correct ? q.surface : cardLabel(opt),
        attempts: 1,
      };
    });
    const nextChunkRight: Record<string, boolean> = {};
    const nextChunkLabel: Record<string, string> = {};
    const payloadChunk = sentence.chunkQuizzes.map((q) => {
      const oi = chunkSel[q.key];
      const opt = oi === undefined ? undefined : q.choices[oi];
      nextChunkRight[q.key] = opt?.correct === true;
      if (opt) nextChunkLabel[q.key] = cardLabel(opt);
      return {
        text: q.lemma,
        typed:
          opt === undefined ? "" : opt.correct ? q.text : cardLabel(opt),
        attempts: 1,
      };
    });
    const correct =
      sentence.chunkQuizzes.filter((q) => nextChunkRight[q.key] === true)
        .length +
      askedBlankIdx.filter((bi) => nextBlankRight[bi] === true).length +
      quizzes.filter((q) => nextQuizRight[quizKey(q)] === true).length;
    setBlankRight(nextBlankRight);
    setBlankPickLabel(nextBlankLabel);
    setQuizRight(nextQuizRight);
    setQuizPickLabel(nextQuizLabel);
    setChunkRight(nextChunkRight);
    setChunkPickLabel(nextChunkLabel);
    setFinalized(true);
    record.mutate({
      blanks: payloadBlanks,
      vocabBlanks: payloadVocab,
      chunkBlanks: payloadChunk,
      durationMs,
    });
    pendingResultRef.current = {
      sid: sentence.sid,
      blanks:
        sentence.chunkQuizzes.length + askedBlankIdx.length + quizzes.length,
      firstTryCorrect: correct,
      durationMs,
    };
  };

  const submitAll = () => {
    if (finalized) return;
    finalize();
  };

  const revealAnswers = () => {
    if (finalized) return;
    finalize();
  };

  const goNext = () => {
    const r = pendingResultRef.current;
    if (r) onDone(r);
  };

  // After finishing, also mark the other 真经 words in the sentence
  // (not target words — they were just quizzed above), same as fill
  // mode. Only words that actually had a quiz get a mark: a basic
  // word filtered out of the quizzes (understand) is not marked as a
  // test point here either; it stays tappable like every other word.
  const markSpans = useMemo<MarkSpan[]>(() => {
    if (!finalized) return [];
    const blankSpans = segments
      .filter((s) => s.spanStart !== undefined && s.spanEnd !== undefined)
      .map((s) => ({ start: s.spanStart as number, end: s.spanEnd as number }));
    const quizKeys = new Set(
      quizzes.map((q) => q.lemma.trim().toLowerCase()),
    );
    const quizByLemma = new Map(
      quizzes.map((q) => [q.lemma.trim().toLowerCase(), q] as const),
    );
    return sentence.vocab
      .filter((w) => !w.blanked && w.at >= 0 && w.surface.length > 0)
      .filter((w) => quizKeys.has(w.lemma.trim().toLowerCase()))
      .map((w) => {
        const q = quizByLemma.get(w.lemma.trim().toLowerCase());
        return {
          start: w.at,
          end: w.at + w.surface.length,
          lemma: w.lemma,
          // Green when the word's submitted card was right, red only
          // for a real miss — the same rule the blank targets follow.
          wrong: q ? quizRight[quizKey(q)] !== true : false,
        };
      })
      .filter(
        (span) =>
          !blankSpans.some((b) => span.start < b.end && b.start < span.end),
      )
      .sort((a, b) => a.start - b.start);
  }, [finalized, segments, sentence, markedLemmas, quizzes, quizRight]);

  // While answering, the quizzed in-sentence words are highlighted in
  // place with the same treatment the target words get — the learner
  // must be able to SEE which words in the sentence are being asked.
  const quizSpans = useMemo(
    () => buildQuizSpans(sentence, segments, quizzes),
    [sentence, segments, quizzes],
  );

  // EVERY question of the sentence — chunks, target words and
  // in-sentence words alike — is asked in ONE list, in the order
  // the items appear in the sentence (one JSON = one 题）: never
  // grouped by kind, never chunks-first. The primary order is the
  // stored items order (the model's own list order, persisted as
  // quiz keys) when it covers every question on screen; otherwise
  // sentence positions decide (blank spans, quiz spans, chunk
  // offsets; anything unlocatable falls back to a raw text search,
  // then to the end) — the two orders agree, since the items list
  // itself is in position order.
  const orderedQuizzes = useMemo(() => {
    type Item =
      | { kind: "chunk"; pos: number; seq: number; order: number; q: ChunkQuiz }
      | { kind: "blank"; pos: number; seq: number; order: number; bi: number }
      | { kind: "vocab"; pos: number; seq: number; order: number; q: VocabQuiz };
    const orderIndex = new Map(
      (sentence.itemOrder ?? []).map((k, i) => [k, i] as const),
    );
    const orderOf = (key: string): number =>
      orderIndex.get(key) ?? Number.MAX_SAFE_INTEGER;
    const blankStart = new Map<number, number>();
    for (const seg of segments) {
      if (seg.blankIndex !== undefined && seg.spanStart !== undefined) {
        blankStart.set(seg.blankIndex, seg.spanStart);
      }
    }
    const quizStart = new Map<string, number>();
    for (const s of quizSpans) {
      quizStart.set(s.lemma.trim().toLowerCase(), s.start);
    }
    const items: Item[] = [];
    const blankLemmaSet = new Set(
      sentence.blanks.map((b) => b.lemma.trim().toLowerCase()),
    );
    sentence.chunkQuizzes.forEach((q, ci) => {
      items.push({
        kind: "chunk",
        pos: q.at,
        seq: ci,
        order: orderOf(q.key),
        q,
      });
    });
    sentence.blanks.forEach((blank, bi) => {
      // Repeated occurrences of one word share its first question.
      if (!askedBlankSet.has(bi)) return;
      let pos = blankStart.get(bi);
      if (pos === undefined) {
        const at = findSurfaceOffset(sentence.en, blank.answer);
        pos = at >= 0 ? at : Number.MAX_SAFE_INTEGER;
      }
      items.push({ kind: "blank", pos, seq: bi, order: orderOf(`b:${bi}`), bi });
    });
    quizzes.forEach((q, qi) => {
      // A word already asked as a target word is never asked twice.
      if (blankLemmaSet.has(quizKey(q))) return;
      let pos = quizStart.get(quizKey(q));
      if (pos === undefined) {
        const at = findSurfaceOffset(sentence.en, q.surface);
        pos = at >= 0 ? at : Number.MAX_SAFE_INTEGER;
      }
      items.push({
        kind: "vocab",
        pos,
        seq: qi,
        order: orderOf(`v:${quizKey(q)}`),
        q,
      });
    });
    const allOrdered =
      items.length > 0 &&
      items.every((it) => it.order !== Number.MAX_SAFE_INTEGER);
    return items.sort((a, b) =>
      allOrdered
        ? a.order - b.order || a.seq - b.seq
        : a.pos - b.pos || a.seq - b.seq,
    );
  }, [segments, quizSpans, sentence, quizzes, askedBlankSet]);

  // Submit readiness follows the questions actually on screen:
  // every one needs a standing selection before 提交本句 unlocks.
  const answeredCount = orderedQuizzes.filter((item) =>
    item.kind === "chunk"
      ? chunkSel[item.q.key] !== undefined
      : item.kind === "blank"
        ? blankSel[item.bi] !== undefined
        : quizSel[quizKey(item.q)] !== undefined,
  ).length;
  const totalQuestions = orderedQuizzes.length;
  const allSelected =
    totalQuestions > 0 && answeredCount === totalQuestions;

  return (
    <article
      className="rounded-2xl p-5"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
    >
      {/* No hints above the sentence before finishing: only the counter. */}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        {finalized ? (
          <p className="text-sm" style={{ color: "var(--dim)" }}>
            {sentence.chapterTitle} · {sentence.subsetTitle}
            {sentence.genre ? ` · ${sentence.genre}` : ""}
          </p>
        ) : (
          <span />
        )}
        <p className="text-sm tabular-nums" style={{ color: "var(--dim)" }}>
          {position} / {total}
        </p>
      </div>
      {finalized && (sentence.titleCn || sentence.titleEn) && (
        <h3 className="mt-1 text-lg font-bold">
          {sentence.titleCn}
          {sentence.titleEn && (
            <span
              className={sentence.titleCn ? "ml-2 text-base font-normal" : "text-base font-normal"}
              style={{ fontFamily: SERIF, color: "var(--dim)" }}
            >
              {sentence.titleEn}
            </span>
          )}
        </h3>
      )}
      {finalized && sentence.cn ? (
        <p className="mt-3 leading-relaxed" style={{ color: "var(--dim)" }}>
          {sentence.cn}
        </p>
      ) : null}

      {/* Full sentence, target words marked in place — never blanked. */}
      <p className="mt-2 text-lg leading-loose" style={{ fontFamily: SERIF }} lang="en">
        {segments.map((seg, i) => {
          if (seg.blankIndex === undefined) {
            return (
              <span key={i}>
                {finalized
                  ? renderClickableText(
                      seg.text ?? "",
                      seg.start ?? 0,
                      mergePhraseSpans(markSpans, ps.savedSpans),
                      handleWordTap,
                      `rseg${i}`,
                      ps.selectedStarts,
                    )
                  : renderQuizzedText(
                      seg.text ?? "",
                      seg.start ?? 0,
                      quizSpans,
                      {},
                      `rqseg${i}`,
                      sentence.chunkQuizzes.map((q) => ({
                        start: q.at,
                        end: q.at + q.text.length,
                        key: q.key,
                      })),
                      {},
                    )}
              </span>
            );
          }
          const bi = seg.blankIndex;
          const blank = sentence.blanks[bi] as Blank;
          // A blank whose answer cannot be located in the sentence
          // renders NOTHING here — the sentence ends at its full
          // stop, and no word is ever appended after it. The word is
          // still asked in the question list below.
          if (seg.spanStart === undefined || seg.spanEnd === undefined) {
            return null;
          }
          const surface = sentence.en.slice(seg.spanStart, seg.spanEnd);
          // A cap-skipped blank is not a question any more: no target
          // highlight while answering, no red "missed" tint after
          // finishing — it renders like an ordinary word, and the
          // post-answer tap (meaning popup) works exactly as usual.
          const skipped = skipSet.has(bi);
          // A skipped blank inside a chunk (skipped BECAUSE the
          // chunk covers it) still shows the chunk's unit tint —
          // the word is not asked alone, but it visibly belongs to
          // the chunk being asked first.
          const inChunk =
            skipped &&
            sentence.chunkQuizzes.some(
              (q) =>
                seg.spanStart !== undefined &&
                seg.spanEnd !== undefined &&
                seg.spanStart >= q.at &&
                seg.spanEnd <= q.at + q.text.length,
            );
          const missed = finalized && !skipped && !firstTryRight(bi);
          const gotRight =
            finalized &&
            !skipped &&
            blankRight[questionOfMap.get(bi) ?? bi] === true;
          const blankSelected =
            !!ps.selectedStarts && ps.selectedStarts.has(seg.spanStart);
          return (
            <span
              key={i}
              role={finalized ? "button" : undefined}
              tabIndex={finalized ? 0 : undefined}
              aria-label={
                finalized
                  ? `单词 ${surface}：点开看意思，可加入错词本`
                  : skipped
                    ? `单词 ${surface}`
                    : `待背词 ${surface}`
              }
              onClick={
                finalized
                  ? () =>
                      handleWordTap({
                        surface,
                        lemma: blank.lemma,
                        at: seg.spanStart,
                      })
                  : undefined
              }
              onKeyDown={
                finalized
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleWordTap({
                          surface,
                          lemma: blank.lemma,
                          at: seg.spanStart,
                        });
                      }
                    }
                  : undefined
              }
              className={skipped ? undefined : "font-bold"}
              style={{
                // Same finger-sized hit box as the plain words (see
                // renderClickableText): padding grown, layout kept
                // by equal negative margins — but the hit box stays
                // invisible; the tint and underline are painted on
                // the inner span, which hugs the word itself.
                padding: finalized ? "10px 5px" : undefined,
                margin: finalized ? "-10px -3px" : undefined,
                touchAction: finalized ? "manipulation" : undefined,
                WebkitTapHighlightColor: "transparent",
                cursor: finalized ? "pointer" : undefined,
                background: "transparent",
                color: missed ? "var(--bad)" : undefined,
              }}
            >
              <span
                className="rounded-sm"
                style={{
                  padding: "0 2px",
                  background: skipped
                    ? inChunk
                      ? "color-mix(in srgb, var(--accent) 30%, transparent)"
                      : "transparent"
                    : missed
                      ? "color-mix(in srgb, var(--bad) 16%, transparent)"
                      : gotRight
                        ? "color-mix(in srgb, var(--good) 16%, transparent)"
                        : "color-mix(in srgb, var(--accent) 16%, transparent)",
                  boxShadow: skipped
                    ? inChunk
                      ? "inset 0 -3px 0 var(--accent)"
                      : "none"
                    : `inset 0 -2px 0 ${missed ? "var(--bad)" : gotRight ? "var(--good)" : "var(--accent)"}`,
                  outline: blankSelected
                    ? "2px solid var(--accent)"
                    : undefined,
                  outlineOffset: blankSelected ? "1px" : undefined,
                }}
              >
                {surface}
              </span>
            </span>
          );
        })}
      </p>
      {finalized && (
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {markSpans.length > 0
            ? "句中其他标出的也是真经词，刚才都考过意思了。点句中任何单词，看它的意思，还能把它加入错词本；词组点其中任何一个词，按整个词组算。"
            : "点句中任何单词，看它的意思，还能把它加入错词本。"}
        </p>
      )}
      {finalized && <PhraseSelectBar ps={ps} />}

      {/* 6-way meaning choices, one group per asked word. The
          options are Chinese meanings — that IS the question here —
          while the sentence's own translation stays hidden until the
          sentence is finished. Picks are selections only: nothing is
          judged until 提交本句 scores the whole sentence at once. */}
      {!finalized && (
        <div className="mt-4 space-y-4">
          {orderedQuizzes.map((item) => {
            if (item.kind === "chunk") {
              const q = item.q;
              const foldKey = `c-${q.key}`;
            const sel = chunkSel[q.key];
            const picked = sel === undefined ? undefined : q.choices[sel];
            if (sel !== undefined && !openAnswered.has(foldKey)) {
              return (
                <button
                  key={foldKey}
                  type="button"
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left"
                  style={{
                    background:
                      "color-mix(in srgb, var(--accent) 10%, var(--sand))",
                    border: "1px solid var(--accent)",
                  }}
                  aria-expanded={false}
                  aria-label={`${q.text} 已选「${picked ? cardLabel(picked) : ""}」，点开改选`}
                  onClick={() => unfoldQuestion(foldKey)}
                >
                  <span
                    className="shrink-0 font-bold"
                    style={{ fontFamily: SERIF }}
                    lang="en"
                  >
                    {q.text}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-sm"
                    style={{ color: "var(--dim)" }}
                  >
                    选了 {picked ? cardLabel(picked) : ""}
                  </span>
                  <span
                    className="shrink-0 rounded-full px-1.5 py-0.5 text-xs"
                    style={{
                      background:
                        "color-mix(in srgb, var(--accent) 14%, transparent)",
                      color: "var(--accent)",
                    }}
                  >
                    语块
                  </span>
                  <span
                    className="shrink-0 text-sm"
                    style={{ color: "var(--dim)" }}
                  >
                    改选 ▸
                  </span>
                </button>
              );
            }
            return (
              <div key={foldKey}>
                <div className="mb-1.5 flex items-start justify-between gap-2">
                  <p className="text-sm" style={{ color: "var(--dim)" }}>
                    <span
                      className="rounded px-1 py-0.5 text-base font-bold"
                      style={{
                        fontFamily: SERIF,
                        color: "var(--text)",
                        background:
                          "color-mix(in srgb, var(--accent) 18%, transparent)",
                      }}
                      lang="en"
                    >
                      {q.text}
                    </span>{" "}
                    这个语块是什么意思？
                  </p>
                  {sel !== undefined && (
                    <button
                      type="button"
                      className="shrink-0 rounded px-2 text-sm"
                      style={{ background: "var(--sand)", minHeight: "auto" }}
                      aria-expanded={true}
                      aria-label={`收起 ${q.text} 这题`}
                      onClick={() => foldQuestion(foldKey)}
                    >
                      收起 ▾
                    </button>
                  )}
                </div>
                <RecallCardOptions
                  options={q.choices}
                  selected={sel}
                  wordLabel={q.text}
                  onSelect={(oi) => selectChunk(q, oi)}
                />
              </div>
              );
            }
            if (item.kind === "vocab") {
              const q = item.q;
              const key = quizKey(q);
              const foldKey = `v-${key}`;
              const sel = quizSel[key];
              const picked = sel === undefined ? undefined : q.choices[sel];
              // Answered and not manually re-opened: fold to one line.
              if (sel !== undefined && !openAnswered.has(foldKey)) {
                return (
                  <button
                    key={foldKey}
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left"
                    style={{
                      background: "var(--sand)",
                      border: "1px solid var(--border)",
                    }}
                    aria-expanded={false}
                    aria-label={`${q.surface} 已选「${picked ? cardLabel(picked) : ""}」，点开改选`}
                    onClick={() => unfoldQuestion(foldKey)}
                  >
                    <span
                      className="shrink-0 font-bold"
                      style={{ fontFamily: SERIF }}
                      lang="en"
                    >
                      {q.surface}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-sm"
                      style={{ color: "var(--dim)" }}
                    >
                      选了 {picked ? cardLabel(picked) : ""}
                    </span>
                    {markedLemmas.has(key) && (
                      <span
                        className="shrink-0 rounded-full px-1.5 py-0.5 text-xs"
                        style={{
                          background:
                            "color-mix(in srgb, var(--accent) 12%, transparent)",
                          color: "var(--accent)",
                        }}
                      >
                        你标记的词
                      </span>
                    )}
                    <span
                      className="shrink-0 text-sm"
                      style={{ color: "var(--dim)" }}
                    >
                      改选 ▸
                    </span>
                  </button>
                );
              }
              return (
                <div key={foldKey}>
                  <div className="mb-1.5 flex items-start justify-between gap-2">
                    <p className="text-sm" style={{ color: "var(--dim)" }}>
                      <span
                        className="text-base font-bold"
                        style={{ fontFamily: SERIF, color: "var(--text)" }}
                        lang="en"
                      >
                        {q.surface}
                      </span>{" "}
                      在这句里是什么意思？
                      {markedLemmas.has(key) && (
                        <span
                          className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                          style={{
                            background:
                              "color-mix(in srgb, var(--accent) 12%, transparent)",
                            color: "var(--accent)",
                          }}
                        >
                          你标记的词
                        </span>
                      )}
                    </p>
                    {sel !== undefined && (
                      <button
                        type="button"
                        className="shrink-0 rounded px-2 text-sm"
                        style={{ background: "var(--sand)", minHeight: "auto" }}
                        aria-expanded={true}
                        aria-label={`收起 ${q.surface} 这题`}
                        onClick={() => foldQuestion(foldKey)}
                      >
                        收起 ▾
                      </button>
                    )}
                  </div>
                  <RecallCardOptions
                    options={q.choices}
                    selected={sel}
                    wordLabel={q.surface}
                    onSelect={(oi) => selectQuiz(q, oi)}
                  />
                  <CorrectionControl
                    sid={sentence.sid}
                    lemma={q.lemma}
                    word={q.surface || q.lemma}
                    currentMean={q.mean}
                    correctedMean={
                      sentence.corrections[q.lemma.trim().toLowerCase()]
                    }
                  />
                </div>
              );
            }
            const bi = item.bi;
            const blank = sentence.blanks[bi] as Blank;
            const foldKey = `b-${bi}`;
            const sel = blankSel[bi];
            const options = blankOptions(bi);
            const picked = sel === undefined ? undefined : options[sel];
            // Answered and not manually re-opened: fold to one line.
            if (sel !== undefined && !openAnswered.has(foldKey)) {
              return (
                <button
                  key={foldKey}
                  type="button"
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left"
                  style={{
                    background: "var(--sand)",
                    border: "1px solid var(--border)",
                  }}
                  aria-expanded={false}
                  aria-label={`${blank.answer} 已选「${picked ? cardLabel(picked) : ""}」，点开改选`}
                  onClick={() => unfoldQuestion(foldKey)}
                >
                  <span
                    className="shrink-0 font-bold"
                    style={{ fontFamily: SERIF }}
                    lang="en"
                  >
                    {blank.answer}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-sm"
                    style={{ color: "var(--dim)" }}
                  >
                    选了 {picked ? cardLabel(picked) : ""}
                  </span>
                  <span
                    className="shrink-0 text-sm"
                    style={{ color: "var(--dim)" }}
                  >
                    改选 ▸
                  </span>
                </button>
              );
            }
            return (
              <div key={foldKey}>
                <div className="mb-1.5 flex items-start justify-between gap-2">
                  <p className="text-sm" style={{ color: "var(--dim)" }}>
                    <span
                      className="text-base font-bold"
                      style={{ fontFamily: SERIF, color: "var(--text)" }}
                      lang="en"
                    >
                      {blank.answer}
                    </span>{" "}
                    在这句里是什么意思？
                  </p>
                  {sel !== undefined && (
                    <button
                      type="button"
                      className="shrink-0 rounded px-2 text-sm"
                      style={{ background: "var(--sand)", minHeight: "auto" }}
                      aria-expanded={true}
                      aria-label={`收起 ${blank.answer} 这题`}
                      onClick={() => foldQuestion(foldKey)}
                    >
                      收起 ▾
                    </button>
                  )}
                </div>
                <RecallCardOptions
                  options={options}
                  selected={sel}
                  wordLabel={blank.answer}
                  onSelect={(oi) => selectBlank(bi, oi)}
                />
                <CorrectionControl
                  sid={sentence.sid}
                  lemma={blank.lemma}
                  word={blank.answer}
                  currentMean={blank.mean}
                  correctedMean={
                    sentence.corrections[blank.lemma.trim().toLowerCase()]
                  }
                />
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium disabled:opacity-50"
              style={{ background: "var(--accent)", color: "#fff" }}
              disabled={!allSelected}
              onClick={submitAll}
            >
              提交本句
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              onClick={revealAnswers}
            >
              看答案
            </button>
            {totalQuestions > 0 && (
              <span className="text-sm" style={{ color: "var(--dim)" }}>
                已选 {answeredCount} / {totalQuestions} 题
                {!allSelected ? " · 全部选完才能提交" : ""}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Feedback for first-pick-wrong / never-attempted words */}
      {finalized &&
        askedBlankIdx.some((i) => !firstTryRight(i)) && (
          <div
            className="mt-3 space-y-2 rounded-xl px-4 py-3"
            style={{ background: "var(--sand)" }}
          >
            {askedBlankIdx.map((i) => {
              const blank = sentence.blanks[i] as Blank;
              if (firstTryRight(i)) return null;
              const fp = blankPickLabel[i];
              return (
                <p key={i} className="text-sm leading-relaxed">
                  <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
                    {blank.answer}
                  </span>{" "}
                  <span style={{ color: "var(--dim)" }}>
                    {blank.pos} {blank.ph}
                  </span>{" "}
                  {blank.mean}
                  {fp !== undefined ? (
                    <span style={{ color: "var(--bad)" }}>
                      {" "}—— 你首选了「{fp}」。
                    </span>
                  ) : (
                    <span style={{ color: "var(--dim)" }}>（看了答案）</span>
                  )}
                </p>
              );
            })}
          </div>
        )}

      {/* Chunk feedback for first-pick misses */}
      {finalized && (
        <ChunkFeedback
          quizzes={sentence.chunkQuizzes}
          firstPick={chunkPickLabel}
          rightMap={chunkRight}
        />
      )}

      {/* Vocab-word feedback for first-pick misses */}
      {finalized && (
        <VocabFeedback
          quizzes={quizzes}
          firstPick={quizPickLabel}
          markedLemmas={markedLemmas}
          rightMap={quizRight}
        />
      )}

      {/* The sentence's chunks with their whole meanings, before 本句生词 */}
      {finalized && <ChunkList chunks={sentence.chunkQuizzes} />}

      {finalized && (
        <div
          className="mt-4 rounded-xl px-4 py-3 text-sm"
          style={{ background: "var(--sand)" }}
        >
          这句首选答对 {totalRight} / {totalAsked} 个
          {totalRight < totalAsked ? (
            <span style={{ color: "var(--bad)" }}>
              {" "}· 选错的：{missedWords.join("、")}，已进错词本
            </span>
          ) : (
            <span style={{ color: "var(--good)" }}> · 全部答对</span>
          )}
        </div>
      )}

      {/* 本句生词 after finishing, same recognition list as fill mode */}
      {finalized && sentence.vocab.length > 0 && (
        <section
          className="mt-3 rounded-xl px-4 py-3"
          style={{ border: "1px solid var(--border)" }}
          aria-label="本句生词"
        >
          <div className="flex items-center justify-between gap-3">
            <p className="font-bold">
              本句生词
              <span className="ml-2 text-sm font-normal" style={{ color: "var(--dim)" }}>
                {sentence.vocab.length} 个 · 看英文想中文
              </span>
            </p>
            <button
              type="button"
              className="shrink-0 rounded-full px-3 py-1.5 text-sm"
              style={{ background: "var(--sand)" }}
              aria-pressed={hideMeanings}
              onClick={() => {
                setHideMeanings((h) => !h);
                setPeeked(new Set());
              }}
            >
              {hideMeanings ? "显示释义" : "遮住释义自测"}
            </button>
          </div>
          <div className="mt-2 grid gap-x-5 gap-y-2.5 sm:grid-cols-2">
            {sentence.vocab.map((w) => {
              const hidden = hideMeanings && !peeked.has(w.lemma);
              const isMarked = markedLemmas.has(
                w.lemma.trim().toLowerCase(),
              );
              return (
                <div key={w.lemma}>
                  <p className="leading-snug">
                    <span className="font-bold" style={{ fontFamily: SERIF }} lang="en">
                      {w.lemma}
                    </span>{" "}
                    <span className="text-sm" style={{ color: "var(--dim)" }}>
                      {w.pos} {w.ph}
                    </span>
                    {w.blanked ? (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{
                          background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                          color: "var(--accent)",
                        }}
                      >
                        待背词
                      </span>
                    ) : (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{ background: "var(--sand)", color: "var(--dim)" }}
                      >
                        {/\s/.test(w.lemma.trim()) ? "词组" : "句中词"}
                      </span>
                    )}
                    {!w.blanked && isMarked && (
                      <span
                        className="ml-1.5 rounded-full px-1.5 py-0.5 align-middle text-xs"
                        style={{
                          background:
                            "color-mix(in srgb, var(--bad) 12%, transparent)",
                          color: "var(--bad)",
                        }}
                      >
                        已标记
                      </span>
                    )}
                  </p>
                  {hidden ? (
                    <button
                      type="button"
                      className="text-left text-sm"
                      style={{ color: "var(--dim)", minHeight: "auto" }}
                      aria-label={`看 ${w.lemma} 的释义`}
                      onClick={() => setPeeked((prev) => new Set(prev).add(w.lemma))}
                    >
                      想好了？点这里看释义
                    </button>
                  ) : (
                    <p className="text-sm leading-snug">{w.mean}</p>
                  )}
                  {!hidden && w.altSenses.length > 0 && (
                    <p
                      className="text-xs leading-snug"
                      style={{ color: "var(--dim)" }}
                    >
                      另有{" "}
                      {w.altSenses
                        .map((a) => `${a.pos} ${a.mean}`)
                        .join("；")}
                    </p>
                  )}
                  {!hidden && (
                    <NoteBlock
                      note={wordNotes.get(w.lemma.trim().toLowerCase()) ?? null}
                      subject={/\s/.test(w.lemma.trim()) ? "词组" : "词"}
                      onSave={(text) => onSaveWordNote(w.lemma, text)}
                    />
                  )}
                  {!w.blanked && (
                    <MarkToggleButton
                      word={w}
                      marked={isMarked}
                      onToggle={(lemma) => onToggleMark(lemma, sentence.sid)}
                    />
                  )}
                  {!hidden && (
                    <CorrectionControl
                      sid={sentence.sid}
                      lemma={w.lemma}
                      word={w.surface || w.lemma}
                      currentMean={w.mean}
                      correctedMean={
                        sentence.corrections[
                          w.lemma.trim().toLowerCase()
                        ]
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {finalized && (
        <div className="mt-3 flex items-start gap-3">
          <span
            className="shrink-0 pt-1 text-sm font-medium"
            style={{ color: "var(--dim)" }}
          >
            这句的笔记
          </span>
          <div className="min-w-0 flex-1">
            <NoteBlock
              note={sentenceNotes.get(sentence.sid) ?? null}
              subject="这句"
              onSave={(text) => onSaveSentenceNote(sentence.sid, text)}
            />
          </div>
        </div>
      )}
      {finalized && <NameListsPanel sentence={sentence} />}

      {saveError && (
        <p className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
          这句的记录没存上，网络恢复后再点一次「下一句」前先别离开。
        </p>
      )}

      {finalized && (
        <div className="mt-4">
          <button
            type="button"
            className="rounded-lg px-4 py-2 font-medium"
            style={{ background: "var(--accent)", color: "#fff" }}
            onClick={goNext}
          >
            {isLast ? "完成本组" : "下一句"}
          </button>
        </div>
      )}
    </article>
  );
}

// ---------------------------------------------------------------------------
// Wrong-word book
// ---------------------------------------------------------------------------

function WrongBookView({
  onBack,
  onPractice,
}: {
  onBack: () => void;
  onPractice: (sids: string[], title: string) => void;
}) {
  const wrong = useQuery({
    queryKey: ["wrong"],
    queryFn: () => api.getWrongBook({}),
  });

  // His own notes, edited right on the word's row. Saved notes come
  // with the query; edits land in this override map so the row
  // updates in place without a refetch.
  const [noteOverrides, setNoteOverrides] = useState<
    ReadonlyMap<string, string | null>
  >(new Map());
  const noteFor = (w: WrongBook["words"][number]): string | null => {
    const key = w.lemma.trim().toLowerCase();
    return noteOverrides.has(key)
      ? (noteOverrides.get(key) ?? null)
      : w.note;
  };
  const saveNote = async (lemma: string, text: string) => {
    await api.saveWordNote({ lemma, note: text });
    const key = lemma.trim().toLowerCase();
    setNoteOverrides((prev) => {
      const next = new Map(prev);
      next.set(key, text.trim() ? text.trim() : null);
      return next;
    });
  };

  const exportTxt = (data: WrongBook) => {
    const lines = data.words.map(
      (w) =>
        `${w.answer}（原形 ${w.lemma}） ${w.pos} ${w.ph} ${w.mean}｜${
          w.misses > 0
            ? `错 ${w.misses} 次`
            : w.marked
              ? "手动标记"
              : "错 0 次"
        }｜例句：${w.en}${noteFor(w) ? `｜我的笔记：${noteFor(w)}` : ""}`,
    );
    const blob = new Blob([lines.join("\n")], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "填空错词本.txt";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--sand)" }}
          onClick={onBack}
        >
          ← 返回
        </button>
        <p className="font-bold">错词本</p>
        <span className="w-14" />
      </div>

      {wrong.isPending && (
        <p style={{ color: "var(--dim)" }}>正在翻错词本…</p>
      )}
      {wrong.error && (
        <p style={{ color: "var(--bad)" }}>错词本没打开成功，回去再试。</p>
      )}
      {wrong.data && wrong.data.words.length === 0 && (
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-lg font-bold">还没有错词</p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            首答选错的词、和你答完后在句中点词标记的词，都会记到这里。
          </p>
        </div>
      )}
      {wrong.data && wrong.data.words.length > 0 && (
        <>
          <div className="mb-3 flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 font-medium"
              style={{ background: "var(--accent)", color: "#fff" }}
              onClick={() =>
                onPractice(
                  [...new Set(wrong.data.words.map((w) => w.sid))],
                  "只练错题句",
                )
              }
            >
              只练错题句（{new Set(wrong.data.words.map((w) => w.sid)).size} 句）
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-2"
              style={{ background: "var(--sand)" }}
              onClick={() => exportTxt(wrong.data)}
            >
              导出错词 .txt
            </button>
          </div>
          <div className="space-y-3">
            {wrong.data.words.map((w) => (
              <article
                key={`${w.lemma}-${w.sid}`}
                className="rounded-2xl p-4"
                style={{
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                }}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p>
                    <span
                      className="text-lg font-bold"
                      style={{ fontFamily: SERIF }}
                      lang="en"
                    >
                      {w.answer}
                    </span>{" "}
                    <span className="text-sm" style={{ color: "var(--dim)" }}>
                      {w.pos} {w.ph}
                    </span>
                  </p>
                  <span className="flex shrink-0 gap-1.5">
                    {w.misses > 0 && (
                      <span
                        className="rounded-full px-2 py-0.5 text-xs font-medium"
                        style={{
                          background:
                            "color-mix(in srgb, var(--bad) 12%, transparent)",
                          color: "var(--bad)",
                        }}
                      >
                        错 {w.misses} 次
                      </span>
                    )}
                    {w.marked && (
                      <span
                        className="rounded-full px-2 py-0.5 text-xs font-medium"
                        style={{
                          background:
                            "color-mix(in srgb, var(--accent) 12%, transparent)",
                          color: "var(--accent)",
                        }}
                      >
                        手动标记
                      </span>
                    )}
                    {w.suspect && (
                      <span
                        className="rounded-full px-2 py-0.5 text-xs font-medium"
                        style={{
                          background:
                            "color-mix(in srgb, var(--bad) 12%, transparent)",
                          color: "var(--bad)",
                        }}
                      >
                        疑似误选
                      </span>
                    )}
                  </span>
                </div>
                <p className="mt-1">{w.mean}</p>
                {w.suspect && (
                  <div className="mt-2 rounded-lg px-3 py-2 text-sm" style={{ background: "color-mix(in srgb, var(--bad) 8%, transparent)", border: "1px solid var(--bad)" }}>
                    <p>
                      保存时审核觉得这组词可能不构成词组：{w.suspectReason}
                      确实是词组就确认保留，选错了就删掉。
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="rounded-lg px-3 py-1.5 font-medium"
                        style={{ background: "var(--accent)", color: "#fff" }}
                        aria-label={`确认保留词组 ${w.lemma}`}
                        onClick={async () => {
                          await api.resolveSuspectPhrase({ lemma: w.lemma, keep: true });
                          void wrong.refetch();
                        }}
                      >
                        确认保留
                      </button>
                      <button
                        type="button"
                        className="rounded-lg px-3 py-1.5"
                        style={{ background: "var(--sand)" }}
                        aria-label={`删除词组 ${w.lemma}`}
                        onClick={async () => {
                          await api.resolveSuspectPhrase({ lemma: w.lemma, keep: false });
                          void wrong.refetch();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                )}
                {w.lastTyped && (
                  <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                    上次选了「{w.lastTyped}」· {w.lastDate}
                  </p>
                )}
                <p
                  className="mt-2 text-sm leading-relaxed"
                  style={{ fontFamily: SERIF }}
                  lang="en"
                >
                  {w.en}
                </p>
                <p className="text-sm" style={{ color: "var(--dim)" }}>
                  {maskCnText(w.cn, [{ answer: w.answer, lemma: w.lemma }])}
                </p>
                <NoteBlock
                  note={noteFor(w)}
                  subject={/\s/.test(w.lemma.trim()) ? "词组" : "词"}
                  onSave={(text) => saveNote(w.lemma, text)}
                />
                <button
                  type="button"
                  className="mt-2 text-sm underline underline-offset-2"
                  style={{ color: "var(--accent)", minHeight: "auto" }}
                  onClick={() =>
                    // One unified entry: the sentence is practised
                    // whole, whatever kind of item was missed.
                    onPractice([w.sid], "错题句")
                  }
                >
                  练这句
                </button>
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function StatsView({ onBack }: { onBack: () => void }) {
  const stats = useQuery({
    queryKey: ["stats"],
    queryFn: () => api.getStats({}),
  });

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-sm"
          style={{ background: "var(--sand)" }}
          onClick={onBack}
        >
          ← 返回
        </button>
        <p className="font-bold">数据统计</p>
        <span className="w-14" />
      </div>

      {stats.isPending && <p style={{ color: "var(--dim)" }}>正在汇总…</p>}
      {stats.error && (
        <p style={{ color: "var(--bad)" }}>统计没打开成功，回去再试。</p>
      )}
      {stats.data && stats.data.days.length === 0 && (
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
        >
          <p className="text-lg font-bold">还没有练习数据</p>
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
            练完第一组句子，这里就会出现每天的首答正确率和每空用时。
          </p>
        </div>
      )}
      {stats.data && stats.data.days.length > 0 && (
        <>
          <section
            className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4"
            aria-label="累计统计"
          >
            {(
              [
                ["首答正确率", pct(stats.data.totals.accuracy)],
                [
                  "平均每空用时",
                  `${stats.data.totals.avgSecondsPerBlank.toFixed(1)} 秒`,
                ],
                ["累计练习", `${stats.data.totals.sentences} 句`],
                ["坚持天数", `${stats.data.totals.studyDays} 天`],
              ] as [string, string][]
            ).map(([label, value]) => (
              <div
                key={label}
                className="rounded-2xl px-4 py-3"
                style={{
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                }}
              >
                <p className="text-sm" style={{ color: "var(--dim)" }}>
                  {label}
                </p>
                <p className="mt-0.5 text-xl font-bold">{value}</p>
              </div>
            ))}
          </section>

          <section
            className="overflow-hidden rounded-2xl"
            style={{
              background: "var(--surface)",
              border: "1px solid var(--border)",
            }}
          >
            <table className="w-full text-left text-sm">
              <thead>
                <tr style={{ background: "var(--sand)" }}>
                  <th className="px-4 py-2.5 font-medium">日期</th>
                  <th className="px-2 py-2.5 font-medium">句 / 空</th>
                  <th className="px-2 py-2.5 font-medium">首答正确率</th>
                  <th className="px-2 py-2.5 font-medium">每空用时</th>
                  <th className="px-4 py-2.5 font-medium">错词</th>
                </tr>
              </thead>
              <tbody>
                {[...stats.data.days].reverse().map((day: Stats["days"][number]) => (
                  <tr
                    key={day.date}
                    style={{ borderTop: "1px solid var(--border)" }}
                  >
                    <td className="px-4 py-2.5 tabular-nums">{day.date}</td>
                    <td className="px-2 py-2.5 tabular-nums">
                      {day.sentences} / {day.blanks}
                    </td>
                    <td className="px-2 py-2.5 tabular-nums">
                      {pct(day.accuracy)}（{day.correct}/{day.blanks}）
                    </td>
                    <td className="px-2 py-2.5 tabular-nums">
                      {day.avgSecondsPerBlank.toFixed(1)} 秒
                    </td>
                    <td className="px-4 py-2.5 tabular-nums">{day.wrongWords}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
            每空用时 = 一句的总用时按空数摊开算的，和静态填空版的口径一致，可以直接对比。
          </p>
        </>
      )}
    </div>
  );
}
