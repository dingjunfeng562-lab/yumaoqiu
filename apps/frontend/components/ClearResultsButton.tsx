'use client';

import { useState } from 'react';
import { Button, Popconfirm, Tooltip, message } from 'antd';
import { ClearOutlined } from '@ant-design/icons';
import { apiFetch } from '@/lib/api';
import { useCurrentAccess } from '@/lib/use-current-role';

export default function ClearResultsButton({ scope, id, token, disabled, onChanged, tournamentName }: {
  scope: 'event' | 'team' | 'tournament'; tournamentName?: string; id: string; token?: string; disabled?: boolean; onChanged: () => Promise<void>;
}) {
  const access = useCurrentAccess();
  const [busy, setBusy] = useState(false);
  // 超级管理员全赛事；管理员可清自己名下的赛事（后端校验归属）。
  const allowed = access.role === 'ROOT' || access.role === 'ADMIN';
  async function clear() {
    if (busy || !allowed || !id || !token) return;
    setBusy(true);
    try {
      await apiFetch(`/${scope === 'tournament' ? 'tournaments' : scope === 'team' ? 'team-competitions' : 'events'}/${id}/results/clear`, {
        method: 'POST', token, body: JSON.stringify({ confirm: true }),
      });
      message.success(scope === 'tournament' ? '本赛事全部组别成绩与签到已清除，对阵和排程已保留' : '成绩与签到已清除，对阵和排程已保留');
      await onChanged();
    } catch (error) { message.error(error instanceof Error ? error.message : '清除比分失败'); }
    finally { setBusy(false); }
  }
  const unavailable = !allowed || disabled || !id || busy;
  return <Tooltip title={allowed
    ? '清除对应范围的比分、胜负、弃权、排名及签到，撤回晋级并释放裁判，保留分组、签表结构、场地和时间。'
    : '超级管理员可清除任意赛事；管理员只能清除自己名下赛事'}>
    <span><Popconfirm title={scope === 'tournament' ? `清除「${tournamentName || '当前赛事'}」全部组别成绩？` : '清除全部比分，保留对阵？'}
      description={scope === 'tournament' ? '将清除本赛事所有组别、所有单项及团体赛的比分、胜负、弃权、排名和签到，撤回晋级并释放裁判。保留分组、签表结构、场地和时间。确认后不可撤销。' : '清除当前项目比分、胜负、排名和签到，撤回晋级并释放裁判，保留对阵和排程。确认后不可撤销。'}
      okText="丢弃全部成绩" cancelText="取消" okButtonProps={{ danger: true }}
      disabled={unavailable} onConfirm={clear}>
      <Button danger icon={<ClearOutlined />} loading={busy} disabled={unavailable}>{scope === 'tournament' ? '清除本赛事全部组别成绩' : '清除比分，保留对阵'}</Button>
    </Popconfirm></span>
  </Tooltip>;
}
