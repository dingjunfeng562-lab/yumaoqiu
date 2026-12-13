'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Form, InputNumber, Space, Typography } from 'antd';
import { ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { apiFetch } from '@/lib/api';

type Rates = { inputRate: string; cachedRate: string | null; outputRate: string };
type RateConfig = { provider: string; modelId: string; rate: Rates | null };
const PATH = '/ai-chat/points/admin/model-cost-rate';
const MAX_RATE = '999999.999999';

export function AiModelCostRatePanel({ token, provider, modelId }: {
  token: string; provider: string; modelId: string;
}) {
  const [form] = Form.useForm<Rates>();
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<RateConfig>(PATH, { token, signal: controller.signal, cache: 'no-store', redirectOnForbidden: false })
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.provider !== provider || result.modelId !== modelId) throw new Error('当前模型配置已变化，请刷新页面。');
        form.setFieldsValue(result.rate ?? { inputRate: undefined, cachedRate: null, outputRate: undefined });
        setLoaded(true);
      }).catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '费率加载失败');
      });
    return () => controller.abort();
  }, [token, provider, modelId, revision, form]);

  async function save(values: Rates) {
    if (!loaded || saving) return;
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      await apiFetch<RateConfig>(PATH, { token, method: 'POST', redirectOnForbidden: false,
        body: JSON.stringify({ provider, modelId, ...values, cachedRate: values.cachedRate ?? null }),
      });
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '费率保存失败');
    } finally { setSaving(false); }
  }

  return (
    <div className="mb-4 border-b border-slate-200 pb-3">
      <Typography.Title level={5}>模型费率</Typography.Title>
      <Typography.Paragraph type="secondary" className="break-words">{provider} / {modelId} · 人民币元 / 百万 Token</Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {saved ? <Typography.Text type="success">费率已保存，仅用于新请求。</Typography.Text> : null}
      <Form form={form} layout="vertical" onFinish={save} disabled={!loaded || saving} onValuesChange={() => setSaved(false)}>
        <Space wrap align="start">
          <Form.Item name="inputRate" label="输入" rules={[{ required: true, message: '请输入输入费率' }]}>
            <InputNumber stringMode min="0" max={MAX_RATE} precision={6} style={{ width: 132 }} />
          </Form.Item>
          <Form.Item name="cachedRate" label="缓存命中输入" tooltip="留空则按普通输入费率计算">
            <InputNumber stringMode min="0" max={MAX_RATE} precision={6} placeholder="同输入费率" style={{ width: 132 }} />
          </Form.Item>
          <Form.Item name="outputRate" label="输出" rules={[{ required: true, message: '请输入输出费率' }]}>
            <InputNumber stringMode min="0" max={MAX_RATE} precision={6} style={{ width: 132 }} />
          </Form.Item>
        </Space>
        <Button htmlType="submit" icon={<SaveOutlined />} loading={saving}>保存费率</Button>
      </Form>
      {!loaded && error ? <Button icon={<ReloadOutlined />} onClick={() => { setError(''); setRevision(value => value + 1); }}>重试</Button> : null}
    </div>
  );
}
