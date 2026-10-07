import { ConflictException } from '@nestjs/common';
import { mockStrategistFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import { STRATEGIST_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { noImageReason, planImageNote } from '../../src/marketing-loop/services/batch-plan.service.js';
import { createMarketingHarness } from '../support/marketing-harness.js';
import { solidJpeg } from '../support/marketing-fakes.js';

/**
 * Only a post with an Instagram variant carries an image (IMAGE_PLATFORMS,
 * needsImage). The plan message, set_image_source and the upload endpoints
 * offer an image choice for those posts only, and name the others as text.
 */

const RULES = 'a JPEG under 8 MB, from 4:5 portrait to 1.91:1 landscape';

/** Post 1 carries the image on Instagram only; posts 2 and 3 go out as text. */
const SHAPES = [
  { format: 'single_image', platforms: ['INSTAGRAM', 'FACEBOOK'] },
  { format: 'text', platforms: ['LINKEDIN'] },
  { format: 'single_image', platforms: ['FACEBOOK'] },
] as const;

async function mixedPlan() {
  const h = createMarketingHarness({
    accounts: [
      { platform: 'INSTAGRAM', accountName: 'Brand IG' },
      { platform: 'FACEBOOK', accountName: 'Brand FB' },
      { platform: 'LINKEDIN', accountName: 'Brand LI' },
    ],
  });
  h.ai.handlers[STRATEGIST_SCHEMA_NAME] = ({ prompt }: { prompt: string }) => {
    const plan = mockStrategistFixture(prompt) as { briefs: Array<Record<string, unknown>> };
    return { ...plan, briefs: plan.briefs.map((brief, index) => ({ ...brief, ...SHAPES[index] })) };
  };
  const { brand, owner, conversation } = h.seedBrand();
  const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });
  await (tools.request_batch as any).execute({ count: 3 });
  expect((await h.drain()).errors).toEqual([]);
  const plan = h.db.table('batchPlan').at(-1)!;
  const [withImage, linkedinText, facebookOnly] = plan.plan.briefs as Array<{
    id: string;
    angle: string;
    platforms: string[];
    imageSource: string;
    userImageKey?: string | null;
  }>;
  expect([withImage, linkedinText, facebookOnly].map((brief) => brief.platforms)).toEqual(
    SHAPES.map((shape) => shape.platforms),
  );
  return { h, brand, tools, plan, withImage, linkedinText, facebookOnly };
}

const textReason = (brief: { id: string; angle: string }, platforms: string) =>
  `Post ${brief.id} ("${brief.angle}") goes out as text on ${platforms}, so it carries no image: ` +
  'there is nothing to generate or upload for it. Only Instagram posts carry an image.';

const uploadKey = (brandId: string, briefId: string) => `brands/${brandId}/uploads/briefs/${briefId}/photo.jpg`;

