# PostOS Marketing Agent: Build Plan (handoff)

This is the single source for building the marketing agent. Everything is already decided, and nothing here is open for redesign. If something in the code contradicts this plan, stop and ask the owner instead of guessing.

- **Full design + every decision with its reasoning:** `docs/designs/marketing-agent-loop.md`. The "Eng review amendments" section and the "Decision ledger" override older sections of that file.
- **Test plan:** the "Critical Paths" / "Edge Cases" lists in section 9 below. They're copied from the eng review test plan.
- **Owner TODOs that don't block the build:** `TODOS.md`.

---

## 0. The two repos

| Repo | Local folder | Role | Stack |
|---|---|---|---|
| `postos-space/post-agent` | `postosBuild` | **Publisher.** The only system that publishes. Owns OAuth, drafts, approval, scheduling and analytics sync. | NestJS (pnpm monorepo, `apps/api`), Prisma 7 + Postgres, Redis/BullMQ, vitest |
| `postos-space/marketing-agent` | `postos-marketting/postos-agent` | **Marketing agent (this build).** Studies performance and the market, writes posts, hands drafts to post-agent. | NestJS on AWS Lambda + SQS, Prisma + Postgres/pgvector, jest |

**Rules for the post-agent side:** follow `postosBuild/.agent/rules/postos-rules.md` exactly. In particular:
- Swagger on every endpoint, and regenerate `openapi.json`.
- Error envelope `{statusCode,error,message,code}`.
- Tenancy comes only from verified sources.
- Never edit existing migrations.
- Never read or edit `.env` files.
- Tests never call real LLM or platform APIs.
- Definition of done: `pnpm typecheck`, `pnpm lint` and tests all pass.

**Before starting:** postosBuild has uncommitted work on branch `feat/media-upload`. Build on top of it only after the owner commits or merges it.

---

## 1. What we're building (product behavior)

1. **Per-post loop (default).** The user publishes a post through post-agent: their own upload, or an agent draft they approved. **24 hours later** the marketing agent analyzes that post against the account's normal performance and against fresh market research (competitor Instagram posts and hashtag top posts). It then writes **the next post** (caption + image) and sends it to post-agent as `AWAITING_APPROVAL`, with a suggested time.
2. After each next-post handoff, the agent asks in the marketing-agent chat: *"Want me to create and schedule more posts? How many?"*
3. **Batch (on request only).** When the user asks for N posts, a Strategist produces a `BatchPlan` (pillar mix, formats, N briefs). The user approves, edits or rejects it. For each brief they can choose **"generate image"** (the default) or **"I'll upload my own image"**. After approval, Writers run in parallel and the drafts go to post-agent.
4. Nothing is ever published without approval in post-agent. post-agent's existing scheduler publishes approved drafts.
5. **Weekly refresh:** re-scout competitors, pull analytics for posts we created, update lift tables and memories (the "Grow" step). This creates no drafts.

**v1 limits (by design):**
- Instagram drafts are a single JPEG only. post-agent can't publish carousels or reels yet.
- LinkedIn is drafted but has no analytics.
- Only posts that go through post-agent are analyzed.

---

## 2. Architecture

```
post-agent (postosBuild)                         marketing-agent
─────────────────────────                        ────────────────────────────────────────────
post published ──(hourly analytics sync)──►    MARKETING_WATCH (hourly, API key analytics:read)
                                                 │ post ≥24h, not analyzed, no pending next-post
                                                 ▼
                                               MARKETING_NEXT_POST
                                                 ├─ PerformanceAnalyst ∥ TrendScout
                                                 ├─ Strategist (1 brief; only formats post-agent can publish)
                                                 ├─ Writer (1 structured LLM call) → render JPEG
 /service/media/uploads ◄──────(media:write)──── ├─ upload image
 /service/posts/drafts/validate ◄──(dry run)──── ├─ Gate: validate + Jev check + MinHash originality
 /service/posts/drafts ◄────(drafts:write)────── └─ Handoff (outbox, idempotent, ≤1 rewrite on 422)
 AWAITING_APPROVAL → user approves → scheduler → publish
                                               chat: "Create and schedule more? How many?"
                                                 └─ yes → BatchPlan (approve/edit/reject,
                                                         per-brief imageSource) → MARKETING_WRITE
                                               MARKETING_REFRESH (weekly) · MARKETING_TOKEN_CHECK (daily)
```

