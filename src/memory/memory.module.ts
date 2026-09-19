import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { CreativeMemoryService } from './creative-memory.service.js';
import { MemoryService } from './memory.service.js';

@Module({
  imports: [AiModule],
  providers: [MemoryService, CreativeMemoryService],
  exports: [MemoryService, CreativeMemoryService],
})
export class MemoryModule {}
