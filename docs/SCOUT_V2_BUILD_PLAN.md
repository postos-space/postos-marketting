# Scout v2: Build Plan (handoff)

This is the single source for building Scout v2. Every decision is already made; do not redesign. If the code contradicts this plan, stop and ask the owner.

- **Reasoning:** the owner has the design doc and eng-review ledger. You don't need them: everything you must build is here.
- **Builds on:** `docs/BUILD_PLAN.md` (the marketing loop, already built and passing). Everything there still holds unless this file changes it.

**Rules**
- **Do NOT run git** (no init, commit, push) and do not create repos. The owner does all git work.
- Never write secrets into source; only `.env.example` changes. Never read or create `.env` files.
- Tests never call real Meta or LLM APIs (use the existing fakes and the mock AI provider).
- post-agent changes follow `post-agent-main/.agent/rules/postos-rules.md` (Swagger on every change, regenerate `openapi.json`, never edit old migrations).
- Report after each phase.

**Folders**
- marketing-agent: `~/Desktop/postos-marketting/postos-marketting-merging 2`
- post-agent: `~/Desktop/post-agent-main` (only phase 6 touches it)

---

## 1. Why (in one paragraph)

The Scout found "trending" posts by likes + comments and by Hashtag Search. Hashtags don't carry the niche (viral posts with the same tag come from unrelated audiences), and for Reels the real success signal is **views** compared with **that creator's usual views**. Meta's Business Discovery returns `view_count`, but the client never asked for it. Jev (a paid classifier) is replaced by a cheap Claude model. The owner's definition of niche is **same audience**, so the competitor list is the core, and we grow it by suggesting accounts that competitors keep @mentioning.

## 2. What changes (summary)

| # | Change | Where |
|---|---|---|
| A | Fetch `view_count` and `media_product_type` | `src/clients/meta/meta-graph.client.ts` |
| B | New score `ageFairOutlier` replaces `competitorOutlier` in the Scout | `src/marketing-loop/ranking.pure.ts`, `agents/trend-scout.service.ts` |
| C | Hashtag Search off by default per brand | schema + `trend-scout.service.ts` |
| D | Relevance filter (from the tagging call) | `agents/post-tagger.service.ts`, `ranking.pure.ts` |
| E | Suggested competitors from @mentions | new `SuggestedCompetitorService` + chat tools |
| F | Remove Jev; tagging + brand check use `AI_TAGGING_MODEL` (Claude Haiku 4.5) | delete `src/clients/decision/`; tagger, gate, config |
| G | Store competitor view snapshots every run (data for a later version) | `services/signal-store.service.ts` |
| H | Own post at 24h compared with own posts at 24h (marketing agent records it) | WATCH job + `performance-analyst.service.ts` |
| I | Rename `jevCheck` → `brandCheck` everywhere | both repos |

## 3. Data model (marketing-agent, ONE new additive migration; never edit old ones)

- `TrendSignal`: add `viewCount Int?`, `mediaProductType String?`, `viewRate Float?`, `relevance Float?`, `relevanceUnknown Boolean @default(false)`.
- `Brand`: add `hashtagSearchEnabled Boolean @default(false)`.
- `CompetitorHandle`: add `source String @default("MANUAL")` (values `MANUAL` | `SUGGESTED`).
- New `SuggestedCompetitor`: `id`, `brandId`, `username`, `mentionCount Int`, `distinctCompetitors Int`, `status` (`QUEUED | SUGGESTED | APPROVED | DISMISSED | INVALID`), `firstSeenAt`, `lastSeenAt`, `recheckAfter DateTime?`, `@@unique([brandId, username])`. Handles only; never captions.
- New `CompetitorMediaSnapshot`: `id`, `brandId`, `competitorHandleId`, `mediaId`, `mediaFamily` (`REEL | IMAGE`), `ageHours Float`, `viewCount Int?`, `engagement Int`, `capturedAt`. Index `(brandId, competitorHandleId, capturedAt)`. Counts only. Deleted after 90 days (reuse the existing TrendSignal cleanup in `SignalStoreService`) and immediately when the competitor or brand is removed.
- New `OwnPostSnapshot`: `id`, `brandId`, `postosVariantId` (unique), `mediaFamily`, `views Int?`, `engagement Int`, `ageHours Float`, `capturedAt`.
- New `TagCache`: `brandId`, `mediaId`, `pillarSetVersion`, `labels Json`, `relevance Float`, `relevanceUnknown Boolean`, `createdAt`, `@@unique([brandId, mediaId, pillarSetVersion])`. Derived labels only, no captions. Same 90-day cleanup.

