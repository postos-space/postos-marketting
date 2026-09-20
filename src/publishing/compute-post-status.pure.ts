import { PostStatus, VariantStatus } from '@prisma/client';

/**
 * Pure function computing post status from its variant statuses.
 *
 * Rules:
 * 1. Empty variants: preserves current status or defaults to DRAFT.
 * 2. Any variant is PUBLISHING -> PUBLISHING.
 * 3. All variants are PUBLISHED -> PUBLISHED.
 * 4. All variants are FAILED or NEEDS_REVIEW -> FAILED.
 * 5. PUBLISHED mixed with FAILED/NEEDS_REVIEW and nothing pending (no DRAFT/SCHEDULED) -> PARTIALLY_PUBLISHED.
 * 6. Otherwise keep AWAITING_APPROVAL / DRAFT as appropriate.
 */
export function computePostStatus(
  variantStatuses: VariantStatus[],
  currentPostStatus?: PostStatus,
): PostStatus {
  if (variantStatuses.length === 0) {
    return currentPostStatus ?? PostStatus.DRAFT;
  }

  // 1. Any PUBLISHING -> PUBLISHING
  if (variantStatuses.some((s) => s === VariantStatus.PUBLISHING)) {
    return PostStatus.PUBLISHING;
  }

  // 2. All PUBLISHED -> PUBLISHED
  if (variantStatuses.every((s) => s === VariantStatus.PUBLISHED)) {
    return PostStatus.PUBLISHED;
  }

  // 3. All FAILED or NEEDS_REVIEW -> FAILED
  if (
    variantStatuses.every(
      (s) => s === VariantStatus.FAILED || s === VariantStatus.NEEDS_REVIEW,
    )
  ) {
    return PostStatus.FAILED;
  }

  // 4. PUBLISHED mixed with FAILED/NEEDS_REVIEW and nothing pending
  const hasPublished = variantStatuses.some((s) => s === VariantStatus.PUBLISHED);
  const hasPending = variantStatuses.some(
    (s) => s === VariantStatus.DRAFT || s === VariantStatus.SCHEDULED,
  );

  if (hasPublished && !hasPending) {
    return PostStatus.PARTIALLY_PUBLISHED;
  }

  // 5. Otherwise, keep current post status or fallback to AWAITING_APPROVAL/DRAFT
  return currentPostStatus ?? PostStatus.AWAITING_APPROVAL;
}
