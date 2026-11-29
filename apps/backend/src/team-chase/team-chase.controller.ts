import { Body, Controller, Get, Header, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ChaseLineupDto, ChaseLineupsDto, ChasePointDto, ChaseStartDto } from './dto/team-chase.dto';
import { TeamChaseService } from './team-chase.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.ROOT, Role.REFEREE)
@Controller('team-competitions/:competitionId/chase')
export class TeamChaseController {
  constructor(private readonly chase: TeamChaseService) {}

  @Get(':matchId')
  state(@Param('competitionId') competitionId: string, @Param('matchId') matchId: string) {
    return this.chase.state(competitionId, matchId);
  }

  @Post(':matchId/start')
  start(@Param('competitionId') competitionId: string, @Param('matchId') matchId: string, @Body() dto: ChaseStartDto) {
    return this.chase.start(competitionId, matchId, dto ? dto.servingSide : undefined);
  }

  @Post(':matchId/point')
  point(@Param('competitionId') competitionId: string, @Param('matchId') matchId: string, @Body() dto: ChasePointDto) {
    return this.chase.addPoint(competitionId, matchId, dto.side);
  }

  @Post(':matchId/undo')
  undo(@Param('competitionId') competitionId: string, @Param('matchId') matchId: string, @Body() body: { side?: 1 | 2 }) {
    return this.chase.undoPoint(competitionId, matchId, body ? body.side : undefined);
  }

  @Post(':matchId/lineup')
  lineup(@Param('competitionId') competitionId: string, @Param('matchId') matchId: string, @Body() dto: ChaseLineupDto) {
    return this.chase.setLineup(competitionId, matchId, dto);
  }
}

/** 裁判端入口：按对阵 id 直接记分，按赛事列出追分赛对阵。 */
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.ROOT, Role.REFEREE)
@Controller('team-chase')
export class TeamChaseRefereeController {
  constructor(private readonly chase: TeamChaseService) {}

  @Get('tournaments/:tournamentId/matches')
  list(@Param('tournamentId') tournamentId: string) {
    return this.chase.listByTournament(tournamentId);
  }

  @Get('matches/:matchId')
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  @Header('Pragma', 'no-cache')
  @Header('Expires', '0')
  state(@Param('matchId') matchId: string, @Req() req: { headers: Record<string, string | string[] | undefined> }) {
    // Express 会仅凭 If-None-Match 返回 304，即使响应设了 no-store。
    // 这是实时比分状态，必须每次返回当前 JSON，忽略客户端条件缓存头。
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
    return this.chase.stateByMatch(matchId);
  }

  @Get('matches/:matchId/rosters')
  rosters(@Param('matchId') matchId: string) {
    return this.chase.rosters(matchId);
  }

  @Put('matches/:matchId/lineups')
  saveLineups(@Param('matchId') matchId: string, @Body() dto: ChaseLineupsDto) {
    return this.chase.saveLineups(matchId, dto.lineups);
  }

  @Post('matches/:matchId/start')
  start(@Param('matchId') matchId: string, @Body() dto: ChaseStartDto) {
    return this.chase.startByMatch(matchId, dto ? dto.servingSide : undefined);
  }

  @Post('matches/:matchId/point')
  point(@Param('matchId') matchId: string, @Body() dto: ChasePointDto) {
    return this.chase.pointByMatch(matchId, dto.side);
  }

  @Post('matches/:matchId/undo')
  undoByMatch(@Param('matchId') matchId: string, @Body() body: { side?: 1 | 2 }) {
    return this.chase.undoByMatch(matchId, body ? body.side : undefined);
  }

  @Post('matches/:matchId/lineup')
  lineup(@Param('matchId') matchId: string, @Body() dto: ChaseLineupDto) {
    return this.chase.lineupByMatch(matchId, dto);
  }
}
