# HANDOFF: marketing-agent, connectors build (Phase 7), 2026-10-11

post-agent gained YouTube, TikTok, Pinterest and Dribbble this round (`../post-agent/docs/CONNECTORS_BUILD_PLAN.md`). This folder's part is **Phase 7 only**: accept every post-agent platform, and let the Writer target only the platforms a service draft can publish to that the brand has connected. post-agent's side and the full acceptance table are in `../post-agent/HANDOFF.md`, and the frontend's is in `../postos-frontend/HANDOFF.md`. This folder is not a git repo; nothing was committed and the owner reviews and commits everything.

**State:**
- Phase 7 is done.
- `npx tsc --noEmit -p tsconfig.json`, `pnpm lint` and `pnpm test` (686 tests; 681 before) are green.

The previous hand-off (Scout v2, 2026-10-08) is kept unchanged at the end of this file.

---

## 1. Owner ruling this round

| Question | Ruling |
|---|---|
| Service drafts carry only text and mediaIds. Pinterest and Dribbble require a title (and Pinterest a board), so every marketing draft for them would fail with 422. How should the Writer treat them? | **Exclude them**, like YouTube/TikTok, with TODOs. The enum and the post-agent client types still accept every platform. No service API change. |

## 2. What changed

- **Prisma:** the `Platform` enum gains `BLUESKY`, `MASTODON`, `PINTEREST` and `DRIBBBLE`, in a new additive migration `prisma/migrations/20261011000000_post_agent_platforms` (`ALTER TYPE … ADD VALUE`). It is applied to the local disposable E2E database, and `migrate diff` DB → schema is empty.
- **post-agent client** (`src/clients/postos/postos-api.types.ts`): `POSTOS_PLATFORMS` now lists all 11 post-agent platforms. Response schemas already read `platform` as a string, and a platform post-agent adds later is skipped rather than failing a parse (tested).
- **Writer targets** (`src/marketing-loop/marketing.schemas.ts`, `PUBLISHABLE_FORMATS`): Threads, Bluesky and Mastodon join Instagram, Facebook, LinkedIn and X.
  - `PlanningContextService.publishablePlatforms` keeps only these, and only where the brand has an ACTIVE account. The Strategist's briefs are checked against that list (`briefs.pure.ts`). Platform rules still come from post-agent's `drafts/validate` in the gate.
  - **Left out, with TODOs in the code and in `TODOS.md`:** YOUTUBE and TIKTOK ("Generate short videos for YouTube/TikTok."), and PINTEREST and DRIBBBLE (no title on service drafts).
  - Threads, Bluesky and Mastodon take `single_image` and `text` briefs. A `single_image` brief goes out as text there, as it already does on Facebook, LinkedIn and X.