**Code organization in marketing-agent (owner decision):** one service class per agent.
- Agents: `TrendScoutService`, `PerformanceAnalystService`, `StrategistAgent`, `WriterAgent`, `GateService`, `HandoffService`.
- Clients: `DecisionClient` (Jev), `MetaGraphClient`, `PostosApiClient`.
- Job processors: watch, next-post, batch-plan, write, handoff, refresh, token-check. Route them through the existing `src/queues/job-dispatcher.ts`.
- Pure logic goes in `*.pure.ts` files: ranking, lift, MinHash, state transitions.

**Models:**
- Only the existing `AIService`-style module imports LLM SDKs. Provider and model come from env vars (`AI_PROVIDER`, `AI_MODEL`, …).
- Jev is the classifier for tagging, scoring and checking. Laya (self-hosted) is a future swap, not in this build.

---

## 3. Build order and parallel lanes

| Phase | Repo | Can run in parallel with |
|---|---|---|
| P1. post-agent service API | postosBuild | P2 |
| P2. marketing-agent pure core + clients | marketing-agent | P1 |
| P3. marketing-agent agents, jobs, data model, chat | marketing-agent | after P1 (needs the OpenAPI contract) + P2 |
| P4. Images (render, upload, user upload) | marketing-agent | part of P3 |
| P5. Eval fixtures + cross-repo E2E | marketing-agent | after P3 |
| P6. Retire marketing-agent's copied publisher | marketing-agent | after P5 is green |

---

## 4. P1: post-agent service API (postosBuild)

### 4.1 Workspace API keys
- **New Prisma model `WorkspaceApiKey`:**
  - `id`, `workspaceId`, `createdById` (User, the key owner)
  - `name`, `prefix` (first 8 chars, shown in UI), `hash` (sha256 of the secret, never the secret itself)
  - `scopes String[]`, values `drafts:write`, `media:write`, `analytics:read`
  - `lastUsedAt`, `revokedAt`, `expiresAt?`, `createdAt`
  - New migration. Don't edit old ones.
- **Key format:** `pk_` + 32 random bytes in base64url. The full secret is shown **once**, at creation.
- **User-facing endpoints** (cookie auth, workspace admin only): `POST/GET/DELETE /api/v1/workspaces/:workspaceId/api-keys`.
- **Revocation:** removing a member from a workspace revokes every key they created.

### 4.2 `ApiKeyGuard` + separate service routes (keys must never work on user routes)
- New controllers under `/api/v1/service/workspaces/:workspaceId/clients/:clientId/`. Mark them `@Public()` so the global cookie `AuthGuard` skips them, and protect them with `ApiKeyGuard` + `@ApiKeyScope('<scope>')`.
- **`ApiKeyGuard`:**
  1. Reads `Authorization: Bearer pk_…` and looks up the hash.
  2. Missing, unknown, revoked or expired key → **401**.
  3. Path `:workspaceId` ≠ the key's workspace → **404**.
  4. Key lacks the scope on the route → **403**.
  5. Key owner is no longer a workspace member → **401**.
  6. Otherwise sets `request.user` = the key owner, so the existing `WorkspaceGuard` and `ClientGuard` run unchanged (client in another workspace → 404), and updates `lastUsedAt`.
- CSRF: requests without the `postos_at` cookie already pass `CsrfGuard`. Confirm with a test.

### 4.3 Service drafts: `POST …/service/…/posts/drafts` (scope `drafts:write`)
- **New `DraftsService.createServiceDraft()`.** Extract the shared steps from `createDraft` (account resolution, media resolution, `ContentValidator`) into a helper.
  - **It must never cancel other posts.** The existing `createDraft` cancels every draft in its conversation (`drafts.service.ts` ~lines 227-245). Service drafts have **no conversation** (`conversationId = null`).
  - Add a guard in `createDraft` that **throws if `conversationId` is missing**. Prisma ignores undefined filters, so an undefined conversation would cancel drafts across the whole database.
