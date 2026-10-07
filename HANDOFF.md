# HANDOFF: marketing-agent, 2026-10-07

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
