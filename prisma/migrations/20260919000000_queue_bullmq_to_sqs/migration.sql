-- The queue driver moved from BullMQ/Redis to Amazon SQS, so the column now
-- holds an SQS MessageId. Renamed rather than dropped and re-added: existing
-- rows keep their history, and the old ids stay readable for correlation.
ALTER TABLE "generation_jobs" RENAME COLUMN "bullJobId" TO "messageId";

ALTER INDEX "generation_jobs_bullJobId_idx" RENAME TO "generation_jobs_messageId_idx";
