# post-agent service API, as the marketing agent calls it

This is the contract `src/clients/postos/postos-api.client.ts` (and the types in
`postos-api.types.ts`) is built against. It was checked against post-agent's
code, `apps/api`, which is the source of truth:

- `src/service-api/drafts/**` (controller, `dto/service-drafts.dto.ts`) and
  `src/agents/tools/drafts.service.ts` (`createServiceDraft`,
  `validateServiceDraft`, `getServiceDraft`, issue codes)
- `src/service-api/media/**`, `src/media/dto/media.dto.ts`,
  `src/media/media.service.ts`, `src/media/storage.service.ts`
- `src/service-api/analytics/**`, `src/analytics/dto/analytics.dto.ts`,
  `src/analytics/analytics.service.ts` (posts paging, `publishedSince`),
  `src/analytics/metrics.pure.ts` (metric keys per platform)
- `src/common/errors/**` (envelope, `ErrorCode`), `src/common/guards/api-key.guard.ts`,
  `client.guard.ts`, `src/common/filters/all-exceptions.filter.ts`, and the
  `ValidationPipe` in `src/main.ts`
- `src/social/platform-spec/configs/social_media.json` and
  `content-validator.service.ts` (platform rules)

It was also cross-checked against `apps/api/openapi.json` (the 2026-10-06
export, which has all eight service paths below; re-checked against the
2026-10-07 export, which adds `CreateServiceDraftDto.proposeSchedule` and
changes no path or response schema). Every response component the
client parses (`ServiceDraftResponseDto`, `ServiceDraftValidationResponseDto`,
`ServiceDraftStatusResponseDto`, `CreateUploadResponseDto`, `MediaDto`,
`AnalyticsAccountDto`, `AnalyticsPostsPageDto`, `ErrorResponseDto`,
`DraftValidationErrorResponseDto`) was built from the export, once with every
property set and once with its nullable properties null, and parses with the
schemas in `postos-api.types.ts`; the client reads no field the export does not
declare, and `CreateServiceDraftDto` / `CreateUploadDto` match what it sends.
The export types `string | null` and `number | null` properties as untyped
nullable objects; the DTO sources say which they are. When post-agent moves,
change this file, `postos-api.types.ts` and `test/support/fake-post-agent.ts`
together.

The fake in `test/support/fake-post-agent.ts` answers like this contract (routes,
guard order, status codes, bodies, envelopes, codes, paging, platform rules). The
unit tests run the production client against it in-process (`fakePostosApi()`),
the client spec and `pnpm test:e2e` over HTTP (`startFakePostAgentServer`).
It proposes `proposeSchedule` times with post-agent's rule (posting windows and
gaps mirrored in `test/support/post-agent-rules.ts`, the client's timezone),
with one simplification: "now" is the test's clock, not a wall clock. It answers
one request at a time, which is what post-agent's per-client slot lock (below)
makes of drafts sent at the same moment.

## Conventions

- Base: `${POSTOS_API_BASE_URL}/api/v1/service/workspaces/:workspaceId/clients/:clientId`
- Auth: `Authorization: Bearer pk_…`, exactly `Bearer ` and `pk_` + 43 base64url
  characters (one workspace API key per brand, from SSM). The client trims the
  stored key: a key stored with a leading space would otherwise be a 401.
- JSON bodies, sent with `Content-Type: application/json`: post-agent's body
  parser (Express `json()`, strict) reads nothing else, so without the header
  the `ValidationPipe` sees `{}` and answers `400 VALIDATION_FAILED` for every
  required field. Bodies and queries are validated with `whitelist` and
  `forbidNonWhitelisted`: an unknown property is a 400.
- Workspace and client ids are post-agent's UUIDs. A client id that is not a
  UUID is a bare `500 INTERNAL_ERROR` (ClientGuard queries Postgres with it
  before any `ParseUUIDPipe` runs, and Postgres refuses it), which reads as an
  outage; the marketing settings API therefore only takes UUIDs (or `''` to
  unlink). A workspace id that is not the key's is `404 WORKSPACE_NOT_FOUND`.
- Response fields the client does not know are ignored. Each response is
  parsed with zod and mapped into the loop's own types (below).

### Errors