- **Request body:**
  - `idempotencyKey` (UUID): the marketing PostBrief id.
  - `externalRef`: the same id.
  - `source: "MARKETING_AGENT"`.
  - `variants[] { platform, socialAccountId?, text, mediaIds[] }`.
  - `scheduleAt?` (client-local `YYYY-MM-DDTHH:mm`, same as the existing tool).
  - `proposeSchedule?` (boolean, default `false`): without `scheduleAt`, post-agent proposes the time itself (below). `scheduleAt` wins when both are sent. The dry run (4.4) accepts it and it changes nothing there.
  - `jevCheck: "passed"|"skipped"`, `originality: "checked"|"unchecked"`, both shown to the approver.
- **Validation is all-or-nothing:** validate every variant **before writing anything**.
  - Any failure → **422** `DRAFT_VALIDATION_FAILED` with per-variant errors. Nothing is stored and the idempotency key is **not** recorded.
  - All pass → store the Post as `AWAITING_APPROVAL` with `createdById` = key owner, plus `source`, `apiKeyId` and `externalRef`. Return **201** `{ postId, status, variants, proposedSchedule }`.
  - Same idempotency key already stored → **200** with the existing post.
- Add `source`, `apiKeyId` and `externalRef` columns to `Post` (new migration).
- **Regression test (CRITICAL):** the chat tool `create_post_draft` still cancels earlier drafts **in its own conversation**.
- **Proposed time (`proposeSchedule: true`, no `scheduleAt`).** post-agent picks the slot with its existing scheduling logic (`suggestPostingSlots`, the client's timezone, each platform's `scheduling.postingWindows` + `minGapMinutes` in `social_media.json`). It stores the slot in `Post.scheduledAt` exactly like a `scheduleAt` (while AWAITING_APPROVAL that is the proposed time) and returns it as `proposedSchedule`.
  - A Post has one `scheduledAt`, so a multi-variant draft gets the **earliest time in the 14-day horizon that is a slot of every variant's platform**: the intersection of the per-platform slot sets, each keeping its own `minGapMinutes` from busy times.
  - If a platform has no posting windows (TikTok, YouTube), or there is no common slot, no time is proposed: `proposedSchedule: null`, `scheduledAt` null, and the approver picks the time. Never an error. Instagram (11:00/18:00) and LinkedIn (08:00/10:00/12:00) never coincide, so an Instagram + LinkedIn draft gets no time.
  - Busy times are the client's SCHEDULED/PUBLISHING variants plus its AWAITING_APPROVAL posts that already carry a proposed time. Without the second part, the drafts of a batch, none approved yet, would all be proposed the same slot.
  - Batch handoffs can run in parallel, so a draft with a time takes a per-client lock (`pg_advisory_xact_lock`, in the transaction that stores it) before the busy times are read. Drafts of one client sent at the same moment are then proposed one at a time and still get different slots.
  - The marketing agent sends `proposeSchedule: true` on next-post and batch drafts whose brief has no Strategist time (`suggestedLocalTime` null).
- **Draft status: `GET …/service/…/posts/drafts/:postId` (scope `drafts:write`).**
  - Returns `200 { postId, status, externalRef, source, scheduledAt, publishedAt, variants[{ variantId, platform, status, externalPostUrl, publishedAt }] }` for a post created through `POST posts/drafts` in this client.
  - Chat and user posts, other clients' or workspaces' posts and unknown ids are `404 POST_NOT_FOUND`. Not refused for archived clients.
  - Why it exists: the marketing watch job's pile-up guard must know whether the drafts it handed off are still AWAITING_APPROVAL. Analytics (4.6) only covers published variants, so a draft that is waiting or was cancelled never shows there; the guard reads the draft's status here.
  - Same 401/403/404 matrix as every service route (4.7).

### 4.4 Dry-run validation: `POST …/posts/drafts/validate` (scope `drafts:write`)
Same body as drafts. Runs exactly the same validation, **writes nothing**, and returns `200 { valid, variants[{platform, errors[]}] }`. The marketing gate uses this, so platform rules exist only in post-agent.

