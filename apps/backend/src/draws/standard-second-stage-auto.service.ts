import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Format, MatchStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DrawsService } from './draws.service';

const CHECK_INTERVAL_MS = 60_000;
const SYSTEM_OPERATOR = 'system';

/**
 * 小组+淘汰（标准2023）出线不超过 8 人时，第二阶段 A-H 需要人工确认；
 * 这里在小组赛全部结束后自动按官方名次填好 A-H 并生成对阵，避免页面上一直显示「待定」。
 * 出线超过 8 人走另一条自动淘汰赛路径（fillGroupKnockoutIfReady），这里不处理。
 */
@Injectable()
export class StandardSecondStageAutoService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(StandardSecondStageAutoService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly draws: DrawsService) {}

  onApplicationBootstrap() {
    void this.fillReadySecondStages();
    this.timer = setInterval(() => void this.fillReadySecondStages(), CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async fillReadySecondStages() {
    if (this.running) return;
    this.running = true;
    try {
      const events = await this.prisma.event.findMany({
        where: { format: Format.GROUP_PLUS_KNOCKOUT_STD, drawPublished: true },
        select: { id: true, qualifiersPerGroup: true, tournament: { select: { isArchived: true } } },
      });
      for (const event of events) {
        if (event.tournament?.isArchived) continue;
        try {
          if (await this.shouldAutoFill(event.id, event.qualifiersPerGroup ?? 2)) {
            await this.draws.confirmSecondStage(event.id, { slots: [], rankingLimit: 8 }, SYSTEM_OPERATOR, '系统自动');
            this.logger.log(`自动生成第二阶段：${event.id}`);
          }
        } catch (error) {
          this.logger.warn(`自动生成第二阶段失败 ${event.id}: ${String(error)}`);
        }
      }
    } catch (error) {
      this.logger.error('扫描第二阶段自动生成失败', error instanceof Error ? error.stack : String(error));
    } finally {
      this.running = false;
    }
  }

  private async shouldAutoFill(eventId: string, qualifiersPerGroup: number) {
    const stage = await this.prisma.secondStage.findUnique({ where: { eventId }, select: { id: true } });
    if (stage) return false;
    const matches = await this.prisma.match.findMany({
      where: { eventId, roundNo: 0 },
      select: { round: true, status: true },
    });
    if (!matches.length) return false;
    const settled = matches.every(
      (match) => match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED,
    );
    if (!settled) return false;
    const groups = new Set(matches.map((match) => match.round)).size;
    const qualifiers = groups * Math.max(1, qualifiersPerGroup);
    // 超过 8 人由淘汰赛自动生成处理；少于 2 人没有意义。
    return qualifiers >= 2 && qualifiers <= 8;
  }
}