Every error is `{ statusCode, error, message, code }`. A 400
`VALIDATION_FAILED` adds `details: [{ field, message }]` (an array; `field` is a
path such as `variants.0.socialAccountId`), a 422 `DRAFT_VALIDATION_FAILED`
adds `variants` (below). A 5xx without its own code is `INTERNAL_ERROR`.

Checked in this order: the key (401), the workspace (404), the scope (403), the
key owner (401), the client (404, or 500 for a client id that is not a UUID), an
archived client (409, create routes only), path ids (400), then the body or query
(400), then the route itself.

| Status | Codes | Client error | What the loop does |
|---|---|---|---|
| 401 | `API_KEY_INVALID`, `API_KEY_REVOKED` (also: the owner left the workspace), `API_KEY_EXPIRED` | `PostosAuthError` | stops at once with a `postos_auth_failed` alert: the gate drops the brief, the handoff marks it HANDOFF_FAILED |
| 403 | `API_KEY_SCOPE_MISSING` | `PostosAuthError` | same |
| 404 | `WORKSPACE_NOT_FOUND`, `CLIENT_NOT_FOUND`, `POST_NOT_FOUND`, `MEDIA_NOT_FOUND`, `ACCOUNT_NOT_FOUND`, `POST_VARIANT_NOT_FOUND` | `PostosNotFoundError` | `getPost` → `null`; elsewhere a refusal. `WORKSPACE_NOT_FOUND` and `CLIENT_NOT_FOUND` (the brand's link no longer resolves for its key) also raise one `postos_link_broken` alert per write, handoff or watch job (`isLinkBroken` in `src/marketing-loop/postos-refusal.ts`) |
| 409 | `CLIENT_ARCHIVED`, `IDEMPOTENCY_KEY_CONFLICT`, `MEDIA_UPLOAD_INCOMPLETE` | `PostosApiError` (with `code`) | a refusal |
| 422 | `DRAFT_VALIDATION_FAILED` | `PostosValidationError` (`variants`, `summary()`) | gate: the one revision; handoff: one rewrite, then HANDOFF_REJECTED |
| 400 | `VALIDATION_FAILED` (`details`), `SCHEDULE_TIME_INVALID`, `MEDIA_TYPE_NOT_ALLOWED`, `MEDIA_INVALID`, `BAD_REQUEST`, `INVALID_JSON` | `PostosApiError` (with `code`, `details`) | a refusal (see the schedule retry) |
| 429, 5xx, timeout, no connection | e.g. `MEDIA_STORAGE_NOT_CONFIGURED` (503), `INTERNAL_ERROR` | `PostosTransientError` | SQS retries; on the last attempt the gate drops the brief, the handoff marks it HANDOFF_FAILED |

A refusal is not retried: the gate (MARKETING_WRITE) and the handoff drop the
brief at once, naming the call post-agent refused with its status and code
(`src/marketing-loop/postos-refusal.ts`), e.g. "post-agent refused the draft
check (HTTP 409 CLIENT_ARCHIVED): Client is archived".

Every error carries `status` and post-agent's `code`; `message` is post-agent's
message (plus the `details`), and for transient errors also says
`post-agent HTTP <status> <code> on <route>`.

## Drafts — scope `drafts:write`

### `POST posts/drafts`

```json
{
  "idempotencyKey": "<PostBrief id, a UUID>",
  "externalRef": "<PostBrief id>",
  "source": "MARKETING_AGENT",
  "variants": [{ "platform": "INSTAGRAM", "socialAccountId": "<optional, UUID>", "text": "caption\n\n#tags", "mediaIds": ["<media id>"] }],
  "scheduleAt": "2026-10-07T18:30",
  "proposeSchedule": true,
  "brandCheck": "passed | skipped",
  "originality": "checked | unchecked"
}
```

- 1–20 variants, at most 10 media ids each. `socialAccountId` must be an ACTIVE
  account of the client on that platform; without it post-agent takes the
  client's only ACTIVE account there (`ACCOUNT_AMBIGUOUS` when there are several).
- `brandCheck` (`passed | skipped`) is the marketing agent's brand check (its
  gate, on `AI_TAGGING_MODEL`); `skipped` means it did not run. Renamed from
  `jevCheck` in Scout v2, in both repos at once: same column and values in
  post-agent (`@map("jevCheck")`), and the old name is now an unknown field (400).