### 4.5 Media upload for service clients (scope `media:write`)
Expose the existing `MediaService.createUpload` → PUT → `completeUpload` flow under `…/service/…/media/uploads` and `…/media/uploads/:mediaId/complete`. Same rules as the user flow. Instagram needs **exactly one `image/jpeg`** (`social_media.json`).

### 4.6 Analytics read for service clients (scope `analytics:read`)
- Expose the existing analytics reads (accounts, account posts, post detail) under `/service/…/analytics/...`.
- Add a `publishedSince` filter to the posts list, and include in each row: `externalRef`, `source`, published `text`, `publishedAt`, and the latest stats.

### 4.7 Done when
- Run `pnpm --filter api openapi:export` and commit the result.
- Typecheck, lint, unit and e2e tests are green.
- **Tests:** the 401/403/404 matrix; owner removed → 401; a service draft leaves other drafts untouched; `createDraft` without a conversation throws; one bad variant → 422 with zero rows written; resending the same key → 200; validate writes nothing; draft status: the same matrix, plus 404 POST_NOT_FOUND for chat/user posts and other tenants' drafts; proposeSchedule: slot inside the window in the client timezone, consecutive drafts and drafts sent at the same moment get different slots, replay returns the stored proposal, scheduleAt wins, validate unchanged.

---

## 5. P2: marketing-agent pure core + clients

### 5.1 `DecisionClient` (Jev)
- **Env vars** (add to `.env.example` with comments): `DECISION_BASE_URL`, `DECISION_API_KEY`.
- **Interface:** `classify(text, labels[]) → {label, probability}` and `score(text, question) → number`. Batch where possible.
- 10s timeout, 1 retry. Errors are typed so callers can degrade (see the failure table in 7.6).

### 5.2 `MetaGraphClient` (house account, read-only)
- **Env vars:** `META_GRAPH_VERSION`, `META_HOUSE_IG_USER_ID`, and the token **from SSM** (existing SSM loader pattern).
- **Business Discovery:** a competitor's last 25 posts, with media id, permalink, media_type, caption, like_count, comments_count, timestamp and the account's followers_count.
- **Hashtag Search:** look up the hashtag id, then `top_media` (same fields, but **no owner username**).
- **Budget tracker** (DB table): at most **30 unique hashtags per rolling 7 days** for the house account. Each brand defaults to **5 seed hashtags**.
- **Hourly call throttle:** if the hourly budget is used up, re-enqueue the job with a `notBefore` timestamp. SQS can only delay 15 minutes, so keep re-queuing in hops. Tell the user the ETA.
- **Validating competitor handles:** one Business Discovery call when a handle is added. Personal or not-found accounts are refused.

### 5.3 Pure functions (`*.pure.ts`, unit-tested, no I/O)
- **`competitorOutlier`:** engagement = likes + comments. Score = post engagement ÷ the median of that account's last 25 posts. If likes are hidden on an account, both the post score **and** the median use comments only.
- **`hashtagVelocityScore`:** velocity = engagement ÷ max(1, days since posting). Score = velocity ÷ the median velocity of that hashtag's top-media set.
- **`mergeTopSignals`:**
  - Convert each source to a percentile rank, then multiply by brand fit from Jev.
  - Take the top 15, including **at least 5 from competitors** when available.
  - Keep the full ranked list, for the backtest.
- **`lift`:** per-feature lift against the median engagement rate, computed within one pillar-set version.
  - Buckets with n < 5 → "insufficient data".
  - Cold start: fewer than 20 of the brand's own posts with analytics → no own drivers.
- **`minhash`:** 128 hashes over word 3-gram shingles, plus estimated Jaccard similarity.
- **`briefTransitions`:** the PostBrief state machine in 7.3. Illegal transitions throw.

---

## 6. P3: Data model (marketing-agent Prisma, new migration)

