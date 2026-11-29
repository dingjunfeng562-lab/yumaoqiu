'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Alert, Button, Empty, Form, Modal, Select, Space, Spin, Tag } from 'antd';
import { apiFetch } from '@/lib/api';
import { roundCn } from '@/lib/round';
import { lockLandscape, releaseLandscape } from '@/components/referee/orientation';

type Member = { id: string; name: string; gender: string };
type RosterItem = {
  itemId: string; matchId: string; sortOrder: number; eventType: string | null; eventTypeLabel: string;
  status: 'PENDING' | 'LIVE' | 'COMPLETED' | 'CANCELLED'; lineupLocked: boolean; startedAt: string | null;
  team1: { player1Id: string; player2Id: string | null; player1Name: string | null; player2Name: string | null } | null;
  team2: { player1Id: string; player2Id: string | null; player1Name: string | null; player2Name: string | null } | null;
};
type Roster = {
  teamMatchId: string; tournamentId: string; format: string; maxPlayerAppearances: number;
  status: string; team1: { id: string; name: string; members: Member[] } | null; team2: { id: string; name: string; members: Member[] } | null;
  items: RosterItem[];
};

const STATUS_LABEL: Record<string, string> = { PENDING: '未开始', LIVE: '进行中', COMPLETED: '已结束', CANCELLED: '已取消' };
const STATUS_COLOR: Record<string, string> = { PENDING: 'default', LIVE: 'green', COMPLETED: 'blue', CANCELLED: 'default' };

function needDoubles(eventType: string | null) {
  return Boolean(eventType && eventType.includes('DOUBLES'));
}
function genderOk(eventType: string | null, gender: string) {
  if (!eventType) return true;
  if (eventType.startsWith('MENS_')) return gender === 'MALE';
  if (eventType.startsWith('WOMENS_')) return gender === 'FEMALE';
  return true;
}

