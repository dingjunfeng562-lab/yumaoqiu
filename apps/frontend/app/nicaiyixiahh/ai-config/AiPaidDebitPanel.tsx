'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Space, Table, Tag, Typography } from 'antd';
import { apiFetch } from '@/lib/api';

const path = '/ai-chat/points/admin/paid-debits';
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const labels: Record<string, string> = { CHAT: '普通聊天', EVENT_QUERY: '赛事问答', REPORT: '赛事报告', SCHEDULING_ADVICE: '调度建议' };
type Debit = { id: string; userId: string; feature: string; points: number; status: string; createdAt: string; paidAttemptAt: string | null };
type Page = { items: Debit[]; next: string | null };
type Receipt = { id: string; status: string; receiptId: string | null };

export function AiPaidDebitPanel({ token }: { token: string }) {
  const [page, setPage] = useState<Page>({ items: [], next: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const active = useRef<AbortController | null>(null);

  async function run(task: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await task(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '核销记录暂不可用');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function load(signal: AbortSignal, before?: string) {
    const query = before ? `?${new URLSearchParams({ before })}` : '';
    const result = await apiFetch<Page>(path + query, { token, signal, cache: 'no-store', redirectOnForbidden: false });
    if (!signal.aborted) setPage(result);
  }

  useEffect(() => {
    void run(load);
    return () => { active.current?.abort(); active.current = null; };
    // The parent remounts the panel when the authenticated token changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  function review(row: Debit) {
    void run(async signal => {
      const result = await apiFetch<Receipt>(`${path}/${encodeURIComponent(row.id)}/reconcile`, {
        token, signal, method: 'POST', redirectOnForbidden: false,
      });
      if (signal.aborted) return;
      if (result.id !== row.id) throw new Error('回执与选中的核销记录不一致');
      setFeedback(result.status === 'SETTLED' ? `已确认回执 ${result.receiptId}` : '暂未取得匹配的成功回执');
      await load(signal);
    });
  }

  return (
    <Card title="付费积分对账" extra={<Button disabled={busy} onClick={() => void run(load)}>刷新</Button>}>
      <Typography.Paragraph type="secondary">使用原核销编号查询一人付回执。</Typography.Paragraph>
      {error && <Alert type="error" showIcon title={error} className="mb-3" />}
      {feedback && <Alert type="info" showIcon title={feedback} className="mb-3" />}
      <Table<Debit> rowKey="id" size="small" loading={busy} dataSource={page.items} pagination={false} scroll={{ x: 840 }} columns={[
        { title: '请求编号', dataIndex: 'id' },
        { title: '用户 ID', dataIndex: 'userId' },
        { title: '功能', dataIndex: 'feature', render: (feature: string) => labels[feature] ?? feature },
        { title: '点数', dataIndex: 'points' },
        { title: '状态', render: (_, row) => <Tag>{row.status === 'PAID_REVIEW' ? '待复核' : row.paidAttemptAt ? '待确认' : '尚未提交'}</Tag> },
        { title: '请求时间（北京时间）', dataIndex: 'createdAt', render: (value: string) => time.format(new Date(value)) },
        { title: '操作', render: (_, row) => <Button size="small" disabled={busy || !row.paidAttemptAt} onClick={() => review(row)}>查询原回执</Button> },
      ]} />
      {page.next && <Space className="mt-3"><Button disabled={busy} onClick={() => void run(signal => load(signal, page.next!))}>下一页</Button></Space>}
    </Card>
  );
}
