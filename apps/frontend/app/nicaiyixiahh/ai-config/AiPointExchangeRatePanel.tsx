'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, InputNumber, Space, Table, Tag, Typography } from 'antd';
import { apiFetch } from '@/lib/api';

const PATH = '/ai-chat/points/admin/exchange-rate';
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
type Revision = { version: number; previousPoints: number; pointsPerYuan: number; operatorId: string; effectiveAt: string };
type Configuration = { projectId: string; version: number; pointsPerYuan: number | null; records: Revision[] };
type Package = { skuId: string; amountFen: number | null; expectedPoints: number | null; actualPoints: number | null; matched: boolean };
type Preview = { projectId: string; pointsPerYuan: number; packages: Package[] };

export function AiPointExchangeRatePanel({ token }: { token: string }) {
  const [config, setConfig] = useState<Configuration>();
  const [points, setPoints] = useState<number | null>(null);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const operation = useRef<AbortController | null>(null);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError('');
    setBusy(true);
    try {
      await work(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '操作失败，请重试');
    } finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function load(signal: AbortSignal) {
    const result = await apiFetch<Configuration>(PATH, { token, signal, cache: 'no-store', redirectOnForbidden: false });
    if (signal.aborted) return;
    setConfig(result);
    setPoints(result.pointsPerYuan);
    setPreview(undefined);
  }

  useEffect(() => {
    void run(load);
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
    // The parent keys the panel by account and token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const valid = points !== null && Number.isInteger(points) && points > 0 && points <= 999_999;
  const canPublish = !!config && !!preview && preview.projectId === config.projectId && preview.pointsPerYuan === points
    && preview.packages.length > 0 && preview.packages.every(item => item.matched);

  return (
    <Card title="购点兑换比例" extra={<Button disabled={busy} onClick={() => { setSaved(false); void run(load); }}>刷新配置</Button>}>
      <Typography.Paragraph type="secondary">
        {config?.pointsPerYuan != null ? `当前每元 ${config.pointsPerYuan} 点${config.version ? ` · 版本 ${config.version}` : ' · 初始配置'}` : '暂无有效兑换比例'}
      </Typography.Paragraph>
      {error && <Alert type="error" showIcon title={error} className="mb-3" />}
      {saved && <Alert type="success" showIcon title="兑换比例已发布，新订单将使用该版本。" className="mb-3" />}
      <Space wrap className="mb-3">
        <InputNumber aria-label="每元点数" addonBefore="每元点数" min={1} max={999_999} precision={0} value={points} disabled={busy || !config}
          onChange={value => { setPoints(value); setPreview(undefined); setSaved(false); }} />
        <Button disabled={busy || !valid || !config?.projectId} onClick={() => void run(async signal => {
          setPreview(undefined);
          const result = await apiFetch<Preview>(`${PATH}/preview`, { token, signal, method: 'POST', redirectOnForbidden: false,
            body: JSON.stringify({ pointsPerYuan: points }) });
          if (!signal.aborted) setPreview(result);
        })}>核对套餐</Button>
        <Button type="primary" disabled={busy || !canPublish} onClick={() => void run(async signal => {
          if (!config || !canPublish) return;
          await apiFetch(PATH, { token, signal, method: 'POST', redirectOnForbidden: false,
            body: JSON.stringify({ projectId: config.projectId, version: config.version, pointsPerYuan: points }) });
          if (signal.aborted) return;
          setPreview(undefined);
          setSaved(true);
          await load(signal);
        })}>发布比例</Button>
      </Space>
      {preview && <Table<Package> rowKey="skuId" size="small" dataSource={preview.packages} pagination={false} scroll={{ x: 610 }} columns={[
        { title: '套餐 SKU', dataIndex: 'skuId' },
        { title: '金额', dataIndex: 'amountFen', render: (value: number | null) => value === null ? '未知' : `¥${(value / 100).toFixed(2)}` },
        { title: '按比例应到账', dataIndex: 'expectedPoints', render: (value: number | null) => value ?? '未知' },
        { title: '一人付点数', dataIndex: 'actualPoints', render: (value: number | null) => value ?? '未知' },
        { title: '核对结果', dataIndex: 'matched', render: (matched: boolean) => <Tag color={matched ? 'green' : 'orange'}>{matched ? '一致' : '待同步'}</Tag> },
      ]} />}
      {!!config?.records.length && <Table<Revision> rowKey="version" size="small" dataSource={config.records} pagination={{ pageSize: 5, showSizeChanger: false }}
        caption="近期兑换比例记录" scroll={{ x: 600 }} columns={[
          { title: '版本', dataIndex: 'version' },
          { title: '每元点数', render: (_, record) => `${record.previousPoints} → ${record.pointsPerYuan}` },
          { title: '操作者 ID', dataIndex: 'operatorId' },
          { title: '生效时间（北京时间）', dataIndex: 'effectiveAt', render: (value: string) => time.format(new Date(value)) },
        ]} />}
    </Card>
  );
}
