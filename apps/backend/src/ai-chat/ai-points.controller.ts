import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthActor } from '../auth/admin-scope';
import { AiChatService } from './ai-chat.service';
import { AiPointsService, AI_POINT_FEATURES, type AiPointFeature } from './ai-points.service';
import { MODEL_RATE_PATTERN } from './ai-model-cost';
import { AiPointCatalogService } from './ai-point-catalog.service';
import { AiPointPurchaseService } from './ai-point-purchase.service';
import { AiPaidChatService } from './ai-paid-chat.service';

class GrantBatchDto {
  @IsUUID('4') batchId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ArrayUnique()
  @IsString({ each: true }) @Matches(/^[a-z0-9_-]{1,191}$/i, { each: true }) userIds!: string[];
  @IsInt() @Min(1) @Max(1_000_000_000) points!: number;
  @IsString() @MinLength(1) @MaxLength(200) reason!: string;
}

class SetAiPriceDto {
  @IsString() @MinLength(1) @MaxLength(191) modelId!: string;
  @IsIn(AI_POINT_FEATURES) feature!: AiPointFeature;
  @IsInt() @Min(1) @Max(1_000_000_000) points!: number;
}

class AdjustAiPointsDto {
  @IsInt() @Min(-1_000_000_000) @Max(1_000_000_000) delta!: number;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsString() @MinLength(1) @MaxLength(200) reason!: string;
}

class SetModelCostRateDto {
  @IsString() @MinLength(1) @MaxLength(64) provider!: string;
  @IsString() @MinLength(1) @MaxLength(191) modelId!: string;
  @IsString() @Matches(MODEL_RATE_PATTERN) inputRate!: string;
  @IsOptional() @IsString() @Matches(MODEL_RATE_PATTERN) cachedRate?: string | null;
  @IsString() @Matches(MODEL_RATE_PATTERN) outputRate!: string;
}

class PreviewExchangeRateDto {
  @IsInt() @Min(1) @Max(999_999) pointsPerYuan!: number;
}

class PublishExchangeRateDto extends PreviewExchangeRateDto {
  @IsInt() @Min(0) @Max(2_147_483_646) version!: number;
  @IsString() @MinLength(1) @MaxLength(191) projectId!: string;
}

class StartPointPurchaseDto {
  @IsUUID('4') clientOrderId!: string;
  @IsString() @MinLength(1) @MaxLength(191) skuId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) quoteVersion!: string;
}

type Request = { user: AuthActor };

@UseGuards(JwtAuthGuard)
@Controller('ai-chat/points')
export class AiPointsController {
  constructor(
    private readonly points: AiPointsService,
    private readonly chat: AiChatService,
    private readonly pointCatalog: AiPointCatalogService,
    private readonly pointPurchase: AiPointPurchaseService,
    private readonly paidChat: AiPaidChatService,
  ) {}

  @Get('admin/paid-debits')
  @Header('Cache-Control', 'no-store')
  pendingPaidDebits(@Req() req: Request, @Query('before') before: unknown) {
    if (before !== undefined && (typeof before !== 'string' || !/^[a-z0-9]{1,64}$/i.test(before))) {
      throw new BadRequestException('对账游标无效');
    }
    return this.points.pendingPaidDebits(req.user, before);
  }

  @Post('admin/paid-debits/:id/reconcile')
  @Header('Cache-Control', 'no-store')
  reviewPaidDebit(@Req() req: Request, @Param('id') id: string) {
    if (!/^[a-z0-9]{1,64}$/i.test(id)) throw new BadRequestException('核销编号无效');
    return this.paidChat.reviewReceipt(req.user, id);
  }

  @Get('point-packages')
  @Header('Cache-Control', 'no-store')
  purchasePackages() {
    return this.pointCatalog.catalog();
  }

  @Post('purchases')
  @Header('Cache-Control', 'no-store')
  startPurchase(@Req() req: Request, @Body() dto: StartPointPurchaseDto) {
    return this.pointPurchase.start(req.user.id, dto);
  }