## 4. Build steps

### Step 1: Meta client (A)
- `MEDIA_FIELDS` becomes `id,caption,like_count,comments_count,view_count,timestamp,media_type,media_product_type,permalink`. Add both to the zod schema as optional.
- Media family: `REEL` when `media_product_type == "REELS"`, or when `media_type == "VIDEO"` and `media_product_type` is missing. Everything else (IMAGE, CAROUSEL_ALBUM) is `IMAGE`.

### Step 2: Age-fair score (B), pure function in `ranking.pure.ts`
`ageFairOutlier(post, accountPosts, now)` returns `{ multiple, metric: 'views'|'engagement', viewRate } | { unscored: reason }`:
1. **Skip** posts under 6 hours old (`unscored: 'too_new'`).
2. **Mature pool** = the same account's posts that are ≥ 7 days old, same media family, excluding the post itself.
3. **Metric:**
   - REEL with `view_count`: views. The baseline is the median `view_count` of mature REELs that have `view_count`.
   - If fewer than 5 such mature REELs, fall back to engagement: compare the post's engagement with the median engagement of ALL mature REELs (with or without views).
   - IMAGE: engagement (likes + comments). If likes are hidden on the account, use comments only for both the post and the median.
4. Fewer than 5 mature comparable posts even after the fallback → `unscored: 'too_little_history'`.
5. `multiple = metric / median`. `viewRate = views / followers_count` (only when both exist).
6. Young posts (6h–7d) use the same mature baseline. Their numbers are still growing, so a young post above 2× is a strong signal (it can occasionally miss, which is accepted).
7. Keep `competitorOutlier`, `hashtagVelocityScore` and `mergeTopSignals`: the hashtag path still uses them when it's enabled.

**Shipped pipeline (Scout, competitor source):** score → keep `multiple ≥ 2.0` → relevance filter (step 4) → rank by `multiple × relevance` (on a tie, captioned posts rank above `relevanceUnknown` ones) → top 15.

**Unscored note:** the brief's "Accounts" footer lists unscored accounts per media family, e.g. "@x: images not scored, too little history".

### Step 3: Hashtags off by default (C)
- If `brand.hashtagSearchEnabled` is false, the Scout makes **zero** Hashtag Search calls and uses no hashtag budget.
- If it's true, the existing hashtag path runs unchanged, and the existing hashtag tests must still pass.

