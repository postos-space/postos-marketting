-- Scout v2 (docs/SCOUT_V2_BUILD_PLAN.md §3). Additive only: new columns with defaults or
-- NULL, new tables, new enums. No caption or embedding column anywhere. The
-- jevCheck → brandCheck rename is Prisma-side only (@map / @@map): same column, same type.

-- CreateEnum
CREATE TYPE "SuggestedCompetitorStatus" AS ENUM ('QUEUED', 'SUGGESTED', 'APPROVED', 'DISMISSED', 'INVALID');

-- CreateEnum
CREATE TYPE "MediaFamily" AS ENUM ('REEL', 'IMAGE');

-- AlterTable
ALTER TABLE "brands" ADD COLUMN     "hashtagSearchEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "competitor_handles" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'MANUAL';

-- AlterTable
ALTER TABLE "trend_signals" ADD COLUMN     "mediaProductType" TEXT,
ADD COLUMN     "relevance" DOUBLE PRECISION,
ADD COLUMN     "relevanceUnknown" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "viewCount" INTEGER,
ADD COLUMN     "viewRate" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "suggested_competitors" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "mentionCount" INTEGER NOT NULL DEFAULT 0,
    "distinctCompetitors" INTEGER NOT NULL DEFAULT 0,
    "status" "SuggestedCompetitorStatus" NOT NULL DEFAULT 'QUEUED',
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "recheckAfter" TIMESTAMP(3),

    CONSTRAINT "suggested_competitors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_media_snapshots" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "competitorHandleId" UUID NOT NULL,
    "mediaId" TEXT NOT NULL,
    "mediaFamily" "MediaFamily" NOT NULL,
    "ageHours" DOUBLE PRECISION NOT NULL,
    "viewCount" INTEGER,
    "engagement" INTEGER NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_media_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "own_post_snapshots" (
    "id" UUID NOT NULL,
    "brandId" UUID NOT NULL,
    "postosVariantId" TEXT NOT NULL,
    "mediaFamily" "MediaFamily" NOT NULL,
    "views" INTEGER,
    "engagement" INTEGER NOT NULL,
    "ageHours" DOUBLE PRECISION NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "own_post_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tag_cache" (
    "brandId" UUID NOT NULL,
    "mediaId" TEXT NOT NULL,
    "pillarSetVersion" INTEGER NOT NULL,
    "labels" JSONB NOT NULL,
    "relevance" DOUBLE PRECISION NOT NULL,
    "relevanceUnknown" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "suggested_competitors_brandId_status_idx" ON "suggested_competitors"("brandId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "suggested_competitors_brandId_username_key" ON "suggested_competitors"("brandId", "username");

-- CreateIndex
CREATE INDEX "competitor_media_snapshots_brandId_competitorHandleId_captu_idx" ON "competitor_media_snapshots"("brandId", "competitorHandleId", "capturedAt");

-- CreateIndex
CREATE INDEX "competitor_media_snapshots_capturedAt_idx" ON "competitor_media_snapshots"("capturedAt");

-- CreateIndex
CREATE UNIQUE INDEX "own_post_snapshots_postosVariantId_key" ON "own_post_snapshots"("postosVariantId");

-- CreateIndex
CREATE INDEX "own_post_snapshots_brandId_mediaFamily_capturedAt_idx" ON "own_post_snapshots"("brandId", "mediaFamily", "capturedAt");

-- CreateIndex
CREATE INDEX "tag_cache_createdAt_idx" ON "tag_cache"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "tag_cache_brandId_mediaId_pillarSetVersion_key" ON "tag_cache"("brandId", "mediaId", "pillarSetVersion");

-- AddForeignKey
ALTER TABLE "suggested_competitors" ADD CONSTRAINT "suggested_competitors_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "competitor_media_snapshots" ADD CONSTRAINT "competitor_media_snapshots_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "competitor_media_snapshots" ADD CONSTRAINT "competitor_media_snapshots_competitorHandleId_fkey" FOREIGN KEY ("competitorHandleId") REFERENCES "competitor_handles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "own_post_snapshots" ADD CONSTRAINT "own_post_snapshots_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tag_cache" ADD CONSTRAINT "tag_cache_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

