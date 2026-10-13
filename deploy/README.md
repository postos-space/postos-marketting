# Deploying Postos on always-free AWS + Cloudflare

Two Lambda functions from one zip, a free-tier Postgres reachable over public TLS,
and Cloudflare for storage and the edge. Nothing here has a monthly floor.

```
Cloudflare          DNS, TLS, CDN, one rate-limiting rule
  R2                assets (10 GB, egress free)
  Worker            AI backdrop generation (already deployed)

AWS (always free)
  Lambda            API      dist/lambda.handler        (Function URL)
  Lambda            Worker   dist/sqs-handler.handler   (SQS trigger)
  SQS + DLQ         content-generation
  DynamoDB          rate-limit counters
  CloudWatch Logs   5 GB/mo

Neon / Supabase     Postgres + pgvector
```

## The two rules that keep this free

1. **Neither function goes in a VPC.** A VPC forces a NAT Gateway at ~$32/month —
   more than the EC2 box this architecture exists to avoid. That is why Postgres
   must be reachable over public TLS rather than RDS.
2. **Function URLs, not API Gateway.** API Gateway's free tier is 12-month and has
   expired on any pre-2025 account. Function URLs carry no request charge.

## Build

```bash
./scripts/build-lambda.sh          # arm64 by default
```

Builds inside `public.ecr.aws/lambda/nodejs:22` so `sharp`'s prebuilt binary and
the bundled fonts match the runtime. A zip built on macOS ships a darwin binary
that throws on the first render.

## Database

Create a Neon (0.5 GB) or Supabase (500 MB) project, then apply migrations from
your machine:

```bash
DATABASE_URL='postgresql://...pooler...' npm run prisma:migrate
```

`20260101000000_init` runs `CREATE EXTENSION IF NOT EXISTS "vector"` itself, so
pgvector needs no separate step — `MemoryModule` depends on the `<=>` operator.

Use the **pooled** connection string and set `DATABASE_POOL_MAX=2`. That number is
per container; warm Lambda containers each hold their own pool, so the account
total is this times concurrency.

## DynamoDB table for rate limiting

```bash
aws dynamodb create-table \
  --table-name postos-rate-limits \
  --attribute-definitions AttributeName=pk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH \
  --billing-mode PROVISIONED \
  --provisioned-throughput ReadCapacityUnits=25,WriteCapacityUnits=25

aws dynamodb update-time-to-live \
  --table-name postos-rate-limits \
  --time-to-live-specification 'Enabled=true,AttributeName=expiresAt'
```

Provisioned, not on-demand: the always-free tier covers 25 read and 25 write
capacity units, and on-demand is billed per request from the first one. TTL is
what keeps storage flat — without it the table grows one row per user, per route,
per window, forever.

## Queue

A standard queue plus a dead-letter queue, with a redrive policy of
`maxReceiveCount=3`. That number must equal `DEFAULT_MAX_ATTEMPTS` in
`src/queues/queue.constants.ts`; if they drift, jobs get marked FAILED while SQS
is still retrying them.

On the event source mapping:

- **`ReportBatchItemFailures` enabled.** Without it AWS ignores the handler's
  response and redelivers the whole batch on any throw, re-running generations
  that already succeeded.
- **Visibility timeout ≥ the worker's Lambda timeout**, or SQS hands the same
  message to a second container while the first is still working on it.
- **Batch size 1–2.** The worker processes records sequentially because `sharp`
  holds uncompressed buffers; a large batch risks the 15-minute ceiling.

There is no publishing queue: post-agent is the only system that publishes, and
`SQS_PUBLISHING_URL`, `FAKE_PUBLISHING_PLATFORMS`, `LINKEDIN_*` and
`AGENT_REQUIRE_CONFIRMATION` are no longer read. If an older deployment still
has a publishing queue, nothing sends to it any more. The worker logs any
message that still names the `publishing` queue and drops it as a permanent
failure instead of retrying it. `TOKEN_ENCRYPTION_KEY` and
`TOKEN_ENCRYPTION_KEY_VERSION` are no longer read either: they only decrypted
stored social-account tokens for that publisher, and marketing-agent holds no
platform token now (the Meta house token comes from SSM). Remove them from the
deployment's environment.

