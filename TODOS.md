# TODOS

## Marketing Agent

### Check Meta Platform Terms before sending competitor captions to Jev

**What:** Read Meta's Platform Terms on service providers and Platform Data; confirm Jev (TypeSafe) may process competitor captions from Business Discovery / Hashtag Search, or switch competitor tagging to self-hosted Laya.

**Why:** The Scout sends Meta Platform Data to a third-party classifier; Meta restricts sharing and app review asks about it. Unverified risk (eng review ARCH-3, confidence 5/10).

**Context:** Design doc `docs/designs/marketing-agent-loop.md` → "Decision-model client" and "Competitor data retention". Laya's `laya-serve` claims a Jev-compatible endpoint, so a switch should be a config change (verify). Do this before submitting the Meta app for review.

**Effort:** S
**Priority:** P2
**Depends on:** None (blocks Meta app review submission)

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

**What:** Run `AI_PROVIDER=anthropic AI_API_KEY=… pnpm eval:live` once, review the diff in `test/eval/recordings/`, and commit it.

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