- `Brand` gets: `postosWorkspaceId`, `postosClientId`, `currentPillarSet Json`, `pillarSetVersion Int`. The post-agent API key goes in SSM, keyed by brand.
- `CompetitorHandle` (brandId, username, validatedAt) and `SeedHashtag` (brandId, tag). At most 5 per brand by default.
- `HashtagBudgetUse` (hashtagId, firstUsedAt): for the rolling 7-day window.
- `TrendSignal`:
  - Fields: brandId, source (`COMPETITOR|HASHTAG`), mediaId, permalink, handle?, mediaType, counts, postedAt, labels (format/hook_type/topic_pillar/cta_type), outlierScore, brandFit, `minhash Int[]`, createdAt.
  - **Never store captions or media files.**
  - Deleted after **90 days**, and right away when the competitor or brand is removed.
- `AnalyzedPost` (brandId, postosVariantId UNIQUE, analyzedAt): makes the watch job idempotent.
- `BatchPlan`:
  - States: `AWAITING_APPROVAL | APPROVED | REJECTED | CLOSED | EXPIRED | SUPERSEDED`.
  - Fields: brandId, pillarSetVersion, plan Json (zod), rejectCount, expiresAt.
- `PostBrief`:
  - Fields: brandId, batchPlanId?, kind (`NEXT_POST|BATCH`), brief Json, platforms[], `imageSource GENERATE|USER_UPLOAD`, `userImageKey?`, `draft Json?`, `status`, `revisionsUsed Int`, `dropReason?`, `driverIds[]`, `signalIds[]` (each tagged own/competitor), `postosPostId?`, `jevCheck`, `originality`.
- `HandoffOutbox` (briefId UNIQUE, enqueuedAt, sentAt?): written **in the same transaction** that sets a brief to `GATED`.
- Reuse the existing `CreativePerformance` (put labels in `features`) and `Memory` (`PERFORMANCE_INSIGHT`, `CREATIVE_FEATURES`).

---

## 7. P3: Agents and jobs (marketing-agent)

### 7.1 Shared label set (Jev classifies against closed lists)
- `format`: reel | carousel | single_image | text
- `hook_type`: question | stat | contrarian | how_to | story | list | offer
- `cta_type`: none | comment | save | share | link | dm
- `topic_pillar`: the brand's current pillars + `other`

When the pillars change, re-tag the brand's own published history under the new set.

### 7.2 Jobs
| Job | Trigger | Does |
|---|---|---|
| `MARKETING_WATCH` | hourly (EventBridge → SQS) | For each linked brand, list post-agent posts with `publishedSince` = 7 days ago. For each post that's ≥ 24h old, has no `AnalyzedPost` row, and has **no agent next-post still awaiting approval**, create `AnalyzedPost` and enqueue `MARKETING_NEXT_POST`. |
| `MARKETING_NEXT_POST` | from watch | Analyst ∥ Scout (`Promise.allSettled`, 60s each; reuse signals under 7 days old) → Strategist (1 brief) → `MARKETING_WRITE` for that brief → after handoff, post the "create more?" chat message. |
| `MARKETING_BATCH_PLAN` | user asks in chat ("make 5 posts") | Analyst ∥ Scout → Strategist (N briefs) → `BatchPlan` `AWAITING_APPROVAL` shown in chat. Approve / edit (re-validated with zod) / reject (re-plan; reuse Stage 1 if under 24h old; max 3 rejects, then CLOSED). Expires after 7 days. A new batch plan supersedes the old one. One open plan per brand. |
| `MARKETING_WRITE` | plan approved / next-post | For each brief, resume by status. PLANNED → Writer (concurrency 6) + image. WRITTEN → gate. GATED with no outbox row → write the outbox row. HANDED_OFF / terminal → skip. |
| `MARKETING_HANDOFF` | one message per GATED brief | Upload the image if not done yet, then POST the draft. 201/200 → HANDED_OFF. 422 → see the gate rules below. 5xx/429/timeout → SQS retry x3, then HANDOFF_FAILED and a chat message. |
| `MARKETING_REFRESH` | weekly | Scout refresh + Feedback: read analytics for our posts (by `externalRef`), **re-tag the published text** (the user may have edited it), write `CreativePerformance`, recompute lift, update memories. No drafts. |
| `MARKETING_TOKEN_CHECK` | daily | `debug_token` on the house token. Invalid → alert + Scout degraded. Expiring in under 7 days → alert. |

