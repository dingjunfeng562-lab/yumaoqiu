'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Form, Input, InputNumber, Select, Space, Table, Tag, Typography, message } from 'antd';
import { PlusOutlined, ReloadOutlined, SaveOutlined, SearchOutlined } from '@ant-design/icons';
import { apiFetch } from '@/lib/api';
import { AiBatchGrantPanel } from './AiBatchGrantPanel';

const BASE = '/ai-chat/points/admin';
const FEATURE_NAMES = {
  CHAT: '普通聊天', EVENT_QUERY: '赛事问答与建赛对话', PROGRESS: '进度分析',
  SCHEDULING_ADVICE: '场地调度建议', REPORT: '赛事报告',
} as const;
type Feature = keyof typeof FEATURE_NAMES;
type Price = { feature: Feature; points: number; updatedAt: string };
type Account = { id: string; username: string; role: string };
type Ledger = {
  id: string; operation: string; points: number; availableBefore: number; availableAfter: number;
  reservedBefore: number; reservedAfter: number; operatorId?: string | null; reason?: string | null; batchId?: string | null; createdAt: string;
};
type Details = { user: Account & { status: string }; enabled: boolean; available: number; reserved: number; ledger: Ledger[] };
type Adjustment = { action: 'grant' | 'revoke' | 'enable' | 'disable'; points?: number; reason: string };
const OPERATIONS: Record<string, string> = { GRANT: '发放', REVOKE: '扣回', ENABLE: '开通', DISABLE: '停用', RESERVE: '预占', SETTLE: '消费', RELEASE: '退回' };
const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const time = (value: string) => dateTime.format(new Date(value));
const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function AiPointsPanel({ token, savedModelName, operatorId }: { token: string; savedModelName: string; operatorId?: string }) {
  const [model, setModel] = useState('');
  const [prices, setPrices] = useState<Price[]>([]);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [priceSaving, setPriceSaving] = useState(false);
  const [priceRefresh, setPriceRefresh] = useState(0);
  const [priceError, setPriceError] = useState('');
  const [priceForm] = Form.useForm<{ feature: Feature; points: number }>();
  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState<Account[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [details, setDetails] = useState<Details | null>(null);
  const [accountRefresh, setAccountRefresh] = useState(0);
  const [detailsBusy, setDetailsBusy] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [adjusting, setAdjusting] = useState(false);
  const [adjustForm] = Form.useForm<Adjustment>();
  const adjustmentAction = Form.useWatch('action', adjustForm);

  useEffect(() => {
    const controller = new AbortController();
    setPricingBusy(true);
    setPriceError('');
    apiFetch<{ modelId: string; prices: Price[] }>(`${BASE}/prices`, { token, signal: controller.signal, cache: 'no-store' })
      .then((result) => {
        if (controller.signal.aborted) return;
        setModel(result.modelId);
        setPrices(result.prices);
      })
      .catch((error) => { if (!controller.signal.aborted) setPriceError(errorText(error, '报价加载失败')); })
      .finally(() => { if (!controller.signal.aborted) setPricingBusy(false); });
    return () => controller.abort();
  }, [token, savedModelName, priceRefresh]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    setDetailsBusy(true);
    setAccountError('');
    apiFetch<Details>(`${BASE}/accounts/${encodeURIComponent(selected)}`, { token, signal: controller.signal, cache: 'no-store' })
      .then((result) => { if (!controller.signal.aborted) setDetails(result); })
      .catch((error) => { if (!controller.signal.aborted) setAccountError(errorText(error, '积分账户加载失败')); })
      .finally(() => { if (!controller.signal.aborted) setDetailsBusy(false); });
    return () => controller.abort();
  }, [token, selected, accountRefresh]);

  async function savePrice(values: { feature: Feature; points: number }) {
    if (!model || model !== savedModelName || pricingBusy || priceSaving) return;
    setPriceSaving(true);
    setPriceError('');
    try {
      await apiFetch(`${BASE}/prices`, { token, method: 'POST', body: JSON.stringify({ modelId: model, ...values }) });
      priceForm.resetFields();
      setPricingBusy(true);
      setPriceRefresh((n) => n + 1);
      message.success('固定报价已保存');
    } catch (error) {
      setPriceError(errorText(error, '报价保存失败'));
    } finally { setPriceSaving(false); }
  }

  async function searchAccounts(value: string) {
    const search = value.trim();
    if (!search || searching || adjusting) return;
    setSearching(true);
    setAccountError('');
    setSelected(undefined);
    setDetails(null);
    setDetailsBusy(false);
    setResults([]);
    setSearched(false);
    adjustForm.resetFields();
    try {
      const accounts = await apiFetch<Account[]>(`${BASE}/accounts?search=${encodeURIComponent(search)}`, { token, cache: 'no-store' });
      setResults(accounts);
      setSearched(true);
    } catch (error) { setAccountError(errorText(error, '账号搜索失败')); }
    finally { setSearching(false); }
  }

  async function adjust(values: Adjustment) {
    if (!selected || details?.user.id !== selected || detailsBusy || adjusting) return;
    const delta = values.action === 'grant' ? values.points ?? 0 : values.action === 'revoke' ? -(values.points ?? 0) : 0;
    const enabled = values.action === 'enable' ? true : values.action === 'disable' ? false : undefined;
    setAdjusting(true);
    setAccountError('');
    try {
      await apiFetch(`${BASE}/accounts/${encodeURIComponent(selected)}`, {
        token, method: 'POST', body: JSON.stringify({ delta, enabled, reason: values.reason.trim() }),
      });
      adjustForm.resetFields();
      setDetailsBusy(true);
      setAccountRefresh((n) => n + 1);
      message.success('赠送积分账户已更新');
    } catch (error) { setAccountError(errorText(error, '账户调整失败，请先刷新核对余额和流水')); }
    finally { setAdjusting(false); }
  }

  const account = selected && details?.user.id === selected ? details : null;
  const currentModel = model === savedModelName;
  const hasAmount = adjustmentAction === 'grant' || adjustmentAction === 'revoke';
  return (
    <>
      <Card title="模型固定报价" extra={<Button icon={<ReloadOutlined />} aria-label="刷新报价" disabled={priceSaving} loading={pricingBusy} onClick={() => setPriceRefresh((n) => n + 1)} />}>
        <Typography.Text type="secondary">当前已保存模型：{model || '未设置'}</Typography.Text>
        {priceError && <Alert type="error" showIcon message={priceError} className="my-3" />}
        <Table rowKey="feature" size="small" loading={pricingBusy} dataSource={prices} pagination={false} scroll={{ x: 420 }} className="my-3"
          locale={{ emptyText: '当前模型未配置报价' }} columns={[
            { title: '功能', dataIndex: 'feature', render: (feature: Feature) => FEATURE_NAMES[feature] ?? feature },
            { title: '每轮积分', dataIndex: 'points', align: 'right' },
            { title: '更新时间（北京时间）', dataIndex: 'updatedAt', render: time },
          ]} />
        <Form form={priceForm} layout="vertical" onFinish={savePrice} disabled={!model || !currentModel || pricingBusy || priceSaving || !!priceError}>
          <div className="flex flex-wrap items-end gap-x-4">
            <Form.Item name="feature" label="功能" rules={[{ required: true }]} className="min-w-48">
              <Select options={Object.entries(FEATURE_NAMES).map(([value, label]) => ({ value, label }))}
                onChange={(feature: Feature) => priceForm.setFieldValue('points', prices.find((row) => row.feature === feature)?.points)} />
            </Form.Item>
            <Form.Item name="points" label="每轮积分" rules={[{ required: true, type: 'integer', min: 1, max: 1_000_000_000 }]}>
              <InputNumber min={1} max={1_000_000_000} precision={0} />
            </Form.Item>
            <Form.Item><Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={priceSaving}>保存报价</Button></Form.Item>
          </div>
        </Form>
      </Card>
      <Card title="赠送积分">
        <Input.Search aria-label="搜索用户名或账号 ID" placeholder="用户名或账号 ID" maxLength={100} value={keyword}
          onChange={(event) => setKeyword(event.target.value)} onSearch={searchAccounts}
          enterButton={<SearchOutlined aria-label="搜索账号" />} loading={searching} disabled={adjusting} />
        {accountError && <Alert type="error" showIcon message={accountError} className="my-3" />}
        {searched && <Select aria-label="选择积分账户" className="my-3 w-full" placeholder="选择账号" disabled={adjusting}
          value={selected} notFoundContent="未找到匹配账号" options={results.map((user) => ({ value: user.id, label: `${user.username} (${user.role})` }))}
          onChange={(id) => { setSelected(id); setDetails(null); setDetailsBusy(true); setAccountError(''); adjustForm.resetFields(); }} />}
        {selected && <Space className="mb-3" wrap>
          <Button icon={<ReloadOutlined />} loading={detailsBusy} disabled={adjusting} onClick={() => { setDetailsBusy(true); setAccountRefresh((n) => n + 1); }}>刷新账户</Button>
          {account && <Tag color={account.enabled ? 'green' : 'default'}>{account.enabled ? 'AI 已开通' : 'AI 未开通'}</Tag>}
        </Space>}
        {account && <>
          <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
            { key: 'username', label: '账号', children: account.user.username },
            { key: 'available', label: '可用积分', children: account.available },
            { key: 'reserved', label: '预占积分', children: account.reserved },
          ]} />
          <Form form={adjustForm} layout="vertical" onFinish={adjust} disabled={detailsBusy || adjusting || !!accountError}>
            <div className="flex flex-wrap items-end gap-x-4">
              <Form.Item name="action" label="操作" rules={[{ required: true }]} className="min-w-36">
                <Select options={[
                  { label: '发放', value: 'grant' }, { label: '扣回', value: 'revoke', disabled: !account.available },
                  { label: '开通 AI', value: 'enable', disabled: account.enabled }, { label: '停用 AI', value: 'disable', disabled: !account.enabled },
                ]} />
              </Form.Item>
              {hasAmount && <Form.Item name="points" label="积分" preserve={false}
                rules={[{ required: true, type: 'integer', min: 1, max: adjustmentAction === 'revoke' ? account.available : 1_000_000_000 }]}>
                <InputNumber min={1} max={adjustmentAction === 'revoke' ? account.available : 1_000_000_000} precision={0} />
              </Form.Item>}
              <Form.Item name="reason" label="原因" rules={[{ required: true, whitespace: true }]} className="min-w-48 grow">
                <Input maxLength={200} />
              </Form.Item>
              <Form.Item><Button type="primary" icon={<PlusOutlined />} htmlType="submit" loading={adjusting}>提交调整</Button></Form.Item>
            </div>
          </Form>
          <Typography.Title level={5}>最近 50 条积分流水</Typography.Title>
          <Table rowKey="id" size="small" loading={detailsBusy} dataSource={account.ledger} pagination={{ pageSize: 10, showSizeChanger: false }}
            scroll={{ x: 1150 }} locale={{ emptyText: '暂无积分流水' }} columns={[
              { title: '时间（北京时间）', dataIndex: 'createdAt', render: time },
              { title: '操作', dataIndex: 'operation', render: (op: string) => OPERATIONS[op] ?? op },
              { title: '积分', dataIndex: 'points', align: 'right' },
              { title: '可用余额变化', render: (_, row) => `${row.availableBefore} → ${row.availableAfter}` },
              { title: '预占变化', render: (_, row) => `${row.reservedBefore} → ${row.reservedAfter}` },
              { title: '操作者账号 ID', dataIndex: 'operatorId', ellipsis: true },
              { title: '批次 ID', dataIndex: 'batchId', width: 315, render: (id?: string | null) => id ?? '—' },
              { title: '原因', dataIndex: 'reason', ellipsis: true },
            ]} />
        </>}
      </Card>
      {operatorId && <AiBatchGrantPanel token={token} operatorId={operatorId} onGranted={() => setAccountRefresh(n => n + 1)} />}
    </>
  );
}
