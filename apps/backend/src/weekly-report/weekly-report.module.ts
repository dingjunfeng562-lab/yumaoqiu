import { Module } from '@nestjs/common';
import { AdminWeeklyReportController } from './weekly-report.controller';
import { WeeklyReportService } from './weekly-report.service';

@Module({
  controllers: [AdminWeeklyReportController],
  providers: [WeeklyReportService],
})
export class WeeklyReportModule {}