- `scheduleAt` is the client's local wall-clock time, `YYYY-MM-DDTHH:mm` without
  an offset, read in the client's timezone, 1 minute to 365 days ahead.
- `proposeSchedule` (optional boolean, default `false`; `null` counts as false;
  anything else is `400 VALIDATION_FAILED` with `details[{ field: "proposeSchedule" }]`).
  Ignored when `scheduleAt` is sent. Without `scheduleAt`:
  - absent/`false`: post-agent proposes no time: `proposedSchedule` is `null`
    and the approver picks a time or publishes on approval.
  - `true`: post-agent proposes the time and stores it as the post's
    `scheduledAt`, like a `scheduleAt`. It is the earliest slot from today to 14
    days ahead (client timezone, at least 15 minutes ahead) that is a posting
    slot of **every** variant's platform per `social_media.json`: INSTAGRAM
    Mon–Fri 11:00/18:00, gap 240 min; LINKEDIN Tue–Thu 08:00/10:00/12:00, gap
    720; FACEBOOK Mon–Fri 09:00/13:00, gap 240; X Mon–Fri 09:00/12:00/17:00, gap
    60; TIKTOK/YOUTUBE none.
  - Each platform keeps its own gap from busy times on that platform: the
    client's SCHEDULED/PUBLISHING variants and the client's AWAITING_APPROVAL
    posts that already have a proposed time, so drafts sent one after another
    get different slots.
  - A platform without windows, or no shared slot (e.g. INSTAGRAM + LINKEDIN),
    gives `proposedSchedule: null` and `scheduledAt` null, still `201`, never a
    `400`. Computed only after every variant passes.
  - A replay returns the stored proposal and does not propose again.

  The loop sends one or the other, never both: `scheduleAt` when the brief has a
  Strategist time, else `proposeSchedule: true` (`buildServiceDraftRequest` in
  `src/marketing-loop/briefs.pure.ts`, for next-post and batch briefs alike).
  post-agent proposes from its own clock. Drafts of one client sent at the same
  moment (a batch handed off in parallel) are proposed one at a time: a draft
  with a time takes a per-client lock (`pg_advisory_xact_lock`) before the busy
  times are read and holds it until the post is stored, so each one sees the
  times stored before it and they get different slots, exactly as when they are
  sent one after another.
- Order: an idempotency key that already stored a post → `200` with that post
  (current status, `warnings: []`), or `409 IDEMPOTENCY_KEY_CONFLICT` when the
  post belongs to another client of the workspace (keys are unique per
  workspace); then `scheduleAt` → `400 SCHEDULE_TIME_INVALID`; then every variant
  → `422 DRAFT_VALIDATION_FAILED` with nothing stored and the key still unused;
  else the post is stored as AWAITING_APPROVAL → `201`. It never touches other posts.
- `201` / `200` body (ServiceDraftResponseDto):

```json
{
  "postId": "…", "status": "AWAITING_APPROVAL", "externalRef": "…", "source": "MARKETING_AGENT",
  "brandCheck": "passed", "originality": "checked", "createdAt": "2026-10-05T09:00:00.000Z",
  "variants": [{ "variantId": "…", "platform": "INSTAGRAM", "socialAccountId": "…", "accountName": "Brand IG",
                 "status": "DRAFT", "validationStatus": "PASSED", "mediaIds": ["…"] }],
  "proposedSchedule": { "localDateTime": "2026-10-07T18:30", "timezone": "Asia/Kolkata", "utc": "2026-10-07T13:00:00.000Z" },
  "warnings": [{ "code": "DUPLICATE_CONTENT", "message": "…", "platform": "INSTAGRAM" }]
}
```

  The client returns it with `created: status === 201`. Only `postId` and
  `status` may fail the parse: the post exists by the time the body arrives.
- `422` body: the envelope plus `variants`, one entry per request variant in
  request order, `errors` empty for a variant that passes:

