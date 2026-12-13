'use client';

import { useEffect, useMemo, useState } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Select, Space, Table, Tag, Typography } from 'antd';
import { apiFetch } from '@/lib/api';
import { filterModelCalls, summarizeModelCalls, type ModelCall } from './model-usage-summary';

const phases: Record<string, string> = { GENERATE: '生成', AUDIT: '审核' };
const outcomes: Record<string, string> = { COMPLETE: '调用完成', FAILED: '失败', CANCELLED: '取消' };
const features: Record<string, string> = { CHAT: '普通聊天', EVENT_QUERY: '赛事问答与建赛对话', PROGRESS: '进度分析', SCHEDULING_ADVICE: '场地调度建议', REPORT: '赛事报告' };
const timestamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });
const number = new Intl.NumberFormat('zh-CN');
const count = (value: number | null) => value === null ? '未知' : number.format(value);
const cost = (value: string | null) => value == null ? '未知' : `¥${value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value}`;
const options = (values: string[], labels: Record<string, string> = {}) => [...new Set(values)].sort().map(value => ({ value, label: labels[value] ?? value }));

export function AiModelUsagePanel({ token }: { token: string }) {
  const [snapshot, setSnapshot] = useState<{ token: string; revision: number; calls: ModelCall[]; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [model, setModel] = useState<string>();
  const [feature, setFeature] = useState<string>();
  const [phase, setPhase] = useState<string>();
  const current = snapshot?.token === token && snapshot.revision === revision ? snapshot : undefined;
  const calls = current?.calls;
  const filters = useMemo(() => ({
    model: options(calls?.map(call => call.request.modelId) ?? []),
    feature: options(calls?.map(call => call.request.feature) ?? [], features),
    phase: options(calls?.map(call => call.phase) ?? [], phases),
  }), [calls]);
  const visible = useMemo(() => filterModelCalls(calls ?? [], { model, feature, phase }), [calls, model, feature, phase]);
  const summary = useMemo(() => summarizeModelCalls(visible), [visible]);

  useEffect(() => {
    const request = new AbortController();
    apiFetch<ModelCall[]>('/ai-chat/points/admin/model-usage', {
      token, signal: request.signal, cache: 'no-store', redirectOnForbidden: false,
    }).then(rows => {
      if (!request.signal.aborted) setSnapshot({ token, revision, calls: rows });
    }).catch(error => {
      if (!request.signal.aborted) setSnapshot({ token, revision, calls: [], error: error?.status === 403 ? '当前账号无权查看模型用量。' : '模型用量加载失败，请刷新重试。' });
    });
    return () => request.abort();
  }, [token, revision]);

  return (
    <section aria-labelledby="ai-model-usage-heading" className="min-w-0 border-t border-slate-200 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <Typography.Title id="ai-model-usage-heading" level={5} style={{ margin: 0 }}>模型用量</Typography.Title>
        <Button icon={<ReloadOutlined />} aria-label="刷新用量" title="刷新用量" loading={!current} onClick={() => {
          setModel(undefined); setFeature(undefined); setPhase(undefined); setRevision(value => value + 1);
        }} />
      </div>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {current && !current.error ? `最近 ${calls?.length ?? 0} 条调用 · 当前筛选 ${visible.length} 条` : '最近 100 条调用'}
      </Typography.Paragraph>
      {current?.error ? <Alert type="error" showIcon title={current.error} /> : <>
        <Space wrap size={[8, 8]} style={{ marginBottom: 12 }}>
          <Select aria-label="按模型筛选" placeholder="全部模型" allowClear value={model} onChange={setModel} options={filters.model} style={{ width: 174 }} />
          <Select aria-label="按功能筛选" placeholder="全部功能" allowClear value={feature} onChange={setFeature} options={filters.feature} style={{ width: 174 }} />
          <Select aria-label="按阶段筛选" placeholder="全部阶段" allowClear value={phase} onChange={setPhase} options={filters.phase} style={{ width: 126 }} />
        </Space>
        {summary.length > 0 ? (
          <Table rowKey="phase" size="small" pagination={false} dataSource={summary} scroll={{ x: 580 }} style={{ marginBottom: 16 }} columns={[
            { title: '阶段', dataIndex: 'phase', render: (value: string) => phases[value] ?? value },
            { title: '调用次数', dataIndex: 'calls', align: 'right' },
            { title: '已知 Token 合计', dataIndex: 'total', align: 'right', render: count },
            { title: '用量未知次数', dataIndex: 'unknown', align: 'right' },
          ]} />
        ) : null}
        <Table<ModelCall> rowKey="id" size="small" loading={!current} dataSource={visible} scroll={{ x: 1380 }}
          pagination={{ pageSize: 10, showSizeChanger: false }} locale={{ emptyText: calls?.length ? '没有符合筛选条件的调用' : '暂无调用记录' }} columns={[
            { title: '时间（北京时间）', dataIndex: 'createdAt', width: 166, render: (value: string) => timestamp.format(new Date(value)) },
            { title: '模型', dataIndex: ['request', 'modelId'], width: 144, ellipsis: true },
            { title: '功能', dataIndex: ['request', 'feature'], width: 146, render: (value: string) => features[value] ?? value },
            { title: '阶段', dataIndex: 'phase', width: 70, render: (value: string) => phases[value] ?? value },
            { title: '调用状态', dataIndex: 'outcome', width: 100, render: (value: string) => <Tag color={value === 'FAILED' ? 'red' : value === 'COMPLETE' ? 'green' : 'default'}>{outcomes[value] ?? value}</Tag> },
            { title: '输入', dataIndex: 'inputTokens', align: 'right', width: 80, render: count },
            { title: '输出', dataIndex: 'outputTokens', align: 'right', width: 80, render: count },
            { title: '缓存命中', dataIndex: 'cachedTokens', align: 'right', width: 85, render: count },
            { title: '总 Token', dataIndex: 'totalTokens', align: 'right', width: 85, render: count },
            { title: '预估成本（人民币）', dataIndex: 'estimatedCostCny', align: 'right', width: 184, render: cost },
            { title: '耗时（毫秒）', dataIndex: 'durationMs', align: 'right', width: 110, render: count },
            { title: '请求账号 ID', dataIndex: ['request', 'userId'], width: 150, ellipsis: true },
          ]} />
      </>}
    </section>
  );
}