- **Writing profiles** (`src/config/platform.config.ts`): new entries for Bluesky (300 characters; post-agent counts graphemes), Mastodon (500), Pinterest (800) and Dribbble. The last two are marked as not Writer targets yet.
- **Platform rules copy** (`src/social/platform-spec/configs/social_media.json`, still used by the master agent's `get_platform_rules`): entries for the four new platforms. Pinterest and Dribbble are `enabled: false`, because this agent cannot draft for them. Existing entries keep their original formatting.

## 3. Files changed

| File | Change |
|---|---|
| `prisma/schema.prisma` | Platform enum + 4 values |
| `prisma/migrations/20261011000000_post_agent_platforms/migration.sql` | new |
| `src/clients/postos/postos-api.types.ts` | `POSTOS_PLATFORMS` = every post-agent platform |
| `src/marketing-loop/marketing.schemas.ts` | `PUBLISHABLE_FORMATS` (+ Threads, Bluesky, Mastodon), TODOs, `IMAGE_PLATFORMS` TODO |
| `src/config/platform.config.ts` | 4 writing profiles |
| `src/social/platform-spec/configs/social_media.json` | 4 entries |
| `test/unit/post-agent-platforms.spec.ts` | new: 5 tests (platform list = enum, a profile and a spec for every platform, Writer targets, ACTIVE-account rule, text-only on the new platforms) |
| `test/unit/marketing-postos-client.spec.ts` | `accountMap`: Threads is now a post-agent platform; an unknown platform (`REDDIT`) is the skipped example |
| `TODOS.md` | 2 new TODOs (videos for YouTube/TikTok; Pinterest/Dribbble once service drafts take a title) |

## 4. Commands and results (final run, 2026-10-11)

Node 22.23, pnpm 11 via corepack (`COREPACK_ENABLE_DOWNLOAD_PROMPT=0`). This folder has no `.env`; only `.env.example` exists, and it was not changed.

| Command | Result |
|---|---|
| `find dist -type d -name '* 2'` | none |
| `npx tsc --noEmit -p tsconfig.json` | exit 0 |
| `corepack pnpm@11 lint` | exit 0 (`--max-warnings 0`) |
| `corepack pnpm@11 test` | exit 0, 47 suites, 686 tests passed (681 before) |
| `DATABASE_URL=…55432/postos_e2e npx prisma migrate deploy` + `migrate diff` | applied; empty diff |

**Acceptance item 4** (marketing tsc, lint, test green): ✅. The full table is in `../post-agent/HANDOFF.md` section 4.

## 5. New env vars

None.

## 6. Unfinished and why

- **YouTube/TikTok:** not Writer targets; this agent makes no video. TODO in `TODOS.md`. TikTok drafts would also wait for the user's privacy choice in PostOS.
- **Pinterest/Dribbble:** not Writer targets until post-agent's service draft takes a title (owner ruling). The post-agent TODO is in `../post-agent/docs/TODOS.md`.
- **Threads images:** post-agent accepts one JPEG/PNG on Threads, but `IMAGE_PLATFORMS` stays Instagram-only (TODO in `marketing.schemas.ts`). Adding Threads changes the pinned image-choice chat messages, which is more than Phase 7 asks for.
- The pre-existing TODO to remove this agent's copy of the platform rules (`src/social/platform-spec/`) still stands. Its new entries keep it consistent until then.

---

# Previous hand-off (Scout v2, 2026-10-08), unchanged

# HANDOFF: marketing-agent, Scout v2, 2026-10-08

Scout v2 is built to `docs/SCOUT_V2_BUILD_PLAN.md`, section 4 Steps 1–10, with the section 5 tests. Every section 6 acceptance item passes (table in section 4). This folder is not a git repo and nothing was committed; the owner reviews and commits everything, in both folders. post-agent's part (Step 6 only) is in `../post-agent/HANDOFF.md`.

**State:**
- All 10 steps are done.
- tsc, lint, 681 unit + eval tests, and E2E 2/2 against both the fake and the real post-agent are green.
- Four places where the plan and the code did not line up were put to the owner before building; the rulings are in section 1.
- Open items, mostly owner review points, are in section 6.

---

## 1. Owner rulings this round (asked before building)

| Question | Ruling |
|---|---|
| Step 2's "the brief's Accounts footer" does not exist in the code, and the Strategist prompt must never carry competitor handles. Where does it go? | An `Accounts:` line on the **`batch_plan`** and **`next_post_ready`** chat messages. |
| With `hashtagSearchEnabled` on, which Scout pipeline runs? | The **whole v1 path unchanged**: `competitorOutlier`, hashtag velocity and `mergeTopSignals`, with the tagger's relevance as `brandFit`. The shipped age-fair pipeline runs only when hashtags are off. |
| May `strategist.prompt.ts` change for Step 9's 24h comparison? It was frozen last round. | **Only the focus lines** ("The post this plan follows up"). `STRATEGIST_SYSTEM_PROMPT` is unchanged, and its pinned test still passes. |
| Manual-add cap of 15 vs. the approve cap of 30 | **Keep both as written.** `addCompetitor` keeps `MAX_COMPETITOR_HANDLES = 15`, counting all handles. `approve_suggestion` refuses at 30 total. |

## 2. What changed, by step

**Step 1: Meta client (A).**
- Business Discovery's `MEDIA_FIELDS` now include `view_count` and `media_product_type`. Both are optional in zod, and `MetaMedia.viewCount` / `mediaProductType` are null when absent (never 0).
- `mediaFamilyOf()`: REEL for `media_product_type == REELS`, or for a VIDEO with no product type. Everything else is IMAGE (a FEED video included, per the plan).
- **Deviation to review:** hashtag `top_media` keeps its old field list (`HASHTAG_MEDIA_FIELDS`). The plan says the hashtag path runs unchanged, and the two new fields are Business Discovery's; I could not confirm `top_media` accepts them.

**Step 2: age-fair score (B), in `ranking.pure.ts`.**
- `ageFairOutlier(post, accountPosts, now, { followersCount })` follows rules 1–6 as written:
  - too_new under 6h;
  - mature pool: ≥ 7 days, same family, the post itself excluded;
  - Reels on views with ≥ 5 mature Reels that have views, else engagement against all mature Reels;
  - images on likes + comments, or comments only when the account hides likes anywhere;
  - too_little_history under 5;
  - `viewRate` only when views and followers both exist.
- `competitorOutlier`, `hashtagVelocityScore` and `mergeTopSignals` are kept.
- **Shipped pipeline** (`rankShippedSignals`, and `TrendScoutService.rankShipped`): score → keep ≥ 2.0 → tag only those → relevance filter → rank by multiple × relevance. On a tie, a captioned post ranks above a `relevanceUnknown` one. Top 15 are selected. The kept list is stored (it used to be every candidate); the selected ones go to the Strategist.
- **Accounts note:** `unscoredFamilies` + `accountsFooter` produce e.g. `Accounts: @x: images not scored, too little history.` It reaches the batch plan through `BatchPlan.stage1.unscored`, and next-post through `brief.source.unscored` and the handoff. A reused Scout run shows the last fresh run's list (`marketing_system_state` key `scout.unscored.<brandId>`).

**Step 3: hashtags off by default (C).**
- New `Brand.hashtagSearchEnabled` (default false). Off means **zero** Hashtag Search calls and no hashtag budget: the hourly reservation counts only competitors.
- It is settable with `PATCH /brands/:id/marketing { hashtagSearchEnabled }`; a non-boolean is 400. Settings return it.

**Step 4: tagger + relevance on the cheap model (D, F).**
- **New env `AI_TAGGING_MODEL`**, default `claude-haiku-4-5-20251001`, documented in `.env.example`. Calls carry a per-call `model` through `AiService`; the Strategist and Writer still use `AI_MODEL`.
- **`AgentRun.model`:** the Scout, Analyst and Feedback runs record the model the tagger reports, and their token usage. The stages now pass their `RunHandle` down.
- **`AnthropicProvider`:** honours `input.model`, and omits `output_config.effort` for models that reject it (Haiku 4.5 returns a 400 on `effort`; checked against the Claude API reference). The client is injectable for tests.
- **`PostTaggerService`** replaces the Jev-backed `PostTagger`:
  - One structured call per batch of ≤ 25 captions. The prompt is in `prompts/tagger.prompt.ts`, and the schema is `TaggerOutputSchema`.
  - Each item is checked against the brand's pillars + `other` and a 0..1 relevance. Invalid items are retried once as a mini-batch, then become `other` / 0.5.
  - A failed call is retried once; the second failure throws `TaggingFailedError`, and the stage fails per the failure table.
  - Captions under 5 words (after removing emoji, @handles and #tags) are **not sent at all**: relevance 0.5, `relevanceUnknown`.
  - `TagCache` is read before tagging and written after. It holds labels only, and pillar changes invalidate it through the key.
  - Known media formats are passed as `known_format` and win over the model's.
  - Long captions are cut to 1000 characters (opening + close).
  - No embeddings are used.
- **Relevance filter:** a signal is dropped when `topic_pillar == other` and relevance < 0.3.
- The Analyst tags the brand's own posts through the same service, with cache key `postos:<variantId>`.

**Step 5: gate brand check (F, I).**
- `GateService` makes one structured call per draft on `AI_TAGGING_MODEL`, with the prompt in `prompts/brand-check.prompt.ts`.
- The model returns a per-variant PASS / REVISE(reason) / REJECT(reason), and `combineBrandCheck` takes the worst.
- Model unavailable (provider errors, schema mismatch) or an answer missing a variant → `skipped`, never `passed`.
- The gate's AgentRun records the model and tokens.
- **Deleted:** `src/clients/decision/` (`decision.client.ts`), its `ClientsModule` wiring, and `DECISION_BASE_URL` / `DECISION_API_KEY` / `DECISION_MODEL` from env validation, config and `.env.example`. `deploy/README.md` now says the old SSM parameter is no longer read.

**Step 6: `jevCheck` → `brandCheck` (I).**
- On the wire: `postos-api.types.ts`, `briefs.pure.ts`, `gate.pure.ts` and handoff.
- The fake post-agent and `post-agent-rules.ts` now refuse `jevCheck` as an unknown field. The driver gained `DraftView.brandCheck`; harness and `docs/postos-service-api.md` updated.
- Prisma here: `PostBrief.brandCheck @map("jevCheck")` and enum `BrandCheckStatus @@map("JevCheckStatus")`. This is the same column and generates no SQL.
- `SCOUT_DECISION_CONCURRENCY` became `SCOUT_TAGGING_CONCURRENCY`, so the acceptance grep for `DECISION_` stays empty.

**Step 7: suggested competitors (E).**
- **`SuggestedCompetitorService` (scan):** each Scout run parses `@handles` from competitor captions of posts in the last 30 days, in memory. It skips email addresses, the brand's own handles (its SocialAccount handles) and tracked competitors.
- **Upserts:** QUEUED rows; `mentionCount` is incremented and `distinctCompetitors` takes the max over the 30-day window.
- **Promotion:** at ≥ 2 distinct competitors, highest count first, while fewer than 5 are SUGGESTED. Each promotion is validated with one Business Discovery call through `MetaCallThrottle`. Personal or not-found → INVALID with `recheckAfter` +30 days. A spent budget leaves the handle QUEUED.
- **Chat:** `3 accounts your competitors keep tagging: @a, @b, @c. Add them?` (kind `competitor_suggestions`).
- **New master-agent tools** (also in the master prompt):
  - `approve_suggestion(username)` creates a `CompetitorHandle` with `source = SUGGESTED` and sets APPROVED. At 30 tracked accounts it is refused with exactly "You're tracking 30 accounts; remove one to add @x", and the handle stays SUGGESTED.
  - `dismiss_suggestion(username)` sets DISMISSED, and the handle is never suggested again.

**Step 8: snapshots (G).**
- Every fresh Scout run, on both paths, writes one `CompetitorMediaSnapshot` per fetched competitor media (`SignalStore.saveSnapshots`): counts, family and age only.
- **Cleanup:** `SignalStore.deleteCreatedBefore` drops signals, snapshots and `TagCache` rows older than 90 days.
- **Removal:** removing a competitor or brand deletes its snapshots through the database cascade; the E2E checks this on Postgres.
- Nothing reads the snapshots; a test guards that only `signal-store.service.ts` touches the model, and only to write and delete.

**Step 9: own post at 24h (H).**
- **Watch job snapshot:** the job now reads the published posts *before* applying the pile-up guard. It writes an `OwnPostSnapshot` (views, likes + comments, `ageHours`) the first time a variant is seen at ≥ 24h **with analytics**. That happens before NEXT_POST is enqueued, and also when the guard skips. The unique variant id prevents duplicates.
- **Analyst comparison:** `PerformanceAnalystService` compares the focus post's snapshot with the median of the same account's earlier snapshots of the same family (`compareAt24h`). With fewer than 5 earlier snapshots it uses the lifetime path, labelled "early data", and the Strategist's focus line says which.
- `views` now comes through `toPostStats`.
- No post-agent change.

**Step 10: TODOS.md.**
- The Jev / Meta-terms item is rewritten to the plan's wording.
- The P2 "Scout v1.1: same-age baselines" item is added with the plan's text.
- The eval re-record item now also names the tagger and brand-check recordings.

**Data model.** One new additive migration, `prisma/migrations/20261007000000_scout_v2/migration.sql`; no existing migration was edited.
- New columns: `TrendSignal` (`viewCount`, `mediaProductType`, `viewRate`, `relevance`, `relevanceUnknown`), `Brand.hashtagSearchEnabled`, `CompetitorHandle.source`.
- New tables: `SuggestedCompetitor`, `CompetitorMediaSnapshot`, `OwnPostSnapshot`, `TagCache`.
- New enums: `SuggestedCompetitorStatus`, `MediaFamily`.
- Every foreign key to the brand (and the snapshot's to its competitor) is `ON DELETE CASCADE`.
- There are no caption, text-body, embedding or vector columns; a test checks the migration.

## 3. Files changed

**New (source):**
- `prisma/migrations/20261007000000_scout_v2/migration.sql`
- `src/marketing-loop/tagging.pure.ts`, `suggestions.pure.ts`, `own24h.pure.ts`
- `src/marketing-loop/prompts/tagger.prompt.ts`, `prompts/brand-check.prompt.ts`
- `src/marketing-loop/services/suggested-competitor.service.ts`

**Modified (source):**
- `.env.example`, `deploy/README.md`, `docs/postos-service-api.md`, `TODOS.md`, `prisma/schema.prisma`
- `src/agents/master/master.prompt.ts`
- `src/ai/interfaces/ai-provider.interface.ts`
- `src/ai/providers/anthropic.provider.ts`, `mock.provider.ts`, `mock-marketing.fixtures.ts`
- `src/clients/clients.module.ts`, `meta/meta-graph.client.ts`, `postos/postos-api.types.ts`
- `src/config/configuration.ts`, `env.validation.ts`
- `src/marketing-loop/`:
  - `agents/`: `gate.service.ts`, `handoff.service.ts`, `performance-analyst.service.ts`, `post-tagger.service.ts` (rewritten), `trend-scout.service.ts`
  - `briefs.pure.ts`, `dto/marketing.dto.ts`, `gate.pure.ts`, `labels.ts`, `marketing-loop.module.ts`, `marketing.constants.ts`, `marketing.schemas.ts`, `ranking.pure.ts`, `stage1.pure.ts`, `stage1.runner.ts`
  - `jobs/`: `batch-plan.job.ts`, `job-text.ts`, `maintenance.jobs.ts`, `next-post.job.ts`, `watch.job.ts`, `write.job.ts`
  - `prompts/strategist.prompt.ts` (focus lines only, per the ruling)
  - `services/`: `batch-plan.service.ts`, `brief.service.ts`, `marketing-brand.service.ts`, `marketing-chat.service.ts`, `signal-store.service.ts`, `system-state.service.ts`
  - `tools/marketing-loop.tools.ts`

**New (tests):**
- `test/unit/`: `marketing-scout-v2.spec.ts` (11), `marketing-tagger.spec.ts` (16), `marketing-brand-check.spec.ts` (4), `marketing-suggestions.spec.ts` (11), `marketing-own-24h.spec.ts` (8), `marketing-cost.spec.ts` (3)
- `test/eval/`: `scout-eval-harness.ts`, `tagger-eval.spec.ts` (8), `brand-check-eval.spec.ts` (7)
- `test/eval/tagger/{fixtures,recordings}/` (2 + 2 JSON) and `test/eval/brand-check/{fixtures,recordings}/` (5 + 5 JSON)

**Modified (tests):**
- `test/e2e/marketing-loop.e2e.ts`
- `test/eval/eval-harness.ts`, `live.eval.ts`
- `test/support/`: `fake-post-agent.ts`, `fake-prisma.ts`, `marketing-fakes.ts`, `marketing-harness.ts`, `post-agent-driver.ts`
- `test/unit/`: `marketing-agents`, `-clients`, `-controller`, `-failure-table`, `-gate`, `-handoff`, `-loop-flow`, `-postos-client`, `-ranking`, `-write`, and `master.agent` (all `.spec.ts`)

**Test changes worth reading:**
- **Fake media:** `fakeMedia` now gives three viral posts by default (`DEFAULT_VIRAL = [1, 4, 9]`, 6× likes), so the shipped pipeline has outliers to find. Captions are unchanged.
- **FakeAi:** reports the model the call asked for, and sizes usage from the prompt and answer (about 4 characters a token) so the cost tests read real numbers.
- **E2E `trendSignal.count > 15`:** this assertion described v1, which stored every candidate. With hashtags off it is replaced by: every stored signal is COMPETITOR and ≥ 2×, relevance is set, there are no hashtag calls, and the tag cache is filled. The E2E also now checks `brandCheck: passed` on every draft, the 24h `OwnPostSnapshot`, and the snapshot cascade.
- **`toPostStats`:** 5 exact-output tests gained the new `views` key.

## 4. Commands and results (final state)

Environment used for the checks:
- Node 22, `corepack pnpm@11`.
- Finch containers already running from the previous round: `postos-mkt-pg` on 55432, `postos-pa-pg` on 55433, Redis on 56379.
- `/tmp/pa-test-env.sh` (post-agent test env; not a dotenv file).
- No `.env` file was read or created.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p tsconfig.json` | exit 0 |
| `corepack pnpm@11 lint` (`--max-warnings 0`) | exit 0, no problems |
| `corepack pnpm@11 test` | 46 suites, **681 passed** (592 before this round; 12 retired cases, 101 new) |
| `E2E_DATABASE_URL=…55432/postos_e2e corepack pnpm@11 test:e2e` (fake post-agent) | **2/2 passed** |
| Same, with `E2E_POSTOS_CONTROL_URL=http://127.0.0.1:4301` (real post-agent harness, stopped with `curl -X POST …/shutdown`) | **2/2 passed** (run after Step 6, and again as the final acceptance run); no `pk_` key in either log |
| `grep -rn "jevCheck\|DecisionClient\|DECISION_" src` | no matches |
| Measured cost (from AgentRun tokens, Haiku 4.5 at $1 / $5 per MTok) | Scout tagging, worst case (30 competitors, every outlier caption at the 1000-character clip): **$0.0387** per run (25,687 in / 2,606 out). A daily rerun on the same posts: $0 (cache). Brand check on a three-variant draft near the caption limits: **$0.0018** (1,634 in / 42 out). |
| `pnpm eval:live` | **not run**: no `AI_API_KEY` here, and `.env` may not be read. Left for the owner (TODOS P1). |
| post-agent (Step 6) | typecheck/lint 0, 806 unit, 200 e2e, `openapi:check` up to date; see its HANDOFF |

## 5. Acceptance (section 6)

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | marketing: tsc, lint, test, both E2E flows (fake + real post-agent) green | **PASS** | Section 4: tsc and lint exit 0; 681 tests; E2E 2/2 fake and 2/2 real (per-post loop and batch of 3), with `brandCheck` asserted on the wire |
| 2 | post-agent: typecheck, lint, test, test:e2e, openapi:check green | **PASS** | 806 unit, 200 e2e, `openapi.json is up to date` (`../post-agent/HANDOFF.md`) |
| 3 | `jevCheck\|DecisionClient\|DECISION_` greps empty | **PASS** | marketing `src`: no matches. post-agent `apps/api/src`: no matches outside `src/generated/`, the gitignored generated Prisma client that carries the `@map("jevCheck")` column name. In `schema.prisma` only the allowed `@map("jevCheck")` / `@@map("JevCheck")` remain. |
| 4 | No captions or embeddings stored anywhere new | **PASS** | The migration adds only counts, labels, ids, handles, `mediaProductType` and `source`. Its only TEXT columns are `mediaId` ×2, `mediaProductType`, `postosVariantId`, `source` and `username`, with no caption, embedding or vector (test in `marketing-scout-v2.spec.ts`). Captions live only in memory and in the tagging request. |
| 5 | HANDOFF.md in each folder, zips without node_modules, dist, coverage, .env* (keep .env.example) | **PASS** | This file and `../post-agent/HANDOFF.md`; zips in `~/Desktop/postos/` (section 8) |

## 6. Unfinished items, decisions to review, and why

1. **Eval recordings are hand-written seeds.** The 2 tagger and 5 brand-check recordings were written to the schema by hand, like the 10 existing Strategist/Writer ones. There was no key to run `pnpm eval:live`, which now also re-records these on `AI_TAGGING_MODEL`. Until then the evals prove the checks work, not that the prompts do (TODOS P1). The Strategist focus lines changed (approved), so re-run the Strategist eval too.
2. **Breaking rename on post-agent's API.** `jevCheck` → `brandCheck` is a field rename on `/api/v1/service/...` drafts and on the post DTOs, done in place rather than as a new API version, as the plan says (the frontend does not read it). Both sides have to deploy together. An old marketing agent sending `jevCheck` now gets 400 VALIDATION_FAILED.
3. **Interpretations, flagged:**
   - Hashtag `top_media` fields are unchanged (Step 1).
   - Short captions are not sent to the model at all, so their hook and CTA labels are the fallback `story` / `none`.
   - An item that is still invalid after its retry is `other` / 0.5 with `relevanceUnknown: false`, as the plan says; only short captions are "unknown".
   - The relevance-filtered signals are not stored.
   - Suggested-competitor `mentionCount` grows every run that sees a mention, so a post re-read daily counts again; it is used only for the "highest count first" order.
   - The brand's own handle comes from its SocialAccount handles; post-agent reports no Instagram username.
4. **24h snapshots, edge cases.**
   - A snapshot is written only once post-agent has analytics for the variant: zero counts before the first sync would poison the baseline.
   - Right after a brand links, its posts from the last 7 days get first-sight snapshots older than 24h; their `ageHours` records it, but the comparison does not filter by age.
   - The comparison uses the same post-agent account's earlier snapshots only, as the lifetime path does. For a multi-platform brand, a pool across accounts would mix platforms.
5. **Caps.** Per the ruling, manual add still refuses at 15 handles counted across both sources. So after approving suggestions up to 15+, adding by hand is refused while approving still works up to 30.
6. **Model list for `effort`.** `acceptsEffort` keeps a short denylist (Haiku, Sonnet 4/4.5, Opus 4/4.1, Claude 3). If `AI_TAGGING_MODEL` changes to another model without effort support, extend it.
7. **Costs are estimated, not billed.** FakeAi counts about 4 characters per token, and the real tokenizer may differ by ±20%. The worst-case Scout run still has room under $0.05. A REVISE costs a second brand-check call for that draft (about $0.004 at the measured size).
8. **Retention.** `SuggestedCompetitor` (handles only) and `OwnPostSnapshot` (the brand's own data) have no 90-day cleanup; the plan asks it only for the snapshots and `TagCache`. Both go with the brand.
9. **Local environment changes.** None outside this folder and post-agent except the disposable test databases. The marketing `postos_e2e` database got the new migration through the E2E's `migrate deploy`. In post-agent's local database (55433), one previously pending migration (`20261001115607_add_threads_bluesky_mastodon`, additive) was applied so its baseline tests could run. `npx tsc` left `dist/tsconfig.tsbuildinfo` (gitignored, not zipped).
10. **Still open from earlier rounds:** see the appendix, section 6: the Strategist system-prompt line on `proposeSchedule`, multi-platform Instagram windows, the master agent's `create_post_draft`, member-removal revocation, leftover publisher schema, and `Dockerfile.lambda`'s `npm ci`.

## 7. How to verify

1. `corepack pnpm@11 install --frozen-lockfile`, then `DATABASE_URL=postgresql://x@localhost:1/x npx prisma generate`.
2. Static checks and tests: `npx tsc --noEmit -p tsconfig.json`, then `corepack pnpm@11 lint`, then `corepack pnpm@11 test`.
3. E2E with the fake post-agent: `E2E_DATABASE_URL=postgresql://postos:postos@localhost:55432/postos_e2e corepack pnpm@11 test:e2e`. The database must be disposable and named `*e2e*`.
4. E2E with the real post-agent, as `deploy/README.md` "Cross-repo E2E" describes:
   - Start the harness in `../post-agent/apps/api` with `pnpm exec vitest run --config ./vitest.config.marketing-e2e.ts`.
   - Wait for `MARKETING_E2E_READY`, then run step 3 with `E2E_POSTOS_CONTROL_URL=http://127.0.0.1:4301`.
   - Stop the harness with `curl -X POST http://127.0.0.1:4301/shutdown`.
5. Evals against the real model (owner): `AI_PROVIDER=anthropic AI_API_KEY=… pnpm eval:live`. Review the recording diffs before committing them.

## 8. Zips

- `~/Desktop/postos/postos-marketting-scout-v2.zip`
- `~/Desktop/postos/post-agent-scout-v2.zip`

Both leave out `node_modules`, `dist`, `coverage`, every `.env*` except `.env.example` (and post-agent's `env.example`), and the gitignored `*.tsbuildinfo` build caches. post-agent's zip also leaves out the gitignored generated Prisma client (`apps/api/src/generated/`); `prisma generate` rebuilds it.

---

# Appendix: the previous handoff (marketing loop, P1–P6), kept for reference

## HANDOFF: marketing-agent, 2026-10-07 (previous round)

The PostOS marketing agent is built to `docs/BUILD_PLAN.md`; `docs/designs/marketing-agent-loop.md` has the reasoning. This folder is not a git repo and nothing was committed. The owner reviews and commits everything, in both folders.

**State:**
- P1–P6 and the owner decisions are done.
- Every check is green in both repos, and the final §11 acceptance audit passed all four items (table in section 4).
- One known gap is intentionally left: the Strategist prompt was not changed, by owner ruling. See section 6.

---

## 1. Changes since the last report

The last report covered P1–P5: the service API in post-agent, the marketing loop, the contract reconciliation, and the cross-repo E2E. This round covered owner decisions (a)–(d), P6, the polish items, and getting `tsc` and lint green.

### Owner decision (a): post-agent proposes the posting time
- `src/marketing-loop/briefs.pure.ts`: `buildServiceDraftRequest` sends `proposeSchedule: true` when a brief has no Strategist time. It sends `scheduleAt` otherwise, and never both. This applies to next-post and batch drafts.
- `src/clients/postos/postos-api.types.ts`: `proposedSchedule` is typed (`PostosProposedSchedule`). `postos-api.client.ts` has comments only.
- `test/support/fake-post-agent.ts` and `post-agent-rules.ts`: the contract fake proposes the same slot as the real post-agent. That means:
  - the same `social_media.json` windows and gaps;
  - the 14-day horizon and 15-minute lead;
  - both busy sources (scheduled/publishing posts, and awaiting-approval drafts that already hold a proposed time);
  - the per-client lock;
  - `scheduleAt` winning, and validate ignoring the flag.
- `test/support/post-agent-driver.ts`: `DraftView.scheduledAt` is added, and the client timezone comes from the harness.
- `test/e2e/marketing-loop.e2e.ts`: new `expectProposedTime`. The next-post draft and each of the 3 batch drafts must have a proposed time inside every variant platform's posting window, in the client timezone. No existing assertion changed.
- **The Strategist prompt is NOT changed**, per the owner (see section 6).

### Owner decisions (b)–(d)
- **(b)** `GET …/service/…/posts/drafts/:postId` (draft status) is kept and documented:
  - in `docs/BUILD_PLAN.md` §4.3 and §4.7, with why the watch job's pile-up guard needs it;
  - in `docs/postos-service-api.md`.

  post-agent has the full key, scope and 404 test matrix for it.
- **(c)** `TODOS.md` P2: "Call revokeForMember from post-agent's member-removal flow when it is built."
- **(d)** `AI_API_KEY` is not set in this environment, so `pnpm eval:live` could not run. `TODOS.md` gains the P1 item "Re-record all 10 eval fixtures with pnpm eval:live before the first production deploy (recordings are hand-written seeds)."
- `docs/BUILD_PLAN.md` §9 and §11.2 now read "with an image and a proposed time".

### P6: copied publisher retired (BUILD_PLAN §8)
- **Deleted:** the publisher, the publisher agent, the publishing queue processor, the publish route DTO, and their tests. The full list is in section 5.
- **`post_agent` tool:** the actions are now only `list_connected_accounts`, `get_platform_rules` and `create_post_draft`. `publish_post` and `publish_marketing_content` are gone.
- **`DraftsService`:** `checkPublishEligibility` and the fake-publisher hook are removed. Drafts no longer load stored tokens.
- **Master agent and prompt:** the PublishingService dependency is gone. The prompt says plainly that the agent cannot publish or schedule, and points to `request_batch` for PostOS approval.
- **Routes:** `POST /content/:id/publish` and `SendMessageDto.fakeOutcome` are removed.
- **Queues:** the `publishing` queue, `JOB_PUBLISH_CONTENT` and `PublishJobData` are removed. A stray `publishing` message now fails as permanent, so SQS drops it.
- **Config:** the `publishing` section and `agent.requireConfirmation` are removed. These env vars are no longer read:
  - `SQS_PUBLISHING_URL` (removed from `.env.example`)
  - `FAKE_PUBLISHING_PLATFORMS`
  - `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI`, `LINKEDIN_API_VERSION`, `LINKEDIN_DEFAULT_VISIBILITY`
  - `AGENT_REQUIRE_CONFIRMATION`
  - `TOKEN_ENCRYPTION_KEY`, `TOKEN_ENCRYPTION_KEY_VERSION`

  Unknown env keys are stripped, so a deployment that still sets them boots.
- **CryptoModule:** retired. PublishingService was its only user, and `env.validation.ts` held a **hardcoded default encryption key** for it. That default is gone from source.
- **`src/social/platform-spec`: kept.** The master agent's `create_post_draft` and `get_platform_rules` still import it, and neither publishes. TODOS.md P3 lists the importers and the decision needed.

### Polish
- **Image choice only where an image goes out.**
  - `set_image_source` and both brief image-upload endpoints (presign and complete) refuse a post with no Instagram variant. The refusal is HTTP 409, naming the post and its platforms.
  - The batch-plan chat message names which posts get an image.
  - Files: `tools/marketing-loop.tools.ts`, `services/batch-plan.service.ts`, `image/brief-image-upload.service.ts`, `marketing.controller.ts`, `jobs/batch-plan.job.ts`.
- **Broken-link alert `postos_link_broken`.**
  - When post-agent answers 404 WORKSPACE_NOT_FOUND or CLIENT_NOT_FOUND, the gate, handoff and watch raise one alert per job.
  - The brief outcome is unchanged, and the alert never includes a key.
  - Files: `postos-refusal.ts`, `services/alert.service.ts`, `agents/gate.service.ts`, `agents/handoff.service.ts`, `jobs/watch.job.ts`, `jobs/write.job.ts`.
  - The alert is documented in `deploy/README.md`.

### Typecheck and lint green
- **Root cause:** `fastify` and `@jest/globals` were transitive-only under pnpm, so their types were `any`. `package.json` now lists `"fastify": "5.12.4"` (pinned to match `@nestjs/platform-fastify@12.0.3`) and `"@jest/globals": "^30.5.2"`.
- **`pnpm-lock.yaml`:** gets those two entries, plus pnpm's own rewrite of `ajv-formats@3.0.1`. The versions are unchanged.
- **Typing fixes** (no behaviour change, no `eslint-disable` or `@ts-ignore`):
  - `test/unit/queue.spec.ts` and `test/unit/rate-limit.spec.ts`: typed SDK mocks.
  - `src/agents/tools/marketing-agent.tool.ts`: `Partial<Copy>` and `catch (err: unknown)`.
- **`nest build`** now succeeds. It used to fail on the fastify imports.

### Integration
- The harness reports its client timezone; the driver no longer hardcodes UTC.
- `AlertService` is a required dependency of the watch job again, and `test/support/marketing-harness.ts` passes it in.
- The write job reuses `USER_IMAGE_RULES`.
- `batch-plan.service.ts` uses the existing platform labels from `src/config/platform.config.ts`.
- `content-validator.service.ts` no longer strips the dead `_fake` key.
- The master prompt's `set_image_source` line says only posts with an Instagram version carry an image.

**New test files:** `test/unit/marketing-image-choice.spec.ts`, `test/unit/marketing-link-broken.spec.ts`. Tests: 567 → 592 (19 + 4 tests of deleted code removed, new ones added).

## 2. How to verify

1. Run the unit and eval suite, and the static checks:
   - `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@11 test` (unit + eval; needs the script's `--experimental-vm-modules`, so never run bare `jest`)
   - `npx tsc --noEmit -p tsconfig.json`
   - `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@11 lint`
2. Run the E2E against the fake post-agent: `E2E_DATABASE_URL=postgresql://postos:postos@localhost:55432/postos_e2e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@11 test:e2e`. The database must be a disposable one whose name contains "e2e", because the test truncates its tables.
3. Run the E2E against the real post-agent, as in `deploy/README.md` "Cross-repo E2E":
   - Start the post-agent harness in the background: `cd ../post-agent-main/apps/api && pnpm exec vitest run --config ./vitest.config.marketing-e2e.ts`.
   - Wait for `MARKETING_E2E_READY control=http://127.0.0.1:4301`.
   - Run step 2 with `E2E_POSTOS_CONTROL_URL=http://127.0.0.1:4301` added.
   - Stop the harness with `curl -X POST http://127.0.0.1:4301/shutdown`. Never use Ctrl-C: it skips the cleanup.

## 3. Commands run and their results (final state)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p tsconfig.json` | exit 0, 0 errors (21 before this round) |
| `corepack pnpm@11 lint` (eslint, `--max-warnings 0`) | exit 0, 0 errors, 0 warnings (151 problems before this round) |
| `corepack pnpm@11 test` | 38 suites, **592 passed** |
| `corepack pnpm@11 build` (`nest build`) | exit 0; `dist/` has no publishing or crypto code |
| fake-mode E2E | 2/2 passed |
| cross-repo E2E against the real post-agent | 2/2 passed, twice in the integrate step, twice in the fix step, twice in the audit; every run used a fresh harness and stopped with `/shutdown`; no `pk_` key in any log |
| §9 coverage sweep (`jest --json`, 13 specs + eval) | 234/234 passed; all 42 §9 bullets map to a passing test |
| prompt guard: `cmp` strategist.prompt.ts and writer.prompt.ts against the pre-round snapshot | identical |
| post-agent (for item 1) | typecheck and lint exit 0; 754 unit; 195 e2e; `openapi:check` up to date |

## 4. §11 acceptance audit (independent, read-only auditor)

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | All §9 tests green in both repos, plus post-agent typecheck, lint and openapi:check | **PASS** | **post-agent:** typecheck/lint exit 0, 754 unit, 195 e2e, openapi:check up to date. **marketing:** 592 unit+eval, tsc/lint exit 0, E2E 2/2. Every §9 bullet maps to a passing test. 13 tests were spot-checked by reading their assertions (hidden-likes ranking, every illegal transition throws, handoff 422 and 5xx paths, outbox in the same transaction as GATED, USER_UPLOAD never generates). |
| 2 | Published post + 24h (simulated) → one next-post draft with an image and a proposed time; chat asks "create more?" | **PASS** | **Fake:** at 23h there is no draft and no AnalyzedPost; at 25h there is exactly one draft, with 1 READY image and a proposed time in the Instagram window. **Real post-agent:** read-only SQL caught the draft before approval: AWAITING_APPROVAL, source MARKETING_AGENT, no conversation, `scheduledAt` 2026-10-07T11:00Z (Wed 11:00, an Instagram slot), one READY image/jpeg 1024x1280. The brief had no Strategist time, so the slot came from `proposeSchedule`. The chat message asks "Want me to create and schedule more? How many?" |
| 3 | Batch of 3 → plan → approve → 3 drafts, no duplicates on retry | **PASS** | Plan AWAITING_APPROVAL → approve → 3 drafts at Wed 11:00, Wed 18:00 and Thu 11:00 (distinct, ≥240 min apart), each with one READY JPEG. Every SQS message was redelivered: still 3. A simulated crash-after-POST brief replays 200 `created:false` with the same post. One post per idempotency key; the global duplicate count is 0. |
| 4 | Nothing in marketing-agent publishes; no API key works on a non-/service route | **PASS** | **marketing outbound calls:** only the Meta client's GET reads (`meta-graph.client.ts:261-273`), Jev, PostosApiClient on `/api/v1/service/...` (`postos-api.client.ts:171-173`) and the Cloudflare image worker. **Absent:** no `media_publish`, `/feed`, `/photos`, LinkedIn or X hosts, `schedulePost`, publish route or publishing queue, and no decrypt. `src/publishing`, `src/agents/publisher` and `src/common/crypto` are gone, and so is their compiled output in `dist/`. **post-agent:** AuthGuard reads only the cookie, and ApiKeyGuard sits only on the 3 service controllers. The sweep test passes (24/24). |

Proof that nothing can publish (grep of `src`, from the P6 step):
```
$ grep -rnE 'graph\.facebook\.com|media_publish|/feed|/photos' src
src/clients/meta/meta-graph.client.ts:264:    const base = (this.options.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '');   <- read-only GET client (Business Discovery, hashtag search, debug_token)
$ grep -rnE 'api\.linkedin\.com|rest/posts|ugcPosts|v2/assets|registerUpload' src        -> no matches
$ grep -rnE 'api\.x\.com|api\.twitter\.com|2/tweets|upload\.twitter|media/upload\b' src  -> no matches
$ grep -rnE 'schedulePost\(|publishPostNow|publishVariant|deliver\(|\.schedule\(' src    -> no matches
$ grep -rnE 'PublisherRegistry|FakePublisher|LinkedInPublisher|PublishingService|PublishingModule|PublishingProcessor|PublisherAgent|QUEUE_PUBLISHING|publish_post|publish_marketing_content' src -> no matches
$ grep -rnE '\bpublish\(' src   -> only the SQS queue publisher (src/queues/queue.publisher.ts, marketing-queue.ts, content.service.ts)
```
After CryptoModule was retired, `grep -rn 'CryptoService\|decrypt(' src` finds nothing.

## 5. Deleted files

**This round (20 files):**
- `src/publishing/compute-post-status.pure.ts`
- `src/publishing/publish.error.ts`
- `src/publishing/publisher.registry.ts`
- `src/publishing/publishers/fake.publisher.ts`
- `src/publishing/publishers/linkedin-text.pure.ts`
- `src/publishing/publishers/linkedin.publisher.ts`
- `src/publishing/publishing.module.ts`
- `src/publishing/publishing.service.ts`
- `src/publishing/publishing.types.ts`
- `src/publishing/strip-fake.helper.ts`
- `src/agents/publisher/publisher.agent.ts`
- `src/agents/publisher/publisher.prompt.ts`
- `src/queues/processors/publishing.processor.ts`
- `src/content/dto/publish-content.dto.ts`
- `src/common/crypto/crypto.module.ts`
- `src/common/crypto/crypto.pure.ts`
- `src/common/crypto/crypto.service.ts`
- `src/common/crypto/index.ts`
- `test/unit/publishing-pure.spec.ts`: 11 tests of `computePostStatus`, `classifyHttpError` and `escapeLinkedInText`, all deleted code.
- `test/unit/crypto.service.spec.ts`: 4 tests of the deleted encrypt/decrypt.

**Test cases removed from kept files**, all of deleted behaviour, each replaced by a "this is gone" test:
- `drafts.service.spec.ts`: publish eligibility (1).
- `agents-and-config.spec.ts`: the PublishingService.schedule block (4). The baseline TS2554 was in this block.
- `master-agent-tools.spec.ts`: the `publish_post` and `publish_marketing_content` dispatch (2).
- `api.spec.ts`: the editor-can't-publish route check (1).

**Earlier in the build:** `prisma/migrations/20261004000000_conversation_tables_catch_up/` (the owner said no to shipping it).

## 6. Unfinished items, and why

1. **Strategist prompt line 65 is stale, kept on purpose.** It still says that without a `suggestedLocalTime` "post-agent proposes no time". Since decision (a), the code sends `proposeSchedule: true` and post-agent proposes one. The owner ruled the prompt must not change, so it was restored when an agent edited it. The pinned test `the Strategist prompt` in `test/unit/marketing-agents.spec.ts` asserts the current wording. To change it: the owner picks the wording, then update that test and run `pnpm eval:live`.
2. **Evals never re-recorded.** `pnpm eval:live` has not run, because there is no `AI_API_KEY` here and no `.env` may be read. All 10 recordings are hand-written seeds (TODOS P1).
3. **No proposed time for multi-platform Instagram drafts.** Instagram's windows (11:00/18:00) overlap with no other platform's (LinkedIn 08/10/12, Facebook 09/13, X 09/12/17). Under the decided one-time-per-post rule, IG+FB, IG+X and IG+LinkedIn drafts all get `proposedSchedule: null`, and a next post copies its source post's platforms. Owner: change the windows in post-agent's `social_media.json` or the rule.
4. **A rejected Strategist time leaves the draft with no time.** On `400 SCHEDULE_TIME_INVALID`, `withoutRefusedTime` (`src/clients/postos/postos-api.client.ts:217`) resends without `scheduleAt`. It could also send `proposeSchedule: true`. Owner question; a test pins the current behaviour.
5. **Master agent `create_post_draft` is a dead end.** It writes local marketing-agent Post rows that nothing can approve and that never reach PostOS. Owner: route it (and `get_platform_rules`) through post-agent's service API, or remove both. After that, `src/social/platform-spec` can be deleted (TODOS P3).
6. **Member-removal revocation** waits for post-agent's member-removal flow (TODOS P2). The guard already rejects a removed owner's keys.
7. **Leftover schema.** The publisher-only Prisma models (`Publication`, `PublishAttempt`, publishing statuses) and `SocialAccount.accessTokenEnc/refreshTokenEnc` remain. Removing them needs a new migration; never edit an existing one.
8. **Broken-link alert, small gaps.**
   - `getPost` returns null on every 404, so the watch's status-read alert branch is reachable only in a stubbed test. A broken link still alerts on the published-posts read.
   - Each SQS retry alerts again, so a broken brand can alert up to about 3 times an hour.
9. **Cross-repo E2E scope.** The harness client is UTC with one Instagram account, and the proposed time is checked against the window, not its date. Non-UTC zones and multi-platform proposals are covered by post-agent's own e2e and the fake.
10. **Pre-existing deploy issue.** `Dockerfile.lambda` runs `npm ci`, but the repo has `pnpm-lock.yaml` and no `package-lock.json`.
11. **Owner review before committing:**
    - `package.json` and `pnpm-lock.yaml`: two new direct deps and the ajv-formats normalisation.
    - The new migration `prisma/migrations/20261005000000_marketing_agent_loop`.
    - The deleted files above.
    - The E2E setup runs `prisma db push` on the disposable e2e database only, because `schema.prisma` declares tables that no migration creates (pre-existing drift).
