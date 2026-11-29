import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { WeeklyReportService } from './weekly-report.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ROOT)
@Controller('admin/weekly-report')
export class AdminWeeklyReportController {
  constructor(private readonly weeklyReportService: WeeklyReportService) {}

  @Get()
  list() {
    return this.weeklyReportService.list();
  }

  // 只是排队：宿主机每分钟检查一次 flag，跑脚本生成最新一期。
  @Post('regenerate')
  regenerate() {
    return this.weeklyReportService.regenerate();
  }
}
