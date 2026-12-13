import { BadRequestException } from '@nestjs/common';
import { MatchStatus } from '@prisma/client';
import type { CheckInService } from '../check-in/check-in.service';

const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
function shanghaiDay(date: Date) {
  const parts = dayFormatter.formatToParts(date);
  return ['year', 'month', 'day'].map((key) => parts.find(({ type }) => type === key)?.value).join('-');
}

export function resolveEventQueryDate(question: string, now: Date, subject: '签到' | '查询'): string | null {
  const dates = new Set<string>();
  const invalid = () => new BadRequestException(`请提供一个明确的${subject}日期（YYYY-MM-DD），或查询全赛期；本轮不扣点`);
  const remaining = question.replace(/(?<!\d)(\d{4})[-年](\d{1,2})[-月](\d{1,2})(?:日|号)?(?!\d)/gu, (_, year, month, day) => {
    const key = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const parsed = new Date(`${key}T00:00:00Z`);
    if (!Number.isFinite(+parsed) || !parsed.toISOString().startsWith(key)) throw invalid();
    dates.add(key);
    return '';
  }).replace(/今天|今日|昨天|昨日|明天|明日/gu, (word) => {
    const offset = /昨/u.test(word) ? -1 : /明/u.test(word) ? 1 : 0;
    dates.add(shanghaiDay(new Date(+now + offset * 86_400_000)));
    return '';
  });
  if (dates.size > 1 || (dates.size > 0 && /以来|之前|之后|起至|截至|起算|往后/u.test(remaining))
    || (!dates.size && /当天|当日/u.test(remaining))
    || /(?:\d{1,2}[月/]\d{1,2}|\d{1,2}[日号]|\d{4}年|周[一二三四五六日天末]|星期|上周|下周|本周|这周|前天|后天|近[几\d一二三四五六七八九十]+天|首日|第[一二三四五六七八九十\d]+天|上午|下午|晚上|凌晨|\d{1,2}点|\d{1,2}:\d{2})/u.test(remaining)) throw invalid();
  return dates.values().next().value ?? null;
}

type BoardMatch = Awaited<ReturnType<CheckInService['board']>>['matches'][number];
type SummaryMatch = Pick<BoardMatch, 'status' | 'eventType' | 'scheduledAt' | 'canCheckIn'> & {
  side1: Pick<BoardMatch['side1'], 'complete' | 'checkedAt'>;
  side2: Pick<BoardMatch['side2'], 'complete' | 'checkedAt'>;
};

export function checkInSummary(matches: readonly SummaryMatch[], date: string | null, eventType: string | null) {
  const counts = { pending: 0, both: 0, one: 0, neither: 0, awaitingEntrants: 0, notEligible: 0, unscheduled: 0 };
  for (const match of matches) {
    if (match.status !== MatchStatus.PENDING || (eventType && match.eventType !== eventType)) continue;
    if (!match.scheduledAt) counts.unscheduled++;
    if (date && (!match.scheduledAt || shanghaiDay(match.scheduledAt) !== date)) continue;
    counts.pending++;
    if (!match.side1.complete || !match.side2.complete) { counts.awaitingEntrants++; continue; }
    if (!match.canCheckIn) { counts.notEligible++; continue; }
    const signed = Number(Boolean(match.side1.checkedAt)) + Number(Boolean(match.side2.checkedAt));
    if (signed === 2) counts.both++;
    else if (signed === 1) counts.one++;
    else counts.neither++;
  }
  return counts;
}
