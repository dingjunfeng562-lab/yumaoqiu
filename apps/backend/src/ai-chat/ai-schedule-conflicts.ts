import type { SchedulingService } from '../scheduling/scheduling.service';

type Schedule = Awaited<ReturnType<SchedulingService['getSchedule']>>;
const LABELS = {
  VENUE: '场地重叠', PLAYER: '选手撞场', DEPENDENCY: '前序比赛异常',
  GROUP_VENUE: '场地不符合组别或项目规则', GROUP_DATE: '日期不符合组别规则',
} as const;

export function formatScheduleConflicts(schedule: Pick<Schedule, 'matches' | 'conflicts'>, date: string | null, eventType: string | null) {
  const matches = schedule.matches;
  const visible = new Set(matches.filter((match) => (!eventType || match.eventType === eventType)
    && (!date || match.scheduledAtLocal?.slice(0, 10) === date)).map(({ id }) => id));
  const counts = { VENUE: 0, PLAYER: 0, DEPENDENCY: 0, GROUP_VENUE: 0, GROUP_DATE: 0 };
  const affected = new Set<string>();
  const unplaced = new Set<string>();
  const seen = new Set<string>();
  for (const conflict of schedule.conflicts) {
    const ids = [...new Set(conflict.matchIds)].sort();
    const matching = ids.filter((id) => visible.has(id));
    if (!matching.length) continue;
    if (conflict.type === 'UNSCHEDULED') {
      for (const id of matching) unplaced.add(id);
      continue;
    }
    const key = JSON.stringify([conflict.type, ids]);
    if (seen.has(key)) continue;
    seen.add(key);
    counts[conflict.type]++;
    for (const id of matching) affected.add(id);
  }
  const breakdown = Object.entries(counts).map(([type, count]) => `${LABELS[type as keyof typeof LABELS]} ${count} 条`).join('；');
  return [
    `排程看板标记 ${seen.size} 条冲突或异常，涉及本查询范围内 ${affected.size} 场。`,
    `${breakdown}。`,
    `待补时间或场地 ${unplaced.size} 场，另计，不列为冲突。${date ? '未定时间的场次不计入当天。' : ''}`,
    '按当前排程看板规则统计。每对场次可有不止一种冲突；筛选时，只要一方属于所选范围，就保留该冲突。',
  ].join('\n');
}
