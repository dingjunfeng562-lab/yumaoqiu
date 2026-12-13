import type { AiEventContextService } from './ai-event-context.service';

type Overview = Awaited<ReturnType<AiEventContextService['getOverview']>>;
const eventLabels: Record<string, string> = {
  MENS_SINGLES: '男子单打', WOMENS_SINGLES: '女子单打', MENS_DOUBLES: '男子双打',
  WOMENS_DOUBLES: '女子双打', MIXED_DOUBLES: '混合双打',
};
const stateLabels: Record<string, string> = {
  REGISTRATION_NOT_STARTED: '报名未开始', REGISTRATION_OPEN: '报名中',
  REGISTRATION_CLOSED: '报名结束', ONGOING: '比赛进行中', FINISHED: '已结束',
};
function cell(value: string) {
  return value.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\uFF5C').replace(/[<>]/g, '');
}

export function buildEventReport(overview: Overview) {
  const { tournament, registration, matches, checkIn, teamCompetitions } = overview;
  const name = cell(tournament.name);
  const lines = [
    `# ${name} · 赛事简报`, '',
    `数据快照时间（UTC）：${overview.generatedAt}`, '',
    '## 赛事概况', '',
    `- 比赛时间（UTC）：${tournament.startDate.toISOString()} 至 ${tournament.endDate.toISOString()}`,
    `- 当前状态：${stateLabels[tournament.status] ?? cell(tournament.status)}`,
    `- 发布状态：${tournament.isPublished ? '已发布' : '未发布'}`, '',
    '## 比赛进度', '',
    '| 总场次 | 待开赛 | 进行中 | 已完成 | 已取消 | 完成率 |',
    '| --- | --- | --- | --- | --- | --- |',
    `| ${matches.total} | ${matches.pending} | ${matches.live} | ${matches.completed} | ${matches.cancelled} | ${matches.completionRate === null ? '暂无有效场次' : `${matches.completionRate}%`} |`, '',
    '完成率 = 已完成场次 ÷（总场次 − 已取消场次）。', '',
    '## 报名概况', '',
    `待审核报名申请：${registration.pendingReview} 条。`, '',
    '| 组别 | 单项 | 报名条目 | 已生成场次 |', '| --- | --- | --- | --- |',
    ...registration.events.map(event => `| ${cell(event.group ?? '默认组')} | ${eventLabels[event.type] ?? cell(event.type)} | ${event.registrationEntries} | ${event.generatedMatches} |`),
    ...(registration.events.length ? [] : ['暂无单项报名数据。']), '',
    '报名条目按后台记录统计，双打一条记录代表一对，条目数包含现有全部报名状态，不等同已审核人数。', '',
    '## 团体赛', '',
    ...teamCompetitions.map(team => `- ${cell(team.name)}：${team.teamCount} 队，${team.generatedMatches} 场团体对阵。`),
    ...(teamCompetitions.length ? [] : ['暂无团体赛。']), '',
    '## 签到', '',
    `后台看板可见的待开赛场次 ${checkIn.pendingMatches} 场，其中双方已签到 ${checkIn.bothSigned} 场，单方签到 ${checkIn.oneSigned} 场，双方未签到 ${checkIn.neitherSigned} 场。`, '',
    '## 数据来源与口径', '',
    '- 来源为当前账号有权管理赛事的后台数据库查询及签到看板。',
    '- 比赛场次为单项赛及团体赛子场次，团体对阵另列。',
    '- 多项查询期间数据可能更新，本报告为本次查询汇总。',
    '- 报告仅含已查询字段，未查询的数据不作推断。', '',
  ];
  return {
    title: `${name} · 赛事简报`,
    filename: `${tournament.name.replace(/[\x00-\x1f\/\\:*?"<>|]/g, '_').slice(0, 80) || '赛事'}-简报.md`,
    markdown: lines.join('\n'),
    snapshotAt: overview.generatedAt,
  };
}
