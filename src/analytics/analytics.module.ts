import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsService } from './analytics.service.js';
import { CreativePerformanceService } from './creative-performance.service.js';

@Module({
  imports: [AuthModule, MemoryModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService, CreativePerformanceService],
  exports: [AnalyticsService, CreativePerformanceService],
})
export class AnalyticsModule {}