describe('the batch-plan message offers an image only for the posts that carry one', () => {
  it('names the image posts, the text posts, and the versions of an image post that go out as text', async () => {
    const { h, brand } = await mixedPlan();

    const message = h.messages(brand.id).find((entry) => entry.marketing?.kind === 'batch_plan')!;
    const lines = message.text.split('\n');
    expect(lines.at(-1)).toBe(
      `Post 1 gets a generated image unless you tell me you will upload your own for it (${RULES}). ` +
        'Posts 2 and 3 go out as text: only Instagram posts carry an image. ' +
        'Post 1: the image goes on the Instagram version only; the Facebook version goes out as text.',
    );
    expect(message.text).not.toContain('Every post gets');
  });

  it('planImageNote: every post, one post, none, and several of each', () => {
    type Shape = Parameters<typeof planImageNote>[0][number];
    const instagram: Shape = { format: 'single_image', platforms: ['INSTAGRAM'] };
    const facebook: Shape = { format: 'single_image', platforms: ['FACEBOOK'] };
    const linkedin: Shape = { format: 'text', platforms: ['LINKEDIN'] };
    const everywhere: Shape = { format: 'single_image', platforms: ['INSTAGRAM', 'FACEBOOK', 'LINKEDIN'] };

    // The wording the plan used before, now only when it is true.
    expect(planImageNote([instagram, instagram])).toBe(
      `Every post gets a generated image unless you tell me you will upload your own for it (${RULES}).`,
    );
    expect(planImageNote([instagram])).toBe(
      `This post gets a generated image unless you tell me you will upload your own for it (${RULES}).`,
    );
    expect(planImageNote([facebook, linkedin])).toBe(
      'These posts go out as text: only Instagram posts carry an image, so there is no image to generate or upload.',
    );
    expect(planImageNote([linkedin])).toBe(
      'This post goes out as text: only Instagram posts carry an image, so there is no image to generate or upload.',
    );
    expect(planImageNote([instagram, linkedin, everywhere, facebook])).toBe(
      `Posts 1 and 3 get a generated image unless you tell me you will upload your own for them (${RULES}). ` +
        'Posts 2 and 4 go out as text: only Instagram posts carry an image. ' +
        'Post 3: the image goes on the Instagram version only; the Facebook and LinkedIn versions go out as text.',
    );
    // A text-format post for Instagram still carries an image: Instagram requires one.
    expect(noImageReason({ id: 'p', angle: 'a', format: 'text', platforms: ['INSTAGRAM'] })).toBeNull();
  });
});

