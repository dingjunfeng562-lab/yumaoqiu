import { Module } from '@nestjs/common';
import { AiChatService } from './ai-chat.service';
import { AiChatController } from './ai-chat.controller';
import { AiConfigModule } from '../ai-config/ai-config.module';
import { UsageMetricsModule } from '../usage-metrics/usage-metrics.module';
import { AiEventContextService } from './ai-event-context.service';
import { CheckInModule } from '../check-in/check-in.module';
import { TournamentsModule } from '../tournaments/tournaments.module';
import { AiTournamentDraftService } from './ai-tournament-draft.service';
import { AiPointsService } from './ai-points.service';
import { AiPointsController } from './ai-points.controller';
import { AiBilledChatService } from './ai-billed-chat.service';
import { AiBilledEventService } from './ai-billed-event.service';
import { SchedulingModule } from '../scheduling/scheduling.module';
import { AiPointCatalogService } from './ai-point-catalog.service';
import { AiPointPurchaseService } from './ai-point-purchase.service';
import { AiPaidChatService } from './ai-paid-chat.service';
import { AiPhotoAccessService } from './ai-photo-access.service';
import { AiNavigationService } from './ai-navigation.service';

@Module({
  imports: [AiConfigModule, UsageMetricsModule, CheckInModule, TournamentsModule, SchedulingModule],
  controllers: [AiChatController, AiPointsController],
  providers: [AiChatService, AiEventContextService, AiTournamentDraftService, AiPointsService, AiBilledChatService, AiBilledEventService, AiPointCatalogService, AiPointPurchaseService, AiPaidChatService, AiPhotoAccessService, AiNavigationService],
})
export class AiChatModule {}
