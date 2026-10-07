import { Inject, Injectable } from '@nestjs/common';
import type { PostBrief } from '@prisma/client';
import {
  POSTOS_API,
  PostosApiError,
  type PostosApi,
  type PostosBrandLink,
} from '../../clients/postos/postos-api.client.js';
import { MarketingImageService } from '../image/marketing-image.service.js';
import { BriefService } from './brief.service.js';

/**
 * Gets a brief's JPEG into post-agent (createUpload → PUT → completeUpload)
 * once per image. The gate needs the media id before its dry run, because
 * post-agent rejects an Instagram draft without exactly one JPEG.
 */
@Injectable()
export class PostosMediaService {
  constructor(
    @Inject(POSTOS_API) private readonly postos: PostosApi,
    private readonly images: MarketingImageService,
    private readonly briefs: BriefService,
  ) {}

  async ensureUploaded(
    brand: PostosBrandLink,
    brief: Pick<PostBrief, 'id' | 'imageKey' | 'postosMediaId' | 'postosMediaKey'>,
  ): Promise<string> {
    if (brief.postosMediaId && brief.postosMediaKey === brief.imageKey) return brief.postosMediaId;
    if (!brief.imageKey) throw new PostosApiError('the brief has no image to upload', null);

    const bytes = await this.images.load(brief.imageKey);
    const mediaId = await this.postos.forBrand(brand).uploadJpeg(bytes, `${brief.id}.jpg`);
    await this.briefs.recordUpload(brief.id, mediaId, brief.imageKey);
    return mediaId;
  }
}