  @Get('purchases/:clientOrderId')
  @Header('Cache-Control', 'no-store')
  purchaseStatus(@Req() req: Request, @Param('clientOrderId', new ParseUUIDPipe({ version: '4' })) clientOrderId: string) {
    return this.pointPurchase.status(req.user.id, clientOrderId);
  }

  @Get('admin/exchange-rate')
  @Header('Cache-Control', 'no-store')
  async exchangeRates(@Req() req: Request) {
    await this.points.assertRoot(req.user);
    return this.pointCatalog.exchangeRates();
  }

  @Post('admin/exchange-rate/preview')
  @Header('Cache-Control', 'no-store')
  async previewExchangeRate(@Req() req: Request, @Body() dto: PreviewExchangeRateDto) {
    await this.points.assertRoot(req.user);
    return this.pointCatalog.previewExchangeRate(dto.pointsPerYuan);
  }

  @Post('admin/exchange-rate')
  @Header('Cache-Control', 'no-store')
  async publishExchangeRate(@Req() req: Request, @Body() dto: PublishExchangeRateDto) {
    await this.points.assertRoot(req.user);
    return this.pointCatalog.publishExchangeRate(req.user.id, dto.pointsPerYuan, dto.version, dto.projectId);
  }

  @Get('admin/point-packages')
  @Header('Cache-Control', 'no-store')
  async pointPackages(@Req() req: Request) {
    await this.points.assertRoot(req.user);
    return this.pointCatalog.catalog();
  }

  @Get('tournament-quote')
  async quote(@Req() req: Request) {
    const { modelName } = await this.chat.getRawConfigForStream();
    return this.points.quote(req.user.id, modelName, 'EVENT_QUERY');
  }

  @Get('ledger')
  history(@Req() req: Request) {
    return this.points.history(req.user.id);
  }

  @Get('admin/model-cost-rate')
  @Header('Cache-Control', 'no-store')
  async modelCostRate(@Req() req: Request) {
    const { provider, modelName } = await this.chat.getRawConfigForStream();
    return this.points.modelCostRate(req.user, provider, modelName);
  }

  @Post('admin/model-cost-rate')
  setModelCostRate(@Req() req: Request, @Body() dto: SetModelCostRateDto) {
    return this.points.setModelCostRate(req.user, dto.provider, dto.modelId, {
      inputRate: dto.inputRate, cachedRate: dto.cachedRate ?? null, outputRate: dto.outputRate,
    });
  }

  @Get('admin/model-usage')
  @Header('Cache-Control', 'no-store')
  modelUsage(@Req() req: Request) {
    return this.points.recentModelCalls(req.user);
  }

  @Get('admin/prices')
  async listPrices(@Req() req: Request) {
    const { modelName } = await this.chat.getRawConfigForStream();
    return { modelId: modelName, prices: await this.points.listPrices(req.user, modelName) };
  }

  @Get('admin/accounts')
  searchAccounts(@Req() req: Request, @Query('search') search: unknown) {
    return this.points.searchAccounts(req.user, typeof search === 'string' ? search : '');
  }

  @Get('admin/accounts/:userId')
  accountDetails(@Req() req: Request, @Param('userId') userId: string) {
    return this.points.accountDetails(req.user, userId);
  }

  @Post('admin/prices')
  setPrice(@Req() req: Request, @Body() dto: SetAiPriceDto) {
    return this.points.setPrice(req.user, dto.modelId, dto.feature, dto.points);
  }

  @Post('admin/grant-batches')
  @Header('Cache-Control', 'no-store')
  grantBatch(@Req() req: Request, @Body() dto: GrantBatchDto) {
    return this.points.grantBatch(req.user, dto);
  }

  @Post('admin/accounts/:userId')
  adjust(@Req() req: Request, @Param('userId') userId: string, @Body() dto: AdjustAiPointsDto) {
    return this.points.adjust(req.user, userId, dto.delta, dto.enabled, dto.reason);
  }
}
