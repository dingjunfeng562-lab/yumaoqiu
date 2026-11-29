'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import { Alert, Button, Card, Empty, Space, Spin, Tag, Typography, message } from 'antd';
import { DownloadOutlined, ReloadOutlined, SyncOutlined } from '@ant-design/icons';
import { apiFetch } from '@/lib/api';

const BASE = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/api$/, '');

type WeeklyReport = {
  date: string;
  weekLabel: string;
  url: string;
  sizeKb: number;
  updatedAt: string;
};

type WeeklyReportPayload = {
  reports: WeeklyReport[];
  regenerateQueued: boolean;
};

export default function WeeklyReportPage() {
  const { data: session } = useSession();
  const token = session?.user?.accessToken;
  const [loading, setLoading] = useState(false);
  const [queued, setQueued] = useState(false);
  const [reports, setReports] = useState<WeeklyReport[]>([]);
  const [activeDate, setActiveDate] = useState<string>('');

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const data = await apiFetch<WeeklyReportPayload>('/admin/weekly-report', { token });
      setReports(data.reports);
      setQueued(data.regenerateQueued);
      setActiveDate((current) => current || data.reports[0]?.date || '');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '周报加载失败');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = useMemo(
    () => reports.find((item) => item.date === activeDate) ?? reports[0],
    [reports, activeDate],
  );

  async function regenerate() {
    if (!token) return;
    try {
      await apiFetch('/admin/weekly-report/regenerate', { method: 'POST', token });
      setQueued(true);
      message.success('已排队生成，约一分钟后刷新即可看到最新一期');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '提交失败');
    }
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>周报</Typography.Title>
          <Typography.Text type="secondary">
            平台每周运营数据图解（北京时间自然周，周一自动生成）。仅超级管理员可见。
          </Typography.Text>
        </div>
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>刷新</Button>
          <Button type="primary" icon={<SyncOutlined />} onClick={() => void regenerate()} disabled={queued}>
            生成最新一期
          </Button>
        </Space>
      </div>

      {queued ? (
        <Alert type="info" showIcon message="已排队生成最新一期周报，约一分钟后点「刷新」查看。" />
      ) : null}

      {!reports.length && !loading ? (
        <Card>
          <Empty description="还没有生成周报。点右上角「生成最新一期」，或等周一自动生成。" />
        </Card>
      ) : null}

      {active ? (
        <Card
          title={<span style={{ fontSize: 14, fontWeight: 700 }}>{active.weekLabel} 周报</span>}
          extra={
            <Space size={12} wrap>
              <Typography.Text type="secondary">
                {active.sizeKb} KB · 更新于 {new Date(active.updatedAt).toLocaleString('zh-CN')}
              </Typography.Text>
              <Button icon={<DownloadOutlined />} href={`${BASE}${active.url}`} target="_blank" rel="noopener noreferrer">
                打开原图
              </Button>
            </Space>
          }
          styles={{ body: { padding: 12 } }}
        >
          <a href={`${BASE}${active.url}`} target="_blank" rel="noopener noreferrer">
            <img
              src={`${BASE}${active.url}`}
              alt={`${active.weekLabel} 运营周报`}
              style={{ width: '100%', height: 'auto', display: 'block', borderRadius: 8, border: '1px solid #f0f0f0' }}
            />
          </a>
        </Card>
      ) : null}

      {reports.length > 1 ? (
        <Card title={<span style={{ fontSize: 14, fontWeight: 700 }}>历史周报</span>} styles={{ body: { padding: 12 } }}>
          <Space size={8} wrap>
            {reports.map((item) => (
              <Tag.CheckableTag
                key={item.date}
                checked={item.date === active?.date}
                onChange={() => setActiveDate(item.date)}
                style={{ padding: '4px 10px', fontSize: 13 }}
              >
                {item.weekLabel}
              </Tag.CheckableTag>
            ))}
          </Space>
        </Card>
      ) : null}

      {loading && !reports.length ? (
        <Card><Spin /></Card>
      ) : null}
    </div>
  );
}