describe('set_image_source refuses a post that goes out as text', () => {
  it('in the plan: names the post and its platforms, for either source, and changes nothing', async () => {
    const { tools, plan, withImage, linkedinText, facebookOnly } = await mixedPlan();
    const before = JSON.stringify(plan.plan);

    for (const imageSource of ['USER_UPLOAD', 'GENERATE']) {
      await expect((tools.set_image_source as any).execute({ briefId: linkedinText.id, imageSource })).resolves.toEqual({
        success: false,
        error: textReason(linkedinText, 'LinkedIn'),
      });
    }
    // An image post for a platform post-agent takes no media for is a text post too.
    await expect(
      (tools.set_image_source as any).execute({ briefId: facebookOnly.id, imageSource: 'USER_UPLOAD' }),
    ).resolves.toEqual({ success: false, error: textReason(facebookOnly, 'Facebook') });
    expect(JSON.stringify(plan.plan)).toBe(before);

    // The post with an Instagram version still takes the choice.
    const set: any = await (tools.set_image_source as any).execute({ briefId: withImage.id, imageSource: 'USER_UPLOAD' });
    expect(set).toEqual({ success: true, message: `That post will wait for the user’s image (${RULES}).` });
    expect(plan.plan.briefs.map((brief: { imageSource: string }) => brief.imageSource)).toEqual([
      'USER_UPLOAD',
      'GENERATE',
      'GENERATE',
    ]);
  });

  it('on an approved, unwritten brief: refused with the same reason, and nothing is re-queued', async () => {
    const { h, brand, tools, linkedinText } = await mixedPlan();
    await h.services.plans.approve(brand.id);
    const writes = h.publisher.ofType('MARKETING_WRITE').length;
    const row = h.db.table('postBrief').find((brief) => brief.id === linkedinText.id)!;
    expect(row.status).toBe('PLANNED');

    const result: any = await (tools.set_image_source as any).execute({ briefId: row.id, imageSource: 'USER_UPLOAD' });

    expect(result).toEqual({ success: false, error: textReason(linkedinText, 'LinkedIn') });
    expect(row).toMatchObject({ imageSource: 'GENERATE', userImageKey: null, status: 'PLANNED' });
    expect(h.publisher.ofType('MARKETING_WRITE')).toHaveLength(writes);
    await expect(h.services.plans.setImageSource(brand.id, row.id, 'GENERATE')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('tells the model which posts carry an image', async () => {
    const { tools } = await mixedPlan();
    expect((tools.set_image_source as any).description).toContain(
      'Only Instagram posts carry an image; a post planned only for other platforms goes out as text and is refused',
    );
  });
});

describe('the image-upload endpoints refuse a post that goes out as text', () => {
  it('presign: 409 for a text plan entry or brief, naming it and its platforms; an image post still gets a URL', async () => {
    const { h, brand, withImage, linkedinText, facebookOnly } = await mixedPlan();

    const refused = h.services.uploads.createUpload(brand.id, linkedinText.id);
    await expect(refused).rejects.toBeInstanceOf(ConflictException);
    await expect(refused).rejects.toThrow(textReason(linkedinText, 'LinkedIn'));
    await expect(h.services.uploads.createUpload(brand.id, facebookOnly.id)).rejects.toThrow(
      textReason(facebookOnly, 'Facebook'),
    );
    await expect(h.services.uploads.createUpload(brand.id, withImage.id)).resolves.toMatchObject({
      briefId: withImage.id,
      method: 'PUT',
    });

    // The same once the plan is approved and the briefs are stored.
    await h.services.plans.approve(brand.id);
    await expect(h.services.uploads.createUpload(brand.id, linkedinText.id)).rejects.toThrow(
      textReason(linkedinText, 'LinkedIn'),
    );
  });

  it('complete: 409 before anything is read or attached, for a plan entry and for a stored brief', async () => {
    const { h, brand, plan, linkedinText, facebookOnly } = await mixedPlan();
    const key = uploadKey(brand.id, linkedinText.id);
    await h.storageProvider.upload({ key, body: await solidJpeg(1080, 1350), contentType: 'image/jpeg' });

    await expect(h.services.uploads.complete(brand.id, linkedinText.id, key)).rejects.toThrow(
      textReason(linkedinText, 'LinkedIn'),
    );
    expect(plan.plan.briefs[1]).toMatchObject({ imageSource: 'GENERATE', userImageKey: null });

    await h.services.plans.approve(brand.id);
    const stored = h.db.table('postBrief').find((brief) => brief.id === facebookOnly.id)!;
    const storedKey = uploadKey(brand.id, stored.id);
    await h.storageProvider.upload({ key: storedKey, body: await solidJpeg(1080, 1350), contentType: 'image/jpeg' });

    const refused = h.services.uploads.complete(brand.id, stored.id, storedKey);
    await expect(refused).rejects.toBeInstanceOf(ConflictException);
    await expect(refused).rejects.toThrow(textReason(facebookOnly, 'Facebook'));
    expect(stored).toMatchObject({ imageSource: 'GENERATE', userImageKey: null, status: 'PLANNED' });
  });

  it('an upload for the image post goes through and lands on its Instagram variant only', async () => {
    const { h, brand, plan, withImage } = await mixedPlan();
    const upload = await h.services.uploads.createUpload(brand.id, withImage.id);
    await h.storageProvider.upload({ key: upload.key, body: await solidJpeg(1080, 1350), contentType: 'image/jpeg' });

    await expect(h.services.uploads.complete(brand.id, withImage.id, upload.key)).resolves.toEqual({
      briefId: withImage.id,
      imageKey: upload.key,
      attachedTo: 'plan',
    });
    expect(plan.plan.briefs[0]).toMatchObject({ imageSource: 'USER_UPLOAD', userImageKey: upload.key });

    await h.services.plans.approve(brand.id);
    expect((await h.drain()).errors).toEqual([]);
    expect(h.imageProvider.calls).toHaveLength(0);
    const drafts = h.postAgent.draftsAwaitingApproval();
    expect(drafts).toHaveLength(3);
    const byBrief = new Map(drafts.map((draft) => [draft.idempotencyKey, draft]));
    const mediaCount = (variants: Array<{ platform: string; mediaIds: string[] }>) =>
      Object.fromEntries(variants.map((variant) => [variant.platform, variant.mediaIds.length]));
    expect(mediaCount(byBrief.get(withImage.id)!.variants)).toEqual({ INSTAGRAM: 1, FACEBOOK: 0 });
    for (const draft of drafts.filter((candidate) => candidate.idempotencyKey !== withImage.id)) {
      expect(draft.variants.every((variant) => variant.mediaIds.length === 0)).toBe(true);
    }
  });
});
