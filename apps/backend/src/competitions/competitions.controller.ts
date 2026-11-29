import { RolesGuard } from '../auth/roles.guard';
import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { CompetitionsService } from './competitions.service';
import {
  PublicCompetitionRegistrationDto,
  SubmitCompetitionRegistrationDto,
} from './dto/competition-registration.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

type AuthRequest = {
  user?: {
    id?: string;
  };
};

@Controller('competitions')
export class CompetitionsController {
  constructor(private competitionsService: CompetitionsService) {}

  @Get()
  listCompetitions(@Query('order') order?: string) {
    return this.competitionsService.listPublicCompetitions(order === 'list');
  }

  // Must be declared BEFORE the `:id` route so Nest matches "/me/registrations"
  // verbatim instead of treating "me" as an id parameter.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Get('me/registrations')
  listMyRegistrations(@Req() req: AuthRequest) {
    return this.competitionsService.listMyRegistrations(req.user?.id ?? '');
  }

  // 报名码校验也必须在 `:id` 之前，否则 registration-code 会被当成赛事 id。
  @Get('registration-code/:code')
  verifyRegistrationCode(@Param('code') code: string) {
    return this.competitionsService.verifyRegistrationCode(code);
  }

  @Get(':id')
  getCompetition(@Param('id') id: string) {
    return this.competitionsService.getPublicCompetition(id);
  }

  // 前台赛事主页打开时调用，浏览量 +1。公开接口，不需要登录。
  @Post(':id/view')
  recordView(@Param('id') id: string) {
    return this.competitionsService.recordView(id);
  }

  @Get(':id/public-registration/:token')
  getPublicRegistration(@Param('id') id: string, @Param('token') token: string) {
    return this.competitionsService.getPublicRegistration(id, token);
  }

  @Post(':id/public-register')
  publicRegister(@Param('id') id: string, @Body() dto: PublicCompetitionRegistrationDto) {
    return this.competitionsService.publicRegister(id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Get(':id/registration/me')
  getMyRegistration(@Param('id') id: string, @Req() req: AuthRequest) {
    return this.competitionsService.getMyRegistration(id, req.user?.id ?? '');
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Post(':id/register')
  submitRegistration(
    @Param('id') id: string,
    @Req() req: AuthRequest,
    @Body() dto: SubmitCompetitionRegistrationDto,
  ) {
    return this.competitionsService.submitRegistration(id, req.user?.id ?? '', dto);
  }

  @Get(':id/players')
  listPlayers(@Param('id') id: string) {
    return this.competitionsService.listPublicPlayers(id);
  }

  @Get(':id/team-rosters')
  listTeamRosters(@Param('id') id: string) {
    return this.competitionsService.listPublicTeamRosters(id);
  }
}