## Environment

| | API | Worker |
|---|---|---|
| `QUEUE_DRIVER` | `sqs` | `sqs` |
| `SQS_CONTENT_GENERATION_URL` | required | — |
| `STORAGE_DRIVER` | `r2` | `r2` |
| `RATE_LIMIT_DRIVER` | `dynamodb` | — |
| `RATE_LIMIT_TABLE` | table name | — |
| `FONTCONFIG_PATH` | `/var/task/fonts` | `/var/task/fonts` |
| `DATABASE_POOL_MAX` | `2` | `2` |
| `NODE_ENV` | `production` | `production` |

`FONTCONFIG_PATH` is the quiet one: omit it and rendering still succeeds, but
every headline comes out as tofu boxes. Secrets (`JWT_SECRET`, `AI_API_KEY`, R2
credentials) belong in SSM Parameter Store Standard — free, unlike Secrets
Manager.

## Before trusting it

Measure a real generation end to end. The orchestrator makes several LLM calls
with `AI_TIMEOUT_MS=120000` and retries up to `IMAGE_GENERATION_MAX_ATTEMPTS`, so
worst-case duration can approach Lambda's 15-minute ceiling. If p99 lands near 10
minutes, split the orchestrator across Step Functions states (4,000 transitions
per month are always free) rather than betting on a single invocation.

Also verify, in this order: that an image endpoint renders real text (not just
`/health`), cold-start duration, and `pg_stat_activity` under ~50 concurrent
requests.

## Marketing loop

The loop (docs/BUILD_PLAN.md) runs entirely in the Worker. It never publishes:
it hands drafts to post-agent's `/api/v1/service/...` API, where a person
approves them and post-agent's scheduler publishes.

### Queue

Either a separate standard queue for `SQS_MARKETING_URL`, or leave it blank to
share the content-generation queue (the envelope names the job, so one
physical queue can carry both). Same rules as above: DLQ with
`maxReceiveCount=3`, `ReportBatchItemFailures`, visibility timeout ≥ the
Worker timeout. It must be a **standard** queue — jobs waiting for Meta's
hourly budget re-queue themselves with `DelaySeconds` (15-minute hops until
their `notBefore`), which FIFO queues reject.

### Schedules (EventBridge → SQS)

Each rule targets the marketing queue with a constant input:

| Rule | Schedule | Input |
|---|---|---|
| watch | `rate(1 hour)` | `{"queue":"marketing","jobName":"MARKETING_WATCH","payload":{"type":"MARKETING_WATCH"}}` |
| token check | `rate(1 day)` | `{"queue":"marketing","jobName":"MARKETING_TOKEN_CHECK","payload":{"type":"MARKETING_TOKEN_CHECK"}}` |
| retention | `rate(1 day)` | `{"queue":"marketing","jobName":"MARKETING_RETENTION","payload":{"type":"MARKETING_RETENTION"}}` |
| refresh | `cron(0 6 ? * MON *)` | `{"queue":"marketing","jobName":"MARKETING_REFRESH","payload":{"type":"MARKETING_REFRESH"}}` |

Watch and refresh fan out to one message per linked brand. Retention deletes
TrendSignals after 90 days (Meta Platform Data) and expires batch plans left
waiting for 7 days.

### Worker sizing

**Memory ≥ 1.5 GB.** A write job renders up to six JPEGs at once with sharp
(Writers run at concurrency 6). Keep the visibility timeout above the Worker
timeout as for every queue here.

### Secrets (SSM Parameter Store)

| Parameter | Used for |
|---|---|
| `/postos/marketing-agent/brands/<brandId>/POSTOS_API_KEY` | that brand's post-agent workspace key (`pk_…`, scopes `drafts:write`, `media:write`, `analytics:read`). Read on demand, cached 5 minutes. Requires `POSTOS_API_KEY_SOURCE=ssm`. |
| `/postos/marketing-agent/META_PAGE_ACCESS_TOKEN` | the house account's Page token. Loaded at boot via `SSM_SECRET_PARAMETERS`. |

