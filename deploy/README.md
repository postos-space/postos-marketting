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
