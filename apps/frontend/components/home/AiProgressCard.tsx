const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
});

export function AiProgressCard({ summary }: { summary: unknown }) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const { pending, live, completed, overdue, completionRate, snapshotAt } = summary as Record<string, unknown>;
  const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!isCount(pending) || !isCount(live) || !isCount(completed) || !isCount(overdue) || overdue > pending
    || (completionRate !== null && (typeof completionRate !== 'number' || !Number.isFinite(completionRate) || completionRate < 0 || completionRate > 100))
    || typeof snapshotAt !== 'string' || !Number.isFinite(Date.parse(snapshotAt))) return null;

  const stats = [
    ['待开赛', pending], ['进行中', live], ['正常完赛', completed], ['延误未开赛', overdue],
    ['完成率', completionRate === null ? '不适用' : `${completionRate}%`],
  ];
  return (
    <div className="my-2 rounded-lg border border-slate-200 bg-white p-2.5 text-slate-800">
      <dl aria-label="赛事进度统计" className="grid grid-cols-2 gap-2">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-slate-600">{label}</dt>
            <dd className="text-base font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-slate-600">{timestamp.format(new Date(snapshotAt))}（北京时间）</p>
    </div>
  );
}