### 7.3 PostBrief state machine
```
PLANNED ─► (AWAITING_IMAGE ─►) WRITTEN ─► GATED+outbox ─► HANDED_OFF
   │                              │  ▲          │
   │ writer fails x2              │  └─ 422 & revisionsUsed=0 (rewrite with errors, full gate again)
   ▼                              ▼             ▼
 DROPPED ◄── gate REJECT / render or upload fail      HANDOFF_REJECTED (422 & revisionsUsed=1)
                                                HANDOFF_FAILED (transient x3)
```

### 7.4 Agent contracts
- **Strategist** (one LLM call, zod output):
  - **Inputs:** brand profile, memories, abstracted signals (labels + scores only, **never competitor captions**), drivers with `source: own|competitor` (own data wins on conflicts), the briefs/handoffs from the last 30 days (to avoid repeats), and the formats post-agent can publish.
  - **Instagram v1:** `single_image` only. Competitor reels and carousels are still allowed as *inspiration signals*.
  - **Output:** briefs `{ pillar, format, hook_type, cta_type, angle, platforms[], suggestedLocalTime? }`.
- **Writer** (one structured LLM call per brief):
  - Merge the existing copywriter + hashtag prompts into one prompt.
  - **Output:** per platform `{ text, hashtags[] }`, plus one `renderSpec` for image-required platforms (headline, subtext, layout id, backdrop prompt).
  - Prompts live in their own files.
- **Image:**
  - `GENERATE`: backdrop from `ImageGenerationService` + layout from `ImageRendererService` → JPEG under Instagram's size limit.
  - `USER_UPLOAD`: use the user's file (uploaded through a new marketing-agent presigned endpoint; JPEG only, size limit). If the file is missing at write time → `AWAITING_IMAGE`, and generation must not run.
  - Render or upload failure → `DROPPED` with a reason.
- **Gate:**
  1. Call post-agent **`/drafts/validate`** (platform rules live only there).
  2. Jev check → `PASS | REVISE(reason) | REJECT(reason)`. If Jev is down → continue with `jevCheck: skipped`.
  3. **Originality:** compare the MinHash of each variant to the TrendSignals behind the brief **and** to the brand's own drafts from the last 30 days. If similarity ≥ 0.4 → `REJECT(too_similar)`. If the brief's signals were deleted → compare against all of the brand's remaining fingerprints. If there are none → `originality: unchecked` (**never** report it as checked).
  4. At most **one** revision per brief, counted with `revisionsUsed` across both gate REVISE and handoff 422.
- **Delivery report:** after `MARKETING_WRITE`, post "delivered N of M" in chat, with the reasons for drops.

### 7.5 Chat additions (existing master-agent conversation)
- After a next-post handoff: *"I drafted your next post from how '<post>' did and what's trending. It's waiting for your approval in PostOS. Want me to create and schedule more? How many?"*
- Tools for the master agent: `request_batch(n)`, `approve_plan`, `edit_plan`, `reject_plan(feedback)`, `set_image_source(briefId, USER_UPLOAD|GENERATE)`.

### 7.6 Failure table (must be implemented and tested)
| Case | Behavior |
|---|---|
| Scout fails, Analyst OK | Use stored signals under 14 days old, mark `degraded: scout`. If there are none **and** there are no own drivers → treat as both failing. |
| Analyst fails, Scout OK | Use competitor signals + stored memories, mark `degraded: analyst`. |
| Both fail | Abort. SQS retry x3 → dead-letter queue. Tell the user. Never plan from nothing. |
| Strategist returns invalid output | Retry once with the zod error. Then abort to the dead-letter queue. |
| Writer fails | Retry once, then DROPPED. |
| Jev down | 10s timeout, 1 retry. Scout/Analyst stage counts as failed. The gate continues with `jevCheck: skipped`. |
| Meta hourly budget exhausted | Stored signals under 14 days old (`degraded: scout_budget`). Otherwise re-enqueue with `notBefore` + tell the user the ETA. |
| Hashtag budget exhausted | Competitors only, with `hashtags: skipped`. |
| Refresh fails | Keep the old signals and lift. SQS retry x3. Alert after 2 failed weeks in a row. |

