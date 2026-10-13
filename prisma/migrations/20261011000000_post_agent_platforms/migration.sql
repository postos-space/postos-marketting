-- Connectors build (post-agent docs/CONNECTORS_BUILD_PLAN.md, Phase 7): the Platform enum gains
-- every platform post-agent now publishes to. Additive only.

-- AlterEnum
ALTER TYPE "Platform" ADD VALUE 'BLUESKY';
ALTER TYPE "Platform" ADD VALUE 'MASTODON';
ALTER TYPE "Platform" ADD VALUE 'PINTEREST';
ALTER TYPE "Platform" ADD VALUE 'DRIBBBLE';
