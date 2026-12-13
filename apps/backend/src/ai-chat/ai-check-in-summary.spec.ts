import { resolveEventQueryDate } from './ai-check-in-summary';

const resolveCheckInDate = (question: string, now: Date) => resolveEventQueryDate(question, now, '签到');

const now = new Date('2035-06-07T16:00:00Z');

it.each([
  ['今天男单签到多少场？', '2035-06-08'],
  ['昨天签到情况', '2035-06-07'],
  ['明日签到情况', '2035-06-09'],
  ['2035年6月8日当天签到情况', '2035-06-08'],
  ['2035-06-08签到情况', '2035-06-08'],
  ['全赛期签到情况', null],
])('resolves %s using the China calendar', (question, expected) => {
  expect(resolveCheckInDate(question, now)).toBe(expected);
});

it.each(['6月8日签到', '当天签到', '2035-02-29签到', '昨天到今天签到', '今天上午签到', '6号场签到'])('rejects an ambiguous or unsupported filter: %s', (question) => {
  expect(() => resolveCheckInDate(question, now)).toThrow('本轮不扣点');
});
