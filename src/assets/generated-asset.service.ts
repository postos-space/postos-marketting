import { Injectable, Logger } from '@nestjs/common';
import { AssetKind, GeneratedAsset, Prisma } from '@prisma/client';
import { validateImageBuffer } from '../common/utils/image.util.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';

export interface StoreImageParams {
  brandId: string;
  contentId?: string;
  creativeId?: string;
  kind: AssetKind;
  buffer: Buffer;
  contentType: string;
  scope: 'ai-images' | 'renders' | 'slides' | 'logos' | 'misc';
  suffix?: string;
  provider?: string;
  model?: string;
  metadata?: Prisma.InputJsonValue;
}

/**
 * An object already in storage, not yet recorded in the database. Callers that
 * need the row to be written inside a transaction upload first and record later.
 */
export type UploadedAsset = Omit<Prisma.GeneratedAssetCreateManyInput, 'creativeId'>;

/** Minimal surface shared by PrismaService and an interactive transaction client. */
type AssetWriter = {
  generatedAsset: {
    createMany(args: {
      data: Prisma.GeneratedAssetCreateManyInput[];
    }): Promise<{ count: number }>;
  };
};

/**
 * Writes generated binaries to object storage and records their metadata.
 *
 * Two invariants: bytes are validated before they are stored, so a corrupted
 * image can never become a "successful" asset (§31), and the database row is
 * only created after the upload succeeds, so metadata never points at a missing
 * object.
 */
@Injectable()
export class GeneratedAssetService {
  private readonly logger = new Logger(GeneratedAssetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Validates and uploads the bytes, without touching the database.
   *
   * Split out from `storeImage` so a caller can get every object into storage
   * before opening a transaction, and then write all the rows atomically. The
   * ordering matters: an upload that succeeds without its row leaks an object,
   * whereas a row without its object is a broken asset the API will serve.
   */
  async upload(params: StoreImageParams): Promise<UploadedAsset> {
    const validated = await validateImageBuffer(params.buffer);

    const key = this.storage.buildKey({
      brandId: params.brandId,
      scope: params.scope,
      contentType: validated.contentType,
      contentId: params.contentId,
      suffix: params.suffix,
    });

    const uploaded = await this.storage.upload({
      key,
      body: validated.buffer,
      contentType: validated.contentType,
      metadata: {
        brandId: params.brandId,
        ...(params.contentId ? { contentId: params.contentId } : {}),
        checksum: validated.checksum,
      },
    });

    return {
      contentId: params.contentId ?? null,
      kind: params.kind,
      storageKey: uploaded.key,
      bucket: uploaded.bucket,
      contentType: validated.contentType,
      bytes: validated.bytes,
      width: validated.width,
      height: validated.height,
      checksum: validated.checksum,
      publicUrl: uploaded.publicUrl ?? null,
      provider: params.provider ?? null,
      model: params.model ?? null,
      metadata: params.metadata ?? {},
    };
  }

  /** Records already-uploaded objects, optionally through a transaction client. */
  async recordUploaded(
    assets: Array<UploadedAsset & { creativeId?: string | null }>,
    writer: AssetWriter = this.prisma,
  ): Promise<void> {
    if (!assets.length) return;
    await writer.generatedAsset.createMany({
      data: assets.map((asset) => ({ ...asset, creativeId: asset.creativeId ?? null })),
    });
  }

  async storeImage(params: StoreImageParams): Promise<GeneratedAsset> {
    const uploaded = await this.upload(params);
    return this.prisma.generatedAsset.create({
      data: { ...uploaded, creativeId: params.creativeId ?? null },
    });
  }

  /**
   * Removes objects whose rows are gone.
   *
   * Best effort by design: this runs after a generation has already succeeded,
   * and a leaked object is a cost problem, not a correctness one — failing the
   * request here would turn it into both.
   */
  async deleteObjects(keys: string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.storage.delete(key);
      } catch (error) {
        this.logger.warn(
          `Could not delete superseded object ${key}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * Time-limited URL for an asset. Assets are private by default, so this is
   * how the frontend reaches them (§29).
   */
  async resolveUrl(asset: {
    publicUrl: string | null;
    storageKey: string;
  }): Promise<string> {
    if (asset.publicUrl) return asset.publicUrl;
    return this.storage.getSignedUrl(asset.storageKey);
  }

  async listForContent(contentId: string): Promise<GeneratedAsset[]> {
    return this.prisma.generatedAsset.findMany({
      where: { contentId },
      orderBy: { createdAt: 'asc' },
    });
  }
}
