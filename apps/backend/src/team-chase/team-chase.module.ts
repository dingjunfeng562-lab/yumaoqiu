import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { TeamCompetitionsModule } from '../team-competitions/team-competitions.module';
import { TeamChaseController, TeamChaseRefereeController } from './team-chase.controller';
import { TeamChaseService } from './team-chase.service';

@Module({
  imports: [PrismaModule, TeamCompetitionsModule],
  controllers: [TeamChaseController, TeamChaseRefereeController],
  providers: [TeamChaseService],
  exports: [TeamChaseService],
})
export class TeamChaseModule {}