/** 团体对阵：列出全部单项，裁判可直接填报本队名单并进入记分。 */
export default function RefereeEncounterPage() {
  const params = useParams<{ teamMatchId: string }>();
  const teamMatchId = params?.teamMatchId ?? '';
  const router = useRouter();
  const { data: session, status } = useSession();
  const token = session?.user?.accessToken;
  const [data, setData] = useState<Roster | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [fillItem, setFillItem] = useState<RosterItem | null>(null);
  const [form] = Form.useForm();

  const load = useCallback(async () => {
    if (!token || !teamMatchId) return;
    try {
      const result = await apiFetch<Roster>(`/referee/team-matches/${encodeURIComponent(teamMatchId)}/roster?t=${Date.now()}`, { token, cache: 'no-store', redirectOnForbidden: false });
      setData(result);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载团体对阵失败');
    } finally {
      setLoading(false);
    }
  }, [token, teamMatchId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [load]);

  async function enterItem(item: RosterItem) {
    if (!token || busy) return;
    if (item.status === 'COMPLETED' || item.status === 'CANCELLED') return;
    void lockLandscape();
    setBusy(item.matchId);
    try {
      // 先接手该场次，否则记分页会提示「本场执裁已解除」
      await apiFetch(`/referee/matches/${encodeURIComponent(item.matchId)}/claim`, { method: 'POST', token, cache: 'no-store' });
      router.push(`/referee/matches/${encodeURIComponent(item.matchId)}`);
    } catch (err) {
      releaseLandscape();
      setError(err instanceof Error ? err.message : '进入比赛失败');
    } finally {
      setBusy('');
    }
  }

  function openFill(item: RosterItem) {
    if (!data) return;
    form.resetFields();
    form.setFieldsValue({
      team1Player1Id: item.team1?.player1Id,
      team1Player2Id: item.team1?.player2Id ?? undefined,
      team2Player1Id: item.team2?.player1Id,
      team2Player2Id: item.team2?.player2Id ?? undefined,
    });
    setFillItem(item);
  }

  async function saveFill() {
    if (!token || !fillItem || busy) return;
    const values = await form.validateFields();
    setBusy(fillItem.matchId);
    try {
      const result = await apiFetch<Roster>(`/referee/team-matches/${encodeURIComponent(teamMatchId)}/lineups/${encodeURIComponent(fillItem.itemId)}`, {
        method: 'PUT', token, cache: 'no-store',
        body: JSON.stringify(values),
      });
      setData(result);
      setFillItem(null);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存名单失败');
    } finally {
      setBusy('');
    }
  }

  if (status === 'loading' || loading) return <main className="grid min-h-screen place-items-center"><Spin /></main>;
  if (!token) return <main className="!p-6"><Alert type="info" showIcon title="请使用裁判账号登录" /></main>;

  const doublesNeeded = needDoubles(fillItem?.eventType ?? null);
  const optionsFor = (members: Member[] | undefined) => (members ?? [])
    .filter((member) => genderOk(fillItem?.eventType ?? null, member.gender))
    .map((member) => ({ value: member.id, label: `${member.name}（${member.gender === 'MALE' ? '男' : '女'}）` }));

  return <main className="min-h-screen bg-gradient-to-b from-blue-50 to-white !px-4 !py-5 text-slate-900">
    <div className="!mx-auto flex max-w-3xl flex-col gap-4">
      <Button href="/referee" ghost>← 返回</Button>
      {error && <Alert type="error" showIcon title={error} />}
      {!data ? <Empty description="团体对阵不存在" /> : <>
        <section className="rounded-2xl border border-blue-100 bg-white !p-5 shadow-sm">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h1 className="text-xl font-black">{data.team1?.name ?? '待定'} <span className="!px-1 text-blue-600">VS</span> {data.team2?.name ?? '待定'}</h1>
              <p className="!mt-1 text-sm text-slate-500">{data.items.length} 个项目 · 名单可直接在这里填</p>
            </div>
            <Tag color={STATUS_COLOR[data.status] ?? 'default'}>{STATUS_LABEL[data.status] ?? data.status}</Tag>
          </div>
        </section>
        {data.format === "CHASE" && (
          <Button
            type="primary"
            size="large"
            block
            href={`/referee/chase/${encodeURIComponent(teamMatchId)}`}
            className="!h-14 !text-base !font-black"
          >
            进入追分赛计分（继续下一局）
          </Button>
        )}
        <section className="flex flex-col gap-3">
          {data.items.map((item) => {
            const filled = Boolean(item.team1 && item.team2);
            const finished = item.status === 'COMPLETED' || item.status === 'CANCELLED';
            return <article key={item.itemId} className="flex items-center justify-between gap-3 rounded-2xl border border-blue-100 bg-white !p-4 shadow-sm">
              <div className="min-w-0">
                <p className="font-black">第 {item.sortOrder} 项 · {item.eventTypeLabel}</p>
                <p className="!mt-1 text-sm text-slate-500">
                  {STATUS_LABEL[item.status] ?? item.status}
                  {filled ? ` · ${item.team1?.player1Name ?? ''}${item.team1?.player2Name ? ` / ${item.team1.player2Name}` : ''} VS ${item.team2?.player1Name ?? ''}${item.team2?.player2Name ? ` / ${item.team2.player2Name}` : ''}` : ' · 名单待填报'}
                </p>
              </div>
              <Space>
                {!filled && !finished && <Button onClick={() => openFill(item)}>填报名单</Button>}
                <Button type={item.status === 'LIVE' ? 'primary' : 'default'} disabled={!filled || finished} loading={busy === item.matchId} onClick={() => void enterItem(item)}>
                  {item.status === 'LIVE' ? '继续记分' : finished ? '已结束' : '进入记分'}
                </Button>
              </Space>
            </article>;
          })}
        </section>
      </>}
    </div>

    <Modal open={Boolean(fillItem)} title={fillItem ? `填报第 ${fillItem.sortOrder} 项 · ${fillItem.eventTypeLabel}` : ''}
      onCancel={() => setFillItem(null)} onOk={() => void saveFill()} okText="保存并锁定" confirmLoading={busy === fillItem?.matchId} destroyOnClose>
      <Form form={form} layout="vertical">
        <p className="!mb-2 font-bold">{data?.team1?.name ?? '队伍一'}</p>
        <Form.Item name="team1Player1Id" label="出场选手 1" rules={[{ required: true, message: '请选择本队选手' }]}>
          <Select options={optionsFor(data?.team1?.members)} placeholder="从本队成员中选择" />
        </Form.Item>
        {doublesNeeded && <Form.Item name="team1Player2Id" label="出场选手 2" rules={[{ required: true, message: '双打须选两人' }]}>
          <Select options={optionsFor(data?.team1?.members)} placeholder="从本队成员中选择" />
        </Form.Item>}
        <p className="!mb-2 font-bold">{data?.team2?.name ?? '队伍二'}</p>
        <Form.Item name="team2Player1Id" label="出场选手 1" rules={[{ required: true, message: '请选择本队选手' }]}>
          <Select options={optionsFor(data?.team2?.members)} placeholder="从本队成员中选择" />
        </Form.Item>
        {doublesNeeded && <Form.Item name="team2Player2Id" label="出场选手 2" rules={[{ required: true, message: '双打须选两人' }]}>
          <Select options={optionsFor(data?.team2?.members)} placeholder="从本队成员中选择" />
        </Form.Item>}
      </Form>
    </Modal>
  </main>;
}
