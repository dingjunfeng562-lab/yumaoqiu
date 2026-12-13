import { hasPermission } from '../auth/permissions';
import { AuthActor } from '../auth/admin-scope';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { DrawsService } from './draws.service';
import {
  CreateRedrawRequestDto,
  CreateRegistrationDto,
  ConfirmSecondStageDto,
  FreezeDrawDto,
  GenerateDrawDto,
  GetDrawLogsQueryDto,
  ListRedrawRequestsQueryDto,
  PublishDrawDto,
  RedrawDrawDto,
  RejectRedrawRequestDto,
  SwapDrawSlotsDto,
  UnfreezeDrawDto,
  UnpublishDrawDto,
  UpdateDrawGroupNamingDto,
  UpdateDrawGroupSettingsDto,
  UpdateRegistrationDto,
  UpdateSeedsDto,
} from './dto/draw.dto';

type AuthRequest = {
  user?: {
    id?: string;
    username?: string;
    role?: Role;
  };
};

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.ROOT)
@Controller()
export class DrawsController {
  constructor(private drawsService: DrawsService) {}

  @Get('events/:eventId/registrations')
  listRegistrations(@Param('eventId') eventId: string) {
    return this.drawsService.listRegistrations(eventId);
  }

  @Post('events/:eventId/registrations')
  createRegistration(
    @Param('eventId') eventId: string,
    @Body() dto: CreateRegistrationDto,
  ) {
    return this.drawsService.createRegistration(eventId, dto);
  }

  @Patch('registrations/:id')
  updateRegistration(@Param('id') id: string, @Body() dto: UpdateRegistrationDto) {
    return this.drawsService.updateRegistration(id, dto);
  }

  @Delete('registrations/:id')
  removeRegistration(@Param('id') id: string) {
    return this.drawsService.removeRegistration(id);
  }