Since Scout v2, post tagging and the gate's brand check run on `AI_TAGGING_MODEL`
with the same `AI_API_KEY` as the Strategist and Writer. The former decision-model
key `/postos/marketing-agent/DECISION_API_KEY` is no longer read: remove it from
`SSM_SECRET_PARAMETERS` and delete the parameter.

The Worker's role needs `ssm:GetParameter` on the brand-key prefix in addition
to the boot-time parameters.

### Post images (post-agent's chat)

`POST /service/post-images` is called by post-agent, not by users: no JWT, a
service key in `Authorization: Bearer`. Set `POST_IMAGE_SERVICE_API_KEY` here
(32+ random characters, an SSM parameter in `SSM_SECRET_PARAMETERS`) and the
same value as `MARKETING_AGENT_API_KEY` in post-agent, with
`MARKETING_AGENT_URL` pointing at this API. Blank, the endpoint answers 503 and
post-agent's chat falls back to asking for an upload.

The endpoint drives Chromium (playwright-core): it screenshots the user's link
and renders the design to a JPEG. A request takes 20–60 s and about 1 GB of
memory while Chromium runs, so it belongs on the API function with a timeout
of at least 120 s (or a container), not on a 30 s API Gateway route. The
Lambda image needs a Chromium build for Lambda (e.g. `@sparticuz/chromium`)
and `BROWSER_EXECUTABLE_PATH` pointing at it; see TODOS.md. Every request the
browser makes is checked against private address ranges (`url-safety.ts`).

### Alerts

Founder alerts are one error log line per event, `"event":"marketing.alert"`,
with a `kind`: `meta_token_invalid`, `meta_token_expiring`, `refresh_failing`
(two failed weekly refreshes in a row), `postos_auth_failed`,
`postos_link_broken` (post-agent answers `404 WORKSPACE_NOT_FOUND` or
`CLIENT_NOT_FOUND`: the brand's `postosWorkspaceId`/`postosClientId` no longer
resolve for its key; re-link the brand to the workspace and client its key
belongs to; at most one per write, handoff or watch job), and
`planning_failed`. Add a CloudWatch metric filter on
`{ $.event = "marketing.alert" }` for the Worker log group and an alarm on it.
Each alert is also an `analytics_events` row (`type = marketing.alert.<kind>`).

### Runbook: re-minting the house Meta token

