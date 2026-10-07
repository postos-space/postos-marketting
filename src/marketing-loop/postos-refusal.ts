import { safeErrorMessage } from '../common/observability/redact.js';
import {
  PostosApiError,
  PostosAuthError,
  PostosNotConfiguredError,
  PostosTransientError,
  type PostosBrandLink,
} from '../clients/postos/postos-api.client.js';
import { PostosCredentialsMissingError } from '../clients/postos/postos-credentials.js';

/**
 * How the loop reads a failed post-agent call, shared by the write job's gate
 * step, the handoff and the watch:
 *
 *   key refusal (401/403, no key, no link) → stop at once and alert
 *   transient (5xx, 429, timeout, no connection, or not post-agent's error) → retry
 *   anything else post-agent refused (a 4xx) → drop, naming the call, status and code;
 *     a broken link (404 WORKSPACE_NOT_FOUND or CLIENT_NOT_FOUND) also alerts
 */

/** The post-agent call a brief was in when it failed. */
export type PostosStep = 'accounts' | 'image' | 'validate' | 'draft';

/** The watch's own post-agent reads. */
export type PostosRead = 'status' | 'published';

const STEP_NAMES: Record<PostosStep | PostosRead, string> = {
  accounts: 'the account lookup',
  image: 'the image upload',
  validate: 'the draft check',
  draft: 'the draft',
  status: 'the next-post status check',
  published: 'the published-posts read',
};

/** Refusals that say more than their status, in the user's words. */
const REFUSAL_REASONS: Record<string, string> = {
  CLIENT_ARCHIVED: "the brand's PostOS client is archived",
  IDEMPOTENCY_KEY_CONFLICT: 'its id is already used by a post of another PostOS client',
  WORKSPACE_NOT_FOUND: 'the linked PostOS workspace was not found',
  CLIENT_NOT_FOUND: 'the linked PostOS client was not found',
  MEDIA_INVALID: 'the image failed its checks',
  MEDIA_NOT_READY: 'the image did not finish uploading',
  MEDIA_UPLOAD_INCOMPLETE: 'the image did not finish uploading',
};

/** The marketing agent's key or link is unusable: no retry can fix it, a person has to. */
export function isKeyRefusal(error: unknown): boolean {
  return (
    error instanceof PostosAuthError ||
    error instanceof PostosNotConfiguredError ||
    error instanceof PostosCredentialsMissingError
  );
}

/** post-agent's 404 codes for a brand link it no longer resolves for the key. */
const LINK_BROKEN_CODES: ReadonlySet<string> = new Set(['WORKSPACE_NOT_FOUND', 'CLIENT_NOT_FOUND']);

/**
 * The brand's postosWorkspaceId/postosClientId no longer resolve for its key:
 * post-agent answered 404 WORKSPACE_NOT_FOUND (the workspace is gone, or the
 * key is another workspace's) or 404 CLIENT_NOT_FOUND. Not a key refusal and
 * not retryable: it is handled like any other refusal, plus one
 * postos_link_broken alert per job, because only a person can re-link the brand.
 */
export function isLinkBroken(error: unknown): error is PostosApiError {
  return (
    error instanceof PostosApiError &&
    error.status === 404 &&
    error.code !== undefined &&
    LINK_BROKEN_CODES.has(error.code)
  );
}

/** Which part of the loop met the broken link. */
export type LinkBrokenJob = 'gate' | 'handoff' | 'watch';

export interface LinkBrokenContext {
  brand: PostosBrandLink;
  job: LinkBrokenJob;
  step: PostosStep | PostosRead;
  /** The brief whose call met it first, when there is one. */
  briefId?: string;
}

/**
 * The postos_link_broken alert. Built only from the status, the code, the step
 * and the brand's link ids: never post-agent's message, a header or anything
 * read with the key, so no secret can reach the log line or the event row.
 */
export function linkBrokenAlert(
  error: PostosApiError,
  context: LinkBrokenContext,
): { message: string; data: { brandId: string } & Record<string, unknown> } {
  const { brand, job, step, briefId } = context;
  const code = error.code ?? 'NOT_FOUND';
  const what = code === 'WORKSPACE_NOT_FOUND' ? 'workspace' : 'client';
  return {
    message:
      `post-agent no longer finds the PostOS ${what} brand ${brand.id} is linked to ` +
      `(HTTP 404 ${code} on ${STEP_NAMES[step]}, in the ${job}): its postosWorkspaceId and ` +
      'postosClientId no longer resolve for its key. Re-link the brand to the workspace and client its key belongs to.',
    data: {
      brandId: brand.id,
      job,
      step,
      status: 404,
      code,
      postosWorkspaceId: brand.postosWorkspaceId,
      postosClientId: brand.postosClientId,
      ...(briefId ? { briefId } : {}),
    },
  };
}

/** Worth sending again later: an outage, or a failure that is not one of post-agent's answers. */
export function isRetryable(error: unknown): boolean {
  if (isKeyRefusal(error)) return false;
  return error instanceof PostosTransientError || !(error instanceof PostosApiError);
}

/** `HTTP 409 CLIENT_ARCHIVED`, or '' when post-agent never answered with an error. */
export function refusalTag(error: unknown): string {
  if (!(error instanceof PostosApiError)) return '';
  const { status, code } = error;
  if (!code && (status === null || status < 400)) return '';
  return [status === null ? null : `HTTP ${status}`, code].filter(Boolean).join(' ');
}

/**
 * What post-agent refused, by the call it refused and its status and code: the
 * drop reason (which the delivery report shows) and the chat wording. A failure
 * post-agent did not answer with (no image to upload, an unreadable 2xx body)
 * is not called a refusal.
 */
export function describeRefusal(error: unknown, step: PostosStep): { dropReason: string; why: string } {
  const what = STEP_NAMES[step];
  const message = safeErrorMessage(error);
  const tag = refusalTag(error);
  if (!tag) {
    return { dropReason: `${what} failed: ${message}`.slice(0, 2000), why: `${what} failed (${message})` };
  }
  const code = error instanceof PostosApiError ? error.code : undefined;
  const because = code ? REFUSAL_REASONS[code] : undefined;
  return {
    dropReason: `post-agent refused ${what} (${tag}): ${message}`.slice(0, 2000),
    why: `PostOS refused ${what}${because ? ` because ${because}` : ''} (${tag})`,
  };
}
