import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { GeneratedAssetService } from './generated-asset.service.js';

@Module({
  imports: [StorageModule],
  providers: [GeneratedAssetService],
  exports: [GeneratedAssetService],
})
export class AssetsModule {}
