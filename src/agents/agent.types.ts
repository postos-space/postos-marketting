import {
  Brand,
  BrandGuideline,
  Campaign,
  ContentType,
  Objective,
  Platform,
  Product,
} from '@prisma/client';
import { AspectRatio } from '../config/image-dimensions.config.js';
import { PlatformProfile } from '../config/platform.config.js';
import { RecalledMemory } from '../memory/memory.service.js';
import { BrandPriors } from '../memory/creative-memory.service.js';

/**
 * The immutable brief every agent receives. Assembled once by the orchestrator
 * so all sub-agents reason over identical inputs (§7, §8).
 */
export interface GenerationContext {
  requestId: string;
  brand: Brand & { guidelines: BrandGuideline[] };
  product: Product | null;
  campaign: Campaign | null;
  platform: Platform;
  platformProfile: PlatformProfile;
  contentType: ContentType;
  objective: Objective;
  topic: string;
  aspectRatio: AspectRatio;
  memories: RecalledMemory[];
  priors: BrandPriors;
  /** Evidence lines derived from measured performance. */
  priorLines: string[];
  /** QA findings from the previous attempt, fed back on a retry. */
  previousIssues?: string[];
  attempt: number;
}

export interface AgentRunMeta {
  agent: string;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface AgentResult<T> {
  output: T;
  meta: AgentRunMeta;
}