### Step 4: Tagger + relevance on the cheap model (D, F)
- New env `AI_TAGGING_MODEL`, default `claude-haiku-4-5-20251001`, documented in `.env.example`. It uses the same `AI_PROVIDER`/`AI_API_KEY`. Only `PostTaggerService` and the gate's brand check use it; the Strategist and Writer keep `AI_MODEL`. `AgentRun.model` records which model ran.
- **`PostTaggerService`:** one structured-output call per batch of up to 25 captions. Prompt in its own file under `src/marketing-loop/prompts/`. Per item it returns:
  - `format`, `hook_type`, `cta_type` (the existing closed label sets)
  - `topic_pillar` (the brand's current pillars + `other`)
  - `relevance` (0..1: how well the post fits the brand's pillars and description)
- **Validation per item** with zod. Invalid items are retried once as a mini-batch; if still invalid, they become `other`/`relevance 0.5`. If the whole call fails, retry once; if it fails again, the Scout stage fails per the existing failure table.
- **Short captions** (under 5 words after removing emoji, @handles and #tags) aren't sent for relevance: `relevance = 0.5`, `relevanceUnknown = true`.
- **Relevance filter:** drop the signal if `topic_pillar == 'other'` AND `relevance < 0.3`.
- **Cache:** look up `TagCache` by `(brandId, mediaId, pillarSetVersion)` before tagging; write after. Daily runs only tag new media.
- No embeddings are used or stored for this.

### Step 5: Gate brand check on the cheap model (F, I)
- Replace the `DecisionClient` call in `agents/gate.service.ts` with a structured call on `AI_TAGGING_MODEL`. It returns `PASS | REVISE(reason) | REJECT(reason)`. Prompt in its own file.
- Model unavailable → keep the current behavior: hand off with the check marked `skipped`, never `passed`.
- Delete `src/clients/decision/`, its wiring in `src/clients/clients.module.ts`, and the `DECISION_*` env vars.

### Step 6: Rename `jevCheck` → `brandCheck` everywhere (I)
- **post-agent** (`~/Desktop/post-agent-main/apps/api`):
  - Rename the Prisma field to `brandCheck` with `@map("jevCheck")`, and the enum to `BrandCheck` with `@@map("JevCheck")`. Same column, same values. Check `prisma migrate diff` shows **no** column drop or recreate. If any SQL is generated, it must be a no-op for data.
  - Update the service draft DTOs (`service-api/drafts/dto/service-drafts.dto.ts`), the controller, `posts/dto/posts.dto.ts`, `posts.service.ts` and the specs.
  - Run `pnpm openapi:export` and `openapi:check`.
  - The frontend (`postos-frontend-new`) doesn't read this field today (verified), so no frontend change is needed.
- **marketing-agent:** `src/clients/postos/postos-api.types.ts`, `src/marketing-loop/briefs.pure.ts`, `gate.pure.ts`, the fake post-agent (`test/support/fake-post-agent.ts`, `post-agent-rules.ts`), the driver/harness, and `docs/postos-service-api.md`.

### Step 7: Suggested competitors (E): new `SuggestedCompetitorService`
1. During each Scout run, parse `@handles` from competitor captions in memory. Ignore the brand's own handle and already-tracked competitors.
2. Upsert `SuggestedCompetitor` (status `QUEUED`): bump `mentionCount`, track distinct competitors that mention it, set `lastSeenAt`. Only handles are stored.
3. A `QUEUED` handle mentioned by **≥ 2 distinct competitors within 30 days** is promoted to `SUGGESTED`, while fewer than 5 are `SUGGESTED`, highest count first.
   - Validate on promotion with one Business Discovery call, through the existing Meta budget (`metaThrottleDecision`).
   - Personal or not-found → `INVALID` with `recheckAfter = now + 30 days`. Skip it until then.
4. Chat shows `SUGGESTED` handles: "3 accounts your competitors keep tagging: @a, @b, @c. Add them?" New master-agent tools: `approve_suggestion(username)` and `dismiss_suggestion(username)`.
5. **Approve:** if the brand already tracks 30 competitors (MANUAL + SUGGESTED), refuse with "You're tracking 30 accounts; remove one to add @x" and leave it `SUGGESTED`. Otherwise create a `CompetitorHandle` (`source = SUGGESTED`) and set `APPROVED`. The next Scout run scans it.
6. **Dismiss:** `DISMISSED`, never re-suggested.

### Step 8: Snapshots (G), in `SignalStoreService`
- Every Scout run writes one `CompetitorMediaSnapshot` per fetched competitor media (counts only), reusing the 90-day cleanup.
- **Do NOT build any logic that reads these yet.** Same-age baselines are a later version (TODOS).

### Step 9: Own post at 24h (H)
- In the WATCH job, the first time it sees a published post at age ≥ 24h, it writes `OwnPostSnapshot` (current views and engagement from post-agent's analytics, `ageHours`) **before** enqueuing NEXT_POST. This happens even if the pile-up guard skips NEXT_POST. A later WATCH run must not write a duplicate (`postosVariantId` is unique).
- `PerformanceAnalystService` compares the new post's 24h value with the median of earlier `OwnPostSnapshot` rows of the same media family. Fewer than 5 earlier rows → the existing lifetime-lift path, labelled "early data".
- **No post-agent change.** post-agent stores only one analytics row per post per day, so the marketing agent records the 24h value itself.

### Step 10: TODOS.md (marketing-agent)
- Rewrite "Check Meta Platform Terms before sending competitor captions to Jev" to: "Confirm the Meta Platform Terms disclosures and data-processing terms cover AI_PROVIDER (Anthropic) receiving competitor captions, before app review."
- Add P2: "Scout v1.1: once ≥ 5 distinct competitor media exist per age bucket (6–24h, 1–3d, 3–7d) in CompetitorMediaSnapshot, compare young posts with same-age baselines. Decide rule order with the v1 'too little history' rule and how media with null viewCount are handled."

## 5. Tests (required; see section 6 for the full list)

- **Unit, new or rewritten:**
  - `ageFairOutlier`: views path, fallback pool, too-little-history, too-new, likes hidden, viewRate.
  - Shipped pipeline order and tie-break.
  - Reel detection.
  - Hashtags off means zero calls; on means the existing tests pass.
  - Tagger: per-item retry, whole-call failure, short captions, relevance filter, cache hit/miss, cache invalidated by a pillar change, model selection.
  - Gate: PASS / REVISE / REJECT / skipped.
  - Suggestions: threshold, exclusions, cap of 5 pending, `INVALID` + `recheckAfter`, approve (and the cap of 30), dismiss.
  - Snapshot writes + cleanup.
  - `OwnPostSnapshot`: one row, no duplicate, early-data path.
- **Retire:** the DecisionClient cases in `test/unit/marketing-clients.spec.ts`, and the `competitorOutlier` cases in `test/unit/marketing-ranking.spec.ts` (replaced by `ageFairOutlier` cases).
- **Eval (`test/eval/`):** fixtures for the tagging + relevance prompt and the brand-check prompt.
  - At least one fixture per label value of every dimension.
  - At least 2 on-topic, at least 2 off-topic and at least 1 short caption.
  - Each gate verdict.
  - Recorded outputs replayed in CI. `pnpm eval:live` re-records only when a real key exists; otherwise leave it for the owner (it's already in TODOS).
- **Cost (from AgentRun tokens):** Scout tagging < $0.05 per run; brand check < $0.005 per draft.
- **post-agent:** all existing tests pass with the rename, `openapi:check` is up to date, and the migration diff shows no data change.
- **E2E:** both existing flows (per-post loop and batch) pass against the fake **and** the real post-agent, with `brandCheck` on the wire.

## 6. Acceptance (all must be true)

1. **marketing-agent:** `npx tsc --noEmit -p tsconfig.json`, `pnpm lint`, `pnpm test` and both E2E flows (fake + real post-agent) are green.
2. **post-agent:** `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e` and `pnpm openapi:check` are green.
3. `grep -rn "jevCheck\|DecisionClient\|DECISION_" src` (marketing) and `grep -rn "jevCheck" src` (post-agent; the `@map`/`@@map` strings in `schema.prisma` are allowed) return nothing.
4. No captions or embeddings are stored anywhere new (check the migration).
5. Write `HANDOFF.md` in each folder: files changed, commands and results, the acceptance table, deleted files, anything unfinished and why. Then zip each folder **without** `node_modules`, `dist`, `coverage` or `.env*` (keep `.env.example`).
