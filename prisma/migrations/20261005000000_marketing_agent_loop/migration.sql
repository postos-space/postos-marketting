-- Marketing agent loop (docs/BUILD_PLAN.md §6): brand ↔ post-agent link and
-- pillar set, competitor handles and seed hashtags, the house account's Meta
-- budgets, trend signals (no captions: counts, labels, scores, MinHash only),
-- the watch job's idempotency rows, batch plans, post briefs and the handoff
-- outbox. Additive only; no existing column changes.

-- CreateEnum
CREATE TYPE "SignalSource" AS ENUM ('COMPETITOR', 'HASHTAG');

-- CreateEnum
CREATE TYPE "BatchPlanStatus" AS ENUM ('AWAITING_APPROVAL', 'APPROVED', 'REJECTED', 'CLOSED', 'EXPIRED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "PostBriefKind" AS ENUM ('NEXT_POST', 'BATCH');

-- CreateEnum
CREATE TYPE "PostBriefStatus" AS ENUM ('PLANNED', 'AWAITING_IMAGE', 'WRITTEN', 'GATED', 'HANDED_OFF', 'DROPPED', 'HANDOFF_REJECTED', 'HANDOFF_FAILED');

-- CreateEnum
CREATE TYPE "ImageSource" AS ENUM ('GENERATE', 'USER_UPLOAD');

-- CreateEnum
CREATE TYPE "JevCheckStatus" AS ENUM ('PENDING', 'PASSED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "OriginalityStatus" AS ENUM ('PENDING', 'CHECKED', 'UNCHECKED');

-- CreateEnum
CREATE TYPE "AnalyzedPostStatus" AS ENUM ('QUEUED', 'PLANNED', 'SKIPPED', 'FAILED');

-- AlterTable
ALTER TABLE "brands" ADD COLUMN     "currentPillarSet" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "pillarSetVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "postosClientId" TEXT,
ADD COLUMN     "postosWorkspaceId" TEXT;

-- CreateTable
CREATE TABLE "competitor_handles" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "followersCount" INTEGER,
    "validatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_handles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seed_hashtags" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "tag" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "seed_hashtags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hashtag_budget_uses" (
    "id" UUID NOT NULL,
    "tag" TEXT NOT NULL,
    "hashtagId" TEXT,
    "firstUsedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hashtag_budget_uses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_call_reservations" (
    "id" UUID NOT NULL,
    "calls" INTEGER NOT NULL,
    "purpose" TEXT NOT NULL,
    "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meta_call_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trend_signals" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "competitorHandleId" UUID,
    "scoutRunId" UUID NOT NULL,
    "source" "SignalSource" NOT NULL,
    "mediaId" TEXT NOT NULL,
    "permalink" TEXT,
    "handle" TEXT,
    "hashtag" TEXT,
    "mediaType" TEXT NOT NULL,
    "likeCount" INTEGER,
    "commentsCount" INTEGER NOT NULL DEFAULT 0,
    "followersCount" INTEGER,
    "postedAt" TIMESTAMP(3) NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "pillarSetVersion" INTEGER NOT NULL,
    "outlierScore" DOUBLE PRECISION NOT NULL,
    "brandFit" DOUBLE PRECISION NOT NULL,
    "percentile" DOUBLE PRECISION NOT NULL,
    "finalScore" DOUBLE PRECISION NOT NULL,
    "rank" INTEGER NOT NULL,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "minhash" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trend_signals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analyzed_posts" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "postosVariantId" TEXT NOT NULL,
    "postosPostId" TEXT NOT NULL,
    "platform" "Platform",
    "status" "AnalyzedPostStatus" NOT NULL DEFAULT 'QUEUED',
    "briefId" UUID,
    "analyzedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analyzed_posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batch_plans" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "conversationId" UUID,
    "requestedById" UUID,
    "status" "BatchPlanStatus" NOT NULL DEFAULT 'AWAITING_APPROVAL',
    "requestedCount" INTEGER NOT NULL,
    "pillarSetVersion" INTEGER NOT NULL,
    "plan" JSONB NOT NULL,
    "stage1" JSONB NOT NULL DEFAULT '{}',
    "stage1At" TIMESTAMP(3) NOT NULL,
    "degraded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rejectCount" INTEGER NOT NULL DEFAULT 0,
    "feedback" TEXT,
    "previousPlanId" UUID,
    "requestKey" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "deliveryReportedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "batch_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "post_briefs" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "batchPlanId" UUID,
    "kind" "PostBriefKind" NOT NULL,
    "brief" JSONB NOT NULL,
    "platforms" "Platform"[],
    "imageSource" "ImageSource" NOT NULL DEFAULT 'GENERATE',
    "userImageKey" TEXT,
    "draft" JSONB,
    "status" "PostBriefStatus" NOT NULL DEFAULT 'PLANNED',
    "revisionsUsed" INTEGER NOT NULL DEFAULT 0,
    "revisionReason" TEXT,
    "dropReason" TEXT,
    "driverIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "signalIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attribution" JSONB NOT NULL DEFAULT '[]',
    "pillarSetVersion" INTEGER NOT NULL,
    "imageKey" TEXT,
    "postosMediaId" TEXT,
    "postosMediaKey" TEXT,
    "postosPostId" TEXT,
    "jevCheck" "JevCheckStatus" NOT NULL DEFAULT 'PENDING',
    "originality" "OriginalityStatus" NOT NULL DEFAULT 'PENDING',
    "contentId" UUID,
    "sourceAnalyzedPostId" UUID,
    "conversationId" UUID,
    "handedOffAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "post_briefs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "handoff_outbox" (
    "id" UUID NOT NULL,
    "briefId" UUID NOT NULL,
    "enqueuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "handoff_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketing_system_state" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "marketing_system_state_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "competitor_handles_brandId_username_key" ON "competitor_handles"("brandId", "username");

-- CreateIndex
CREATE UNIQUE INDEX "seed_hashtags_brandId_tag_key" ON "seed_hashtags"("brandId", "tag");

-- CreateIndex
CREATE UNIQUE INDEX "hashtag_budget_uses_tag_key" ON "hashtag_budget_uses"("tag");

-- CreateIndex
CREATE INDEX "hashtag_budget_uses_firstUsedAt_idx" ON "hashtag_budget_uses"("firstUsedAt");

-- CreateIndex
CREATE INDEX "meta_call_reservations_reservedAt_idx" ON "meta_call_reservations"("reservedAt");

-- CreateIndex
CREATE INDEX "trend_signals_brandId_createdAt_idx" ON "trend_signals"("brandId", "createdAt");

-- CreateIndex
CREATE INDEX "trend_signals_brandId_scoutRunId_idx" ON "trend_signals"("brandId", "scoutRunId");

-- CreateIndex
CREATE INDEX "trend_signals_createdAt_idx" ON "trend_signals"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "analyzed_posts_postosVariantId_key" ON "analyzed_posts"("postosVariantId");

-- CreateIndex
CREATE INDEX "analyzed_posts_brandId_analyzedAt_idx" ON "analyzed_posts"("brandId", "analyzedAt");

-- CreateIndex
CREATE INDEX "analyzed_posts_postosPostId_idx" ON "analyzed_posts"("postosPostId");

-- CreateIndex
CREATE UNIQUE INDEX "batch_plans_requestKey_key" ON "batch_plans"("requestKey");

-- CreateIndex
CREATE INDEX "batch_plans_brandId_status_idx" ON "batch_plans"("brandId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "post_briefs_contentId_key" ON "post_briefs"("contentId");

-- CreateIndex
CREATE INDEX "post_briefs_brandId_createdAt_idx" ON "post_briefs"("brandId", "createdAt");

-- CreateIndex
CREATE INDEX "post_briefs_brandId_kind_status_idx" ON "post_briefs"("brandId", "kind", "status");

-- CreateIndex
CREATE INDEX "post_briefs_batchPlanId_idx" ON "post_briefs"("batchPlanId");

-- CreateIndex
CREATE UNIQUE INDEX "handoff_outbox_briefId_key" ON "handoff_outbox"("briefId");

-- CreateIndex
CREATE INDEX "handoff_outbox_sentAt_enqueuedAt_idx" ON "handoff_outbox"("sentAt", "enqueuedAt");

-- AddForeignKey
ALTER TABLE "competitor_handles" ADD CONSTRAINT "competitor_handles_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seed_hashtags" ADD CONSTRAINT "seed_hashtags_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trend_signals" ADD CONSTRAINT "trend_signals_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trend_signals" ADD CONSTRAINT "trend_signals_competitorHandleId_fkey" FOREIGN KEY ("competitorHandleId") REFERENCES "competitor_handles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analyzed_posts" ADD CONSTRAINT "analyzed_posts_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batch_plans" ADD CONSTRAINT "batch_plans_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_briefs" ADD CONSTRAINT "post_briefs_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_briefs" ADD CONSTRAINT "post_briefs_batchPlanId_fkey" FOREIGN KEY ("batchPlanId") REFERENCES "batch_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_briefs" ADD CONSTRAINT "post_briefs_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "contents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handoff_outbox" ADD CONSTRAINT "handoff_outbox_briefId_fkey" FOREIGN KEY ("briefId") REFERENCES "post_briefs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