```json
{ "statusCode": 422, "error": "Unprocessable Entity", "message": "Draft validation failed", "code": "DRAFT_VALIDATION_FAILED",
  "variants": [{ "platform": "INSTAGRAM", "errors": [{ "field": "media", "code": "MEDIA_REQUIRED", "message": "INSTAGRAM requires at least 1 media item(s)" }] },
               { "platform": "LINKEDIN", "errors": [] }] }
```

  Issue codes and their `field`: `ACCOUNT_NOT_FOUND` (`platform` when the
  platform has no ACTIVE account, `socialAccountId` when the named one is not
  one of them), `ACCOUNT_AMBIGUOUS` and `DUPLICATE_ACCOUNT` (`socialAccountId`),
  `DUPLICATE_MEDIA` and `MEDIA_NOT_FOUND` (`mediaIds`), and the platform rules:
  `EMPTY_TEXT`, `TEXT_TOO_LONG` (`text`), `MEDIA_REQUIRED`, `TOO_MANY_MEDIA`,
  `MEDIA_NOT_READY`, `UNSUPPORTED_MEDIA_TYPE`, `MEDIA_TOO_LARGE`,
  `ASPECT_RATIO_OUT_OF_RANGE`, `MEDIA_NOT_SUPPORTED` (`media`),
  `PLATFORM_DISABLED` (`platform`).

### `POST posts/drafts/validate`

Same body and the same checks, nothing written, the idempotency key not looked
up: `200 { valid, variants }` (the same `variants` as the 422). A bad
`scheduleAt` is still `400 SCHEDULE_TIME_INVALID`; an archived client `409`.
`proposeSchedule` is accepted and changes nothing here: no time is proposed,
the response stays `{ valid, variants }`.
The gate uses it, so platform rules live only in post-agent.

### A proposed time post-agent refuses

