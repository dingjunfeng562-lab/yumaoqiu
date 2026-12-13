import { MatchStatus } from '@prisma/client';
import { isByeMatch } from '../common/knockout-placement';
import type { checkInSummary } from './ai-check-in-summary';

const REPORT_REQUEST = /^(?:请)?(?:生成|查看)?(?:(今日|今天|\d{4}-\d{2}-\d{2})[ ]*赛事报告|(实时赛事简报|赛事简报|赛后总结))[。！!]?$/u;

export function parseReportRequest(question: string) {
  const match = REPORT_REQUEST.exec(question);
  if (!match) return null;
  return { kind: match[1] ? 'daily' as const : match[2] === '赛后总结' ? 'final' as const : 'live' as const };
}

const formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const labels: Record<string, string> = { MENS_SINGLES: '男单', WOMENS_SINGLES: '女单', MENS_DOUBLES: '男双', WOMENS_DOUBLES: '女双', MIXED_DOUBLES: '混双' };
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100);
const markdownText = (text: string) => clean(text).replace(/[\\`*_{}\[\]()<>#!|~&]/g, '\\$&');

type ReportInput = {
  kind: 'live' | 'daily' | 'final'; date: string | null; snapshotAt: string;
  tournament: { name: string; startDate: Date; endDate: Date };
  matches: Array<Parameters<typeof isByeMatch>[0] & { eventId: string | null; forfeitedSide: number | null }>;
  registration: { pending: number; byEvent: { type: string; label: string | null; count: number }[] };
  checkIn: ReturnType<typeof checkInSummary>;
};

export function renderBilledReport(input: ReportInput) {
  const { kind, date, snapshotAt, tournament, matches, registration, checkIn } = input;
  const heading = kind === 'daily' ? '当日赛事报告' : kind === 'final' ? '赛后总结' : '实时赛事简报';
  const count = { completed: 0, pending: 0, live: 0, cancelled: 0, bye: 0, forfeited: 0 };
  for (const match of matches) {
    if (match.status === MatchStatus.COMPLETED) {
      if (match.forfeitedSide !== null) count.forfeited++;
      else if (match.eventId && isByeMatch(match)) count.bye++;
      else count.completed++;
    } else if (match.status === MatchStatus.CANCELLED) count.cancelled++;
    else if (match.status === MatchStatus.LIVE) count.live++;
    else if (match.status === MatchStatus.PENDING) count.pending++;
  }
  const total = count.completed + count.pending + count.live;
  const rate = total ? `${Math.round(count.completed / total * 1000) / 10}%` : '不适用';
  const scope = date ? `${date}（北京时间，按计划开赛日期；未定时间的场次不纳入当日）` : '全赛期（含未定时间场次）';
  const text = `${clean(tournament.name)} · ${heading}\n范围：${scope}\n已生成 ${matches.length} 场，正常完赛 ${count.completed} 场，未完赛 ${count.pending + count.live} 场；完成率 ${rate}。\n数据查询开始：${formatter.format(new Date(snapshotAt))}（北京时间）。`;
  const markdown = [
    `# ${markdownText(tournament.name)} · ${heading}`, '',
    `- 比赛时间（北京时间）：${formatter.format(tournament.startDate)} 至 ${formatter.format(tournament.endDate)}`,
    `- 统计范围：${scope}`, `- 数据查询开始（UTC）：${snapshotAt}`, '',
    '## 比赛进度', '',
    `已生成 ${matches.length} 场；待开赛 ${count.pending} 场；进行中 ${count.live} 场；正常完赛 ${count.completed} 场；取消 ${count.cancelled} 场；轮空 ${count.bye} 场；弃权 ${count.forfeited} 场。`, '',
    `完成率 ${rate}：正常完赛 ÷ ${total} 场有效场次，排除取消、轮空和已结束弃权。团体赛按子场次统计。`, '',
    '## 报名与签到', '',
    `全赛期待审核报名申请：${registration.pending} 条。下表为各组别单项的报名记录，含各审核状态，不等同人数；双打一条记录为一对。`, '',
    '| 组别 | 项目 | 报名记录 |', '| --- | --- | ---: |',
    ...registration.byEvent.map(row => `| ${markdownText(row.label ?? '默认组')} | ${labels[row.type] ?? '其他'} | ${row.count} |`),
    ...(!registration.byEvent.length ? ['| 暂无 | | |'] : []), '',
    `签到看板待开赛 ${checkIn.pending} 场：双方已签到 ${checkIn.both} 场，单方已签到 ${checkIn.one} 场，双方未签到 ${checkIn.neither} 场，选手待定 ${checkIn.awaitingEntrants} 场，其他不可签到 ${checkIn.notEligible} 场。`, '',
    '## 数据说明', '',
    '以上为后台报名、比赛和工作人员签到看板的查询汇总；查询期间可能有更新。未查询正式排名、场地利用率、观众数和现场照片，不作推断。', '',
  ].join('\n');
  const filename = `${clean(tournament.name).replace(/[/\\:*?"<>|]/g, '_').slice(0, 80).trim() || '赛事'}-${heading}${date ? `-${date}` : ''}.md`;
  return { text, report: { markdown, filename, snapshotAt } };
}
