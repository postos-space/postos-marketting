# TODOS

## Marketing Agent

### Confirm the Meta Platform Terms disclosures and data-processing terms cover AI_PROVIDER (Anthropic) receiving competitor captions, before app review.

**What:** Read Meta's Platform Terms on service providers and Platform Data, and the data-processing terms with Anthropic (`AI_PROVIDER`). Confirm the app review disclosures cover sending competitor captions from Business Discovery (and, for brands that turn it on, Hashtag Search) to Anthropic for tagging and relevance on `AI_TAGGING_MODEL`.

**Why:** Since Scout v2 the tagger sends Meta Platform Data (competitor captions, in batches of up to 25) to the LLM provider instead of Jev. Meta restricts sharing and app review asks about it. Unverified risk (eng review ARCH-3).

**Context:** `src/marketing-loop/agents/post-tagger.service.ts` and `prompts/tagger.prompt.ts`. Captions live only in the request; what is stored is derived labels (TagCache, TrendSignal), counts (CompetitorMediaSnapshot) and handles (SuggestedCompetitor), never a caption or an embedding. Do this before submitting the Meta app for review.

**Effort:** S
**Priority:** P2
**Depends on:** None (blocks Meta app review submission)

### Scout v1.1: same-age baselines from CompetitorMediaSnapshot

**What:** Scout v1.1: once ≥ 5 distinct competitor media exist per age bucket (6–24h, 1–3d, 3–7d) in CompetitorMediaSnapshot, compare young posts with same-age baselines. Decide rule order with the v1 'too little history' rule and how media with null viewCount are handled.

**Why:** Scout v2 holds a young post (6h–7d) to the account's mature (≥ 7 days) baseline. Its numbers are still growing, so a young post above 2× is a strong signal but a young post can be missed. Same-age baselines would compare like with like.

**Context:** Scout v2 §4 Steps 2 and 8. Every Scout run writes one snapshot per fetched competitor media (`SignalStore.saveSnapshots`, 90-day retention); nothing reads them yet, on purpose (a test in `test/unit/marketing-scout-v2.spec.ts` guards it).

**Effort:** M
**Priority:** P2
**Depends on:** Enough snapshot history per age bucket

### Post images: Chromium on Lambda, and an image model for backdrops

**What:** (1) Package a Lambda Chromium (e.g. `@sparticuz/chromium`) in `Dockerfile.lambda`, set `BROWSER_EXECUTABLE_PATH`, and give `/service/post-images` a timeout ≥ 120 s and ≥ 1.5 GB. (2) When an image-model key is available, add an AI backdrop to the "statement" layout (the `ImageGenerationService` provider seam already exists).

**Why:** Post images run Chromium for screenshots and rendering; the Lambda image has none. Claude designs but cannot paint, so a post without a link is typographic only.

**Context:** `src/post-image/`. Locally `BROWSER_EXECUTABLE_PATH` can point at Google Chrome.

**Effort:** M
**Priority:** P1 (before deploying post images)
**Depends on:** None

### Post images: real Scout signals need competitors and Meta Business Discovery

**What:** Track competitors for each brand and get Business Discovery working (Meta app review), so post images follow the Scout's signals (`trendSource: "scout"`) instead of the model's general knowledge.

**Why:** Post images read the brand's latest selected TrendSignals (≤ 14 days). With none, the designer says it used general platform trends. Signals carry labels and scores only, so they steer the hook, format and call to action, not the look.

**Context:** `src/post-image/trend-brief.pure.ts`. Locally both brands have 0 competitors and 0 signals (2026-10-13).

**Effort:** S (code) / owner (Meta review)
**Priority:** P2
**Depends on:** Meta app review

### Generate short videos for YouTube/TikTok

**What:** Generate short videos for YouTube/TikTok, upload them to post-agent's media library (MP4/MOV, now supported), and let the Writer target YOUTUBE and TIKTOK.

**Why:** post-agent publishes to YouTube and TikTok since the connectors build, but both need exactly one video and this agent makes images only, so they are left out of `PUBLISHABLE_FORMATS`.

**Context:** post-agent `docs/CONNECTORS_BUILD_PLAN.md` Phase 7. `src/marketing-loop/marketing.schemas.ts` (`PUBLISHABLE_FORMATS`, TODO there). TikTok drafts also wait for the user to pick a privacy level in PostOS (TikTok's audit forbids a default), so they always reach the approver as DRAFT.

**Effort:** L
**Priority:** P3
**Depends on:** A video generation pipeline

### Target Pinterest and Dribbble once service drafts carry a title

**What:** Let the Writer target PINTEREST and DRIBBBLE: post-agent's service draft variant needs an optional title (and link; Pinterest relies on the account's default board), and the Writer must write the title.

