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

**Context:** Eng review CQ-1 / TODO-2. Its only callers are the copied publishing path being retired in design step 3. Check with `grep -rn platform-spec src test` before deleting.

**Effort:** S
**Priority:** P3
**Depends on:** Retirement of the copied publishing path (design "Changes in marketing-agent" step 3)