post-agent refuses a `scheduleAt` in the past, under a minute away or more than
365 days out (or not a real local time) with `400 SCHEDULE_TIME_INVALID`, on
both routes. The approver picks the time in post-agent anyway, so a refused
suggestion must not cost the post: when `validateDraft` or `createDraft` gets
that error for a request that had `scheduleAt`, the client sends the same
request once more without it and logs a warning (the brief id, the time and
post-agent's message; never the key). Whatever the second call returns is final.
A time in the wrong format is a `400 VALIDATION_FAILED` and is not retried.
Only `scheduleAt` is taken out: the retry carries `proposeSchedule` only if the
request already had it, and the loop never sends it next to a Strategist time,
so a refused Strategist time reaches the approver with no time at all.

### `GET posts/drafts/:postId`

The status of a post created through `POST posts/drafts`:

```json
200 { "postId": "…", "status": "AWAITING_APPROVAL", "externalRef": "…", "source": "MARKETING_AGENT",
      "scheduledAt": null, "publishedAt": null,
      "variants": [{ "variantId": "…", "platform": "INSTAGRAM", "status": "DRAFT", "externalPostUrl": null, "publishedAt": null }] }
```

Chat and user posts, other clients' or workspaces' posts and unknown ids are
`404 POST_NOT_FOUND`; an id that is not a UUID is `400 BAD_REQUEST`. Not refused
for archived clients. `getPost` returns `{ postId, status, externalRef }`, or
`null` on any 404; the watch job's pile-up guard reads AWAITING_APPROVAL here.

Why it exists: the watch job's pile-up guard must know whether drafts it handed
off are still AWAITING_APPROVAL, and the analytics routes only list published
variants, so a waiting or cancelled draft never shows there. `scheduledAt` is
the proposed time while AWAITING_APPROVAL (`scheduleAt` or the `proposeSchedule`
slot), the approved time once SCHEDULED. Covered by the same 401/403/404 tests
as every service route (post-agent `test/service-api-auth.e2e-spec.ts`,
`test/service-drafts.e2e-spec.ts`).

## Media — scope `media:write`

1. `POST media/uploads` `{ fileName (1–255), mimeType: "image/jpeg" | "image/png", sizeBytes (1–20 MB) }`
   → `201 { mediaId, uploadUrl, method: "PUT", headers: { "Content-Type": "image/jpeg" }, expiresInSeconds: 900 }`.
   A type or size outside those is `400 VALIDATION_FAILED`; an archived client
   `409 CLIENT_ARCHIVED`; storage not set up `503 MEDIA_STORAGE_NOT_CONFIGURED`.
2. `PUT uploadUrl` with the bytes and exactly `headers`: the presigned URL signs
   the Content-Type and the size, and expires after `expiresInSeconds`. A
   refused PUT (403) fails the upload; 5xx/429 is transient.
3. `POST media/uploads/:mediaId/complete` (no body) → `200` MediaDto
   `{ id, status, mimeType, sizeBytes, width, height, originalFilename, failureReason, previewUrl, createdAt }`.
   post-agent reads the bytes: not uploaded yet `409 MEDIA_UPLOAD_INCOMPLETE`;
   wrong size, unreadable, or not the declared type → marked FAILED,
   `400 MEDIA_INVALID`; another client's or unknown media `404 MEDIA_NOT_FOUND`.
   Idempotent for READY media. The client uses `id` as the media id and fails
   (`PostosApiError`, code `MEDIA_NOT_READY`, not transient) unless `status` is READY.
   `width` and `height` are the size as shown: post-agent reads the first 512 KB
   with image-size, swaps them for EXIF orientations 5–8, and only reads SOF0–SOF2
   frames (an arithmetic-coded or lossless JPEG has no size: `MEDIA_INVALID`).

Instagram drafts need exactly one READY `image/jpeg`, ≤ 8 MB, aspect ratio
0.8–1.91 (4:5 to 1.91:1), measured as shown. The loop checks a user's own upload
against the same type, size and aspect ratio (after EXIF rotation) when the
upload completes, so a phone photo stored landscape and shown 3:4 portrait is
refused there, before any writing, rather than at the gate.

## Analytics — scope `analytics:read`

### `GET analytics/accounts`

`200` a bare array of AnalyticsAccountDto, every account of the client that is
not DISCONNECTED, ordered by platform then name:

```json
[{ "id": "…", "platform": "INSTAGRAM", "accountType": "PERSON", "accountName": "Brand IG", "avatarUrl": null,
   "status": "ACTIVE", "followerCount": 1200, "lastSyncedAt": null,
   "needsReconnect": false, "missingScopes": [], "unavailable": null }]
```

`status` is ACTIVE or NEEDS_RECONNECT; `needsReconnect` means the analytics
scopes are missing (publishing is unaffected); `unavailable` says why an account
has no analytics (LinkedIn: `NO_API`). The client maps each to
`{ accountId: id, platform, name: accountName, handle: null, status, needsReconnect }`.

- post-agent drafts to ACTIVE accounts only, and `needsReconnect` does not stop
  a draft. `PostosAnalyticsReader.accountMap` (the account a draft names when
  the brief asks for none) takes the first ACTIVE account per platform,
  preferring one whose analytics are connected; naming one matters, since
  post-agent answers `ACCOUNT_AMBIGUOUS` when a platform has several ACTIVE
  accounts and the draft names none. `draftAccounts` keeps a next post on the
  accounts of the post it follows while they are ACTIVE, and falls back to the
  map otherwise. The gate's dry run and the handoff resolve accounts with it the
  same way, so the dry run checks the request the handoff sends.
- `PlanningContextService.publishablePlatforms` only counts platforms with an
  ACTIVE account: post-agent drafts to nothing else.

### `GET analytics/accounts/:accountId/posts`

Query: `range` (`7 | 30 | 90 | all`, default `30`), `publishedSince` (ISO 8601
date-time with `Z` or an offset), `sort` (a metric key or `date`; default the
platform's primary metric), `dir` (`asc | desc`, default `desc`), `page`
(default 1), `pageSize` (1–50, default 10). `range` and `publishedSince` both
apply and the later lower bound wins, so the client always sends `range=all`
(post-agent's default 30 days would cut a 180-day `publishedSince`). The bound
is inclusive. A page past the end answers the last page again.

`200` AnalyticsPostsPageDto:

```json
{ "columns": [{ "key": "reach", "label": "Reach", "kind": "count" }],
  "rows": [{ "variantId": "…", "postId": "…", "caption": "trimmed text", "text": "the text that went out",
             "publishedAt": "…", "externalPostUrl": "https://…", "mediaId": "<first media> | null",
             "externalRef": "<PostBrief id> | null", "source": "MARKETING_AGENT | null",
             "stats": { "reach": 700, "views": 900, "likes": 50, "comments": 6, "saves": 4, "shares": 1, "engagement": 6.79 } }],
  "total": 1, "page": 1, "pageSize": 50, "totalPages": 1, "sort": "date", "dir": "desc", "range": null }
```

`externalRef` and `source` are null for posts made in PostOS (by a person or
the chat). Unknown or DISCONNECTED account: `404 ACCOUNT_NOT_FOUND`.

The client asks `range=all&publishedSince=<ISO>&sort=date&dir=desc&pageSize=50`
from page 1 until `page >= totalPages`, at most 40 pages per account (2,000
posts; it logs a warning when it stops there), and skips a variant it already
has (a post published mid-read shifts the pages). `listPublishedPosts` takes the
account, because rows carry no platform. Each row becomes
`{ postId, variantId, platform: <the account's>, externalRef, source,
text: text || caption, publishedAt, mediaType: null, mediaCount: mediaId ? 1 : 0,
permalink: externalPostUrl, stats }`.

**Stats.** `stats` is the latest value per metric key; a key that is missing is
not synced yet. The keys depend on the platform (`metrics.pure.ts`):

| Platform | Per-post keys |
|---|---|
| Instagram | `reach`, `views`, `likes`, `comments`, `saves`, `shares`, `engagement` |
| Facebook | `views`, `reach`, `reactions`, `comments`, `shares`, `clicks`, `engagement` |
| X | `views`, `likes`, `replies`, `reposts`, `bookmarks`, `engagement` |
| LinkedIn, TikTok, YouTube | none (no analytics) |

The client maps them into the loop's `PostosPostStats` (the first present key
wins):

| Loop | post-agent |
|---|---|
| `impressions` | `impressions` ?? `views` |
| `reach` | `reach` |
| `likes` | `likes` ?? `reactions` |
| `comments` | `comments` ?? `replies` |
| `shares` | `shares` ?? `reposts` |
| `saves` | `saves` ?? `bookmarks` |
| `capturedAt` | `null` (not sent per row) |

post-agent's `engagement` (a percent, 0 when it had nothing to divide by) is not
copied into `engagementRate`: `lift.pure` computes every rate from the counts,
the same way for every post. When none of the counts is present, `stats` is
`null`, so the analyst never records a performance without data.

### `GET analytics/posts/:variantId`

AnalyticsPostDetailDto (`{ variantId, postId, account, caption, publishedAt,
externalPostUrl, mediaIds, syncedAt, nextSyncAt, tiles }`) for a published
variant of the client, else `404 POST_VARIANT_NOT_FOUND`. The loop does not use it.

## Platform rules (social_media.json)

What the gate's dry run enforces, for the platforms the loop plans for:

| Platform | Text | Media |
|---|---|---|
| Instagram | ≤ 2,200 characters, may be empty | exactly one `image/jpeg`, READY, ≤ 8 MB, aspect 0.8–1.91 |
| LinkedIn | required, ≤ 3,000 after escaping `\ ( ) [ ] { } < > @ # * _ ~ \|` | none (`MEDIA_NOT_SUPPORTED`) |
| Facebook | required, ≤ 63,206 | none (`MEDIA_NOT_SUPPORTED`) |
| X | required, ≤ 280 weighted (a URL counts 23, an emoji or CJK character 2) | none (`MEDIA_NOT_SUPPORTED`) |
| TikTok, YouTube | disabled (`PLATFORM_DISABLED`) | |

Only Instagram takes media, so the loop attaches a brief's image to Instagram
variants only (`IMAGE_PLATFORMS` in `src/marketing-loop/marketing.schemas.ts`,
`variantTakesImage` in `briefs.pure.ts`): the Facebook, LinkedIn and X variants
of a `single_image` brief go out as text, and a `single_image` brief without
Instagram gets no image at all (no render, no upload). `PUBLISHABLE_FORMATS`
still offers `single_image` on those platforms; taking it out would change the
Strategist prompt (re-record with `pnpm eval:live`) and rule out briefs that pair
Instagram with another platform. When post-agent adds media for a platform, add
it to `IMAGE_PLATFORMS`.