**Why:** post-agent publishes pins and shots since the connectors build, but both require a title, and service drafts carry only text and mediaIds, so every such draft would fail with 422 DRAFT_VALIDATION_FAILED. Owner ruling (2026-10-11): exclude them until then.

**Context:** `PUBLISHABLE_FORMATS` in `src/marketing-loop/marketing.schemas.ts` (TODO there); `ServiceDraftVariantDto` in post-agent `apps/api/src/service-api/drafts/dto/service-drafts.dto.ts`; profiles for both are already in `src/config/platform.config.ts`. Dribbble also needs a Pro/Team account and resizes images to 800x600.

**Effort:** M
**Priority:** P3
**Depends on:** post-agent service draft title field

### Remove marketing-agent's copy of the platform rules

**What:** Delete `src/social/platform-spec/` and `test/unit/platform-spec.spec.ts` once no importer remains.

**Why:** After the gate validates through post-agent's dry-run endpoint (eng review R3-1), this copy is dead code that can drift from post-agent's real rules.

**Context:** Eng review CQ-1 / TODO-2. The copied publishing path is retired (BUILD_PLAN §8: `src/publishing/`, `src/agents/publisher/` and the publish actions of `post_agent` are gone), but importers remain, so the copy stays for now. `grep -rn platform-spec src test` after the retirement shows:
- `src/agents/tools/drafts.service.ts`: `ContentValidatorService` validates the master agent's `create_post_draft` drafts.
- `src/agents/tools/post-agent.tool.ts`: `get_platform_rules` returns `PlatformSpecService.getSpec`.
- `src/agents/master/master.agent.ts`: injects `PlatformSpecService` to build the `post_agent` tool.
- `src/social/social.module.ts`: provides both services.
- `test/unit/platform-spec.spec.ts`: its own spec.

None of these publish. They are the master agent's read and draft actions, which keep working. To finish this item, first decide what replaces them: either route `create_post_draft` and `get_platform_rules` through post-agent (the service drafts and `drafts/validate` endpoints, as the marketing loop's gate and handoff already do), or remove those two actions. Then delete the copy and its spec, and run the grep again.

**Effort:** S
**Priority:** P3
**Depends on:** A decision on the master agent's `create_post_draft` and `get_platform_rules` actions (the publishing-path retirement itself is done)

### Re-record the prompt eval against the real model

**What:** Run `AI_PROVIDER=anthropic AI_API_KEY=… pnpm eval:live` once, review the diff in `test/eval/recordings/` (and, since Scout v2, `test/eval/tagger/recordings/` and `test/eval/brand-check/recordings/`, recorded on `AI_TAGGING_MODEL`), and commit it.

**Why:** The ten recordings that CI replays were written by hand to the schema (each says so in `recordedWith.note`) because the build had no model key. Until they are real model output, the eval proves the checks work, not that the prompts do.

**Context:** Build plan §9 "Eval" and D11. `pnpm eval:live` fails if the pass rate drops, and must run before any Strategist or Writer prompt change ships.

**Effort:** S
**Priority:** P1
**Depends on:** A dev `AI_API_KEY`

### Re-record the eval fixtures before the first production deploy

**What:** Re-record all 10 eval fixtures with pnpm eval:live before the first production deploy (recordings are hand-written seeds).

**Why:** The ten recordings in `test/eval/recordings/` were written by hand, so the eval CI replays shows that the checks work, not that the Strategist and Writer prompts do. Nothing should ship to production on prompts that have never met the real model.

**Context:** Owner decision (d). The same run as "Re-record the prompt eval against the real model" above; this item sets the deadline, and that run closes both. It could not run during the build: `AI_API_KEY` was not set and no `.env` may be read, and no recording was invented. Never call a real model from CI.

**Effort:** S
**Priority:** P1
**Depends on:** A dev `AI_API_KEY`; blocks the first production deploy

### Revoke a removed member's API keys from post-agent's member-removal flow

**What:** Call revokeForMember from post-agent's member-removal flow when it is built.

**Why:** BUILD_PLAN §4.1 says removing a member from a workspace revokes every key they created. post-agent has no member-removal flow yet, so nothing revokes those keys today.

**Context:** Owner decision (c). In post-agent, `ApiKeysService.revokeForMember(workspaceId, userId, tx?)` exists and is unit-tested (pass the flow's transaction client so the keys go with the membership) (`apps/api/src/api-keys/api-keys.service.spec.ts`), and `ApiKeysModule` exports the service for that flow. Until it is called, `ApiKeyGuard` still refuses a removed owner's keys with `401 API_KEY_REVOKED` on every request (it checks the owner's workspace membership), but the keys stay unrevoked in the database and in the workspace's key list.

**Effort:** S
**Priority:** P2
**Depends on:** post-agent's member-removal flow
