import { type MetricsInput } from '../analytics/creative-performance.service.js';

/**
 * Job payload contracts.
 *
 * These live apart from the handlers that consume them so a producer can
 * describe work without importing the code that performs it. `ContentService`
 * previously imported its payload type straight from the processor, which drags
 * the whole agent graph into the request path at import time.
 */

export interface ContentGenerationJobData {
  jobRecordId: string;
  contentId: string;
  brandId: string;
  requestId: string;
  aspectRatio?: string;
}

export interface PerformanceSyncJobData {
  contentId: string;
  creativeId?: string;
  publicationId?: string;
  metrics: MetricsInput;
  raw?: Record<string, unknown>;
}

export interface PublishJobData {
  publicationId: string;
  requestId: string;
}
