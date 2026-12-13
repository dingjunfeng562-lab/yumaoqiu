import { MatchStatus } from '@prisma/client';
import { isByeMatch } from '../common/knockout-placement';

type ProgressMatch = Parameters<typeof isByeMatch>[0] & {
  eventId: string | null;
  matchNo: number;
  roundNo: number;
  status: MatchStatus;
  scheduledAt: Date | null;
  startedAt: Date | null;
  forfeitedSide: number | null;
};

export function progressDelayMinutes(value = process.env.AI_PROGRESS_DELAY_MINUTES) {
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 120 ? minutes : 10;
}

export function summarizeProgress(matches: readonly ProgressMatch[], snapshotAt: Date, delayMinutes: number) {
  const counts = { pending: 0, live: 0, completed: 0, cancelled: 0, byes: 0, forfeited: 0, unscheduled: 0, overdue: 0 };
  const overdue: Array<{ matchNo: number; roundNo: number; scheduledAt: Date }> = [];
  for (const match of matches) {
    switch (match.status) {
      case MatchStatus.CANCELLED:
        counts.cancelled++;
        break;
      case MatchStatus.COMPLETED:
        if (match.forfeitedSide !== null) counts.forfeited++;
        else if (match.eventId && isByeMatch(match)) counts.byes++;
        else counts.completed++;
        break;
      case MatchStatus.LIVE:
        counts.live++;
        break;
      case MatchStatus.PENDING:
        counts.pending++;
        if (!match.scheduledAt) counts.unscheduled++;
        else if (!match.startedAt && +snapshotAt - +match.scheduledAt > delayMinutes * 60_000) {
          counts.overdue++;
          if (overdue.length < 5) overdue.push({ matchNo: match.matchNo, roundNo: match.roundNo, scheduledAt: match.scheduledAt });
        }
        break;
    }
  }
  const effective = counts.pending + counts.live + counts.completed;
  const completionRate = effective ? Math.round(counts.completed / effective * 1000) / 10 : null;
  return { ...counts, effective, completionRate, overdueMatches: overdue };
}