Every stage records an `AgentRun` (tokens, duration, outcome, errors).

---

## 8. P6: Retire the copied publisher (after E2E is green)
- Delete `src/publishing/`, `src/agents/publisher/`, and the publishing parts of `src/agents/tools/post-agent.tool.ts`, with their tests (`test/unit/publishing-pure.spec.ts` and the publishing parts of `drafts.service.spec.ts`).
- `src/social/platform-spec` removal is tracked in `TODOS.md`. Do it only when no importer remains.

---

## 9. Tests (required)

**post-agent:** see 4.7.

**marketing-agent (jest, `test/unit/`)**, one test each:
- Outlier score, including hidden likes using comments for both the score and the median.
- Hashtag velocity.
- Merge with the 5-competitor quota.
- Lift with n < 5 → insufficient data, and the cold-start threshold of 20.
- MinHash: identical text ≈ 1, unrelated text ≈ 0.
- Every PostBrief transition, including illegal ones throwing.
- Watch: a post under 24h old is skipped; a second run creates no duplicate; a pending next-post blocks a new one.
- Hashtag budget: the 31st unique hashtag in 7 days is refused.
- Meta-throttle `notBefore` re-queue.
- Gate: REVISE once then DROPPED; similarity ≥ 0.4 → REJECT; missing fingerprints → unchecked.
- Handoff: 422 with `revisionsUsed`=0 → rewrite; with `revisionsUsed`=1 → HANDOFF_REJECTED; 5xx x3 → HANDOFF_FAILED.
- Write resume per status, and the outbox written in the same transaction as GATED.
- Image: render spec → JPEG under the limit; USER_UPLOAD never calls generation; missing file → AWAITING_IMAGE; non-JPEG rejected; upload failure → DROPPED.
- Token check: invalid → alert; expiring in under 7 days → alert.
- Every failure-table row.

**Eval (`test/eval/`):**
- 10 fixtures (brand + signals) with **recorded** model outputs, replayed in CI.
- Assert: valid schema, pillar in the set, no banned words, MinHash < 0.4 against the sources, caption within the platform limit.
- `pnpm eval:live` re-records against the real model and diffs pass rates. It must run before any prompt change ships.

**Cross-repo E2E** (docker: post-agent API + Postgres + Redis; fake Meta, Jev and LLM):
- A post published → (clock +24h) → exactly one AWAITING_APPROVAL draft with an image in post-agent, with a proposed time inside its platform's posting window.
- A batch of 3 → plan approved → 3 drafts, each with a proposed time. Retrying the SQS message creates no duplicates.

---

## 10. Environment and secrets

- **post-agent:** no new secrets. Add to `.env.example` only.
- **marketing-agent** (`.env.example` + SSM):
  - `POSTOS_API_BASE_URL`
  - the per-brand post-agent API key (SSM)
  - `DECISION_BASE_URL`, `DECISION_API_KEY`
  - `META_GRAPH_VERSION`, `META_HOUSE_IG_USER_ID`, and the Meta Page token (SSM)
  - existing: `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `CLOUDFLARE_IMAGE_*`, `STORAGE_DRIVER`, `SQS_*`
  - new SQS queue(s) for the marketing jobs (or reuse `SQS_CONTENT_GENERATION_URL` with job types)
  - EventBridge schedules: hourly (watch), daily (token check), weekly (refresh)
- **Lambda:** worker memory ≥ 1.5 GB (sharp rendering at concurrency 6). SQS visibility timeout ≥ the worker timeout (see `deploy/README.md`).

---

## 11. Acceptance: done when
1. Every test in section 9 passes in both repos. post-agent typecheck, lint and `openapi:check` are green.
2. Locally, against fakes: publishing a post produces one next-post draft with an image and a proposed time in post-agent's approval queue 24h later (with a simulated clock), and the chat asks "create more?". Without a Strategist time the proposed time is post-agent's `proposeSchedule` slot (4.3).
3. Asking for 3 posts → plan → approve → 3 drafts. A retry creates no duplicates.
4. No code path in marketing-agent publishes anything, and no API key works on a non-`/service` route.
