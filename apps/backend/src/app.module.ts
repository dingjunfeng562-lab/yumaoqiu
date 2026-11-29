import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdentityResponseInterceptor } from './common/identity-response.interceptor';
import { RegistrationGroupsModule } from './registration-groups/registration-groups.module';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { join } from 'node:path';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { PlayersModule } from './players/players.module';
import { TournamentsModule } from './tournaments/tournaments.module';
import { EventsModule } from './events/events.module';
import { DrawsModule } from './draws/draws.module';
import { PublicModule } from './public/public.module';
import { UploadsModule } from './uploads/uploads.module';
import { ScoringModule } from './scoring/scoring.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { ExportsModule } from './exports/exports.module';
import { TeamCompetitionsModule } from './team-competitions/team-competitions.module';
import { TeamChaseModule } from './team-chase/team-chase.module';
import { CompetitionsModule } from './competitions/competitions.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { PhotosModule } from './photos/photos.module';
import { MailModule } from './mail/mail.module';
import { AiConfigModule } from './ai-config/ai-config.module';
import { AiChatModule } from './ai-chat/ai-chat.module';
import { UsageMetricsModule } from './usage-metrics/usage-metrics.module';
import { BroadcastsModule } from './broadcasts/broadcasts.module';
import { PhotoActivitiesModule } from './photo-activities/photo-activities.module';
import { MatchManagementModule } from './match-management/match-management.module';
import { PaymentsModule } from './payments/payments.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { StatisticsModule } from './statistics/statistics.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ResultsResetModule } from './common/results-reset.module';
import { CheckInModule } from './check-in/check-in.module';
import { WeeklyReportModule } from './weekly-report/weekly-report.module';

@Module({
  imports: [
    // Resolve the backend's own environment even when launched from the workspace root.
    ConfigModule.forRoot({ isGlobal: true, envFilePath: join(__dirname, '../.env') }),
    PrismaModule,
    AuthModule,
    PlayersModule,
    TournamentsModule,
    EventsModule,
    DrawsModule,
    PublicModule,
    UploadsModule,
    ScoringModule,
    ResultsResetModule,
    SchedulingModule,
    ExportsModule,
    TeamCompetitionsModule,
    TeamChaseModule,
    CompetitionsModule,
    RegistrationGroupsModule,
    AnnouncementsModule,
    PhotosModule,
    MailModule,
    AiConfigModule,
    UsageMetricsModule,
    AiChatModule,
    BroadcastsModule,
    PhotoActivitiesModule,
    MatchManagementModule,
    CheckInModule,
    PaymentsModule,
    MaintenanceModule,
    StatisticsModule,
    WeeklyReportModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_INTERCEPTOR, useClass: IdentityResponseInterceptor }],
})
export class AppModule {}