  @Put('events/:eventId/draw/seeds')
  updateSeeds(
    @Param('eventId') eventId: string,
    @Body() dto: UpdateSeedsDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.updateSeeds(
      eventId,
      dto.seeds,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Get('events/:eventId/draw')
  getDrawDetail(@Param('eventId') eventId: string) {
    return this.drawsService.getDrawDetail(eventId);
  }

  // 抽签编排页直接改分组设置（与单项管理页同一套校验），只改设置、不动现有签表，重新抽签后生效。
  @Patch('events/:eventId/draw/group-settings')
  updateGroupSettings(
    @Param('eventId') eventId: string,
    @Body() dto: UpdateDrawGroupSettingsDto,
  ) {
    return this.drawsService.updateGroupSettings(eventId, dto);
  }

  // 抽签编排页切换小组编号方式（A、B、C / 1、2、3）；已抽签时现有小组直接改名，签表不变。
  @Patch('events/:eventId/draw/group-naming')
  updateGroupNaming(
    @Param('eventId') eventId: string,
    @Body() dto: UpdateDrawGroupNamingDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.updateGroupNaming(
      eventId,
      dto.groupNaming,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw')
  generateDraw(
    @Param('eventId') eventId: string,
    @Body() dto: GenerateDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.generateDraw(
      eventId,
      dto,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/execute')
  executeDraw(@Param('eventId') eventId: string, @Req() req: AuthRequest) {
    return this.drawsService.executeDraw(
      eventId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/swap')
  swapDrawSlots(
    @Param('eventId') eventId: string,
    @Body() dto: SwapDrawSlotsDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.swapDrawPositions(
      eventId,
      dto,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Get('events/:eventId/draw/swap-options')
  getSwapOptions(@Param('eventId') eventId: string) {
    return this.drawsService.getSwapOptions(eventId);
  }

  @Post('events/:eventId/draw/freeze')
  freezeDraw(
    @Param('eventId') eventId: string,
    @Body() dto: FreezeDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.freezeDraw(
      eventId,
      dto.drawId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/unfreeze')
  unfreezeDraw(
    @Param('eventId') eventId: string,
    @Body() dto: UnfreezeDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.unfreezeDraw(
      eventId,
      dto.drawId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/publish')
  publishDraw(
    @Param('eventId') eventId: string,
    @Body() dto: PublishDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.publishDraw(
      eventId,
      dto.drawId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/unpublish')
  unpublishDraw(
    @Param('eventId') eventId: string,
    @Body() dto: UnpublishDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.unpublishDraw(
      eventId,
      dto.drawId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/redraw')
  redraw(
    @Param('eventId') eventId: string,
    @Body() dto: RedrawDrawDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.redraw(
      eventId,
      dto.confirm,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
      (req.user?.role ?? Role.ADMIN) as Role,
      !!req.user && hasPermission(req.user as AuthActor, 'DRAWS'),
    );
  }

  @Roles(Role.ROOT)
  @Post('tournaments/:tournamentId/draws/clear')
  clearAllDraws(
    @Param('tournamentId') tournamentId: string,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.clearAllDraws(
      tournamentId,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('events/:eventId/draw/redraw-request')
  createRedrawRequest(
    @Param('eventId') eventId: string,
    @Body() dto: CreateRedrawRequestDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.createRedrawRequest(
      eventId,
      dto.reason,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Get('draw/redraw-requests')
  listRedrawRequests(@Query() query: ListRedrawRequestsQueryDto, @Req() req: { user: AuthActor }) {
    return this.drawsService.listRedrawRequests(query, req.user);
  }

  @Roles(Role.ROOT)
  @Post('draw/redraw-requests/:id/approve')
  approveRedrawRequest(@Param('id') id: string, @Req() req: AuthRequest) {
    return this.drawsService.approveRedrawRequest(
      id,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Roles(Role.ROOT)
  @Post('draw/redraw-requests/:id/reject')
  rejectRedrawRequest(
    @Param('id') id: string,
    @Body() dto: RejectRedrawRequestDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.rejectRedrawRequest(
      id,
      dto.reason,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

  @Post('draw/redraw-requests/:id/cancel')
  cancelRedrawRequest(@Param('id') id: string, @Req() req: AuthRequest) {
    return this.drawsService.cancelRedrawRequest(id, req.user?.id ?? '');
  }

  @Get('events/:eventId/draw/history')
  getDrawHistory(@Param('eventId') eventId: string) {
    return this.drawsService.getDrawHistory(eventId);
  }

  @Get('events/:eventId/draw/logs')
  getDrawLogs(@Param('eventId') eventId: string, @Query() query: GetDrawLogsQueryDto) {
    return this.drawsService.getDrawLogs(eventId, query);
  }

  @Get('events/:eventId/bracket')
  getBracket(@Param('eventId') eventId: string) {
    return this.drawsService.getBracket(eventId);
  }

  @Roles(Role.ADMIN, Role.ROOT, Role.REFEREE)
  @Get('events/:eventId/lower-playoff')
  getLowerPlayoff(@Param('eventId') eventId: string) {
    return this.drawsService.getLowerPlayoff(eventId);
  }

  @Roles(Role.ADMIN, Role.ROOT)
  @Post('events/:eventId/lower-playoff')
  createLowerPlayoff(@Param('eventId') eventId: string) {
    return this.drawsService.createLowerPlayoff(eventId);
  }

  // 抽签编排页：按已打完的签表直接排定最终名次（默认前四名）。
  @Roles(Role.ADMIN, Role.ROOT)
  @Post('events/:eventId/final-ranks')
  applyFinalRanks(@Param('eventId') eventId: string, @Body() dto: { limit?: number }) {
    return this.drawsService.applyEventFinalRanks(eventId, dto?.limit);
  }

  @Roles(Role.ADMIN, Role.ROOT, Role.REFEREE)
  @Get('events/:eventId/second-stage')
  getSecondStage(@Param('eventId') eventId: string) {
    return this.drawsService.getSecondStage(eventId);
  }

  @Roles(Role.ADMIN, Role.ROOT, Role.REFEREE)
  @Post('events/:eventId/second-stage/confirm')
  confirmSecondStage(
    @Param('eventId') eventId: string,
    @Body() dto: ConfirmSecondStageDto,
    @Req() req: AuthRequest,
  ) {
    return this.drawsService.confirmSecondStage(
      eventId,
      dto,
      req.user?.id ?? '',
      req.user?.username ?? req.user?.id ?? null,
    );
  }

}