The daily token check alerts when the token is invalid or expires (including
Meta's 90-day data-access expiry) within 7 days. While it is invalid, every
Scout run falls back to stored signals.

1. In Graph API Explorer (or the app's login flow), sign in as an admin of the
   Facebook Page linked to the house Instagram account and get a short-lived
   user token with `instagram_basic`, `instagram_manage_insights`,
   `pages_show_list` and `pages_read_engagement`.
2. Exchange it for a long-lived user token:
   `GET /oauth/access_token?grant_type=fb_exchange_token&client_id=<app-id>&client_secret=<app-secret>&fb_exchange_token=<short-token>`.
3. Get the Page token from it: `GET /me/accounts?access_token=<long-lived-token>`
   and take the `access_token` of the linked Page. A Page token minted this way
   does not expire unless the password changes or permissions are revoked.
4. Check it: `GET /debug_token?input_token=<page-token>&access_token=<page-token>`
   should show `is_valid: true` and `expires_at: 0`.
5. Store it as `/postos/marketing-agent/META_PAGE_ACCESS_TOKEN` (SecureString)
   and let the Worker pick it up on its next cold start (or update the function
   configuration to force one).
6. Queue a `MARKETING_TOKEN_CHECK` to clear the degraded state at once.

Before relying on the Page token, confirm once that Business Discovery accepts
it (one call for a known business account). If it does not, store the
long-lived user token instead and repeat steps 1–5 every 50 days.

## Cross-repo E2E

`test/e2e/marketing-loop.e2e.ts` runs the two flows of docs/BUILD_PLAN.md §9
and §11.2–11.3 through the whole Nest app on Postgres and the production
`PostosApiClient` over HTTP, with a simulated clock:

1. a published post → nothing at +23h → by +25h exactly one
   `AWAITING_APPROVAL` draft with a READY image and a proposed time in
   post-agent, and the chat asks "Want me to create and schedule more? How
   many?";
2. a batch of 3 → plan approved → 3 drafts, each with a proposed time, all 3
   briefs `HANDED_OFF` and reported as "Delivered 3 of 3"; re-delivering every
   queued message creates no duplicates, including a `MARKETING_HANDOFF`
   redelivered after a crash between post-agent storing the draft and the
   brief being marked `HANDED_OFF` (post-agent answers 200 from the
   idempotency key).

Both flows also require every recorded `AgentRun` to have succeeded: a failed
Analyst or Scout only degrades the loop, so the drafts alone would not show it.

The mock Strategist gives no time, so every draft is sent with
`proposeSchedule: true` and the proposed time is post-agent's slot. The test
checks that it falls inside the posting window of every platform of the draft
in the client's timezone, not its date: the real post-agent picks it from its
own clock, not the simulated one.

Meta, the LLM (`AI_PROVIDER=mock`, which also answers the tagger and the brand check), the image model and this repo's
object storage are fakes. post-agent is the contract fake in `test/support`
by default, or the real post-agent API (Postgres, Redis, guards, DTOs,
drafts, media checks, analytics) served by its harness
`apps/api/test/support/marketing-e2e.server.ts` when `E2E_POSTOS_CONTROL_URL`
is set. That harness publishes through post-agent's FakePublisher and keeps
uploads in an in-memory S3 on 127.0.0.1: neither side calls a real platform
or LLM API.

**`E2E_DATABASE_URL` must be the marketing side's own disposable e2e
database**, never post-agent's `DATABASE_URL`. The test applies this repo's
migrations to it, runs `prisma db push`, and `TRUNCATE`s its tables. It
refuses a database whose name does not contain `e2e`. post-agent's database
is shared with post-agent's own tests and is never truncated: the harness
only touches the workspaces it creates for the run.

### Against the contract fake (this repo only)

```bash
docker compose up -d postgres
E2E_DATABASE_URL=postgresql://postos:postos@localhost:5432/postos_e2e pnpm test:e2e
```

### Against the real post-agent

```bash
# 1. post-agent repo: Postgres + Redis running, migrations applied
#    (pnpm --filter api exec prisma migrate deploy) and its test environment
#    (DATABASE_URL, REDIS_URL, secrets, as in its CI job) exported in the shell.
#    See apps/api/README.md, "Marketing-agent cross-repo E2E harness".
cd apps/api
pnpm exec vitest run --config ./vitest.config.marketing-e2e.ts > /tmp/marketing-e2e-harness.log 2>&1 &
# wait until the log shows the readiness line:
#   MARKETING_E2E_READY control=http://127.0.0.1:4301
# (MARKETING_E2E_CONTROL_PORT=<port> picks another control port)

# 2. this repo, once the harness is ready
E2E_DATABASE_URL=postgresql://postos:postos@localhost:5432/postos_e2e \
E2E_POSTOS_CONTROL_URL=http://127.0.0.1:4301 \
pnpm test:e2e

# 3. stop the harness, always this way
curl -X POST http://127.0.0.1:4301/shutdown
```

- `POST /shutdown` cancels the open posts of the workspaces the harness
  created, revokes their API keys, disconnects their accounts, and ends the
  vitest run. Ctrl-C or killing the process skips that cleanup and leaves
  usable keys and `AWAITING_APPROVAL` drafts in post-agent's database.
- Each `pnpm test:e2e` run asks the harness for its own link (`POST /links`):
  a fresh post-agent workspace, client, ACTIVE Instagram account, and an API
  key with `drafts:write`, `media:write` and `analytics:read`, created through
  post-agent's real API-key route. A harness can serve several runs; start a
  fresh one when you want a clean slate.
- Against the real post-agent the simulated clock starts at the current time,
  because post-agent checks proposed publish times against its own clock.
- When a run fails, read both sides: the jest output here (the app logs
  errors only) and the harness log, which has one line per API request with
  its status. Neither prints the API key.
