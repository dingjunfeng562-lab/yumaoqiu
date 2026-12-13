import { MatchStatus } from '@prisma/client';
import { progressDelayMinutes, summarizeProgress } from './ai-progress-summary';

const time = new Date('2035-06-08T04:00:00Z');
const minutesAgo = (minutes: number) => new Date(+time - minutes * 60_000);
const pending = {
  eventId: 'singles', matchNo: 1, roundNo: 1, status: MatchStatus.PENDING,
  scheduledAt: minutesAgo(11), startedAt: null, forfeitedSide: null, winnerSide: null,
  side1Id: 'side-a', side2Id: 'side-b',
};

it('counts only overdue matches that have a plan and have not started', () => {
  const summary = summarizeProgress([
    pending,
    { ...pending, matchNo: 2, scheduledAt: minutesAgo(10) },
    { ...pending, matchNo: 3, scheduledAt: null },
    { ...pending, matchNo: 4, startedAt: minutesAgo(2) },
    { ...pending, matchNo: 5, status: MatchStatus.LIVE },
    { ...pending, matchNo: 6, status: MatchStatus.CANCELLED },
  ], time, 10);
  expect(summary).toMatchObject({ pending: 4, live: 1, cancelled: 1, unscheduled: 1, overdue: 1 });
  expect(summary.overdueMatches).toEqual([{ matchNo: 1, roundNo: 1, scheduledAt: minutesAgo(11) }]);
});

it('keeps forfeits and byes out of the normal completion denominator', () => {
  const completed = { ...pending, status: MatchStatus.COMPLETED, winnerSide: 1 };
  const summary = summarizeProgress([
    pending, completed, { ...completed, side2Id: null }, { ...completed, forfeitedSide: 2 },
  ], time, 10);
  expect(summary).toMatchObject({ completed: 1, byes: 1, forfeited: 1, effective: 2, completionRate: 50 });
  expect(summarizeProgress([], time, 10).completionRate).toBeNull();
  expect(progressDelayMinutes('25')).toBe(25);
  expect(progressDelayMinutes('0')).toBe(10);
});
