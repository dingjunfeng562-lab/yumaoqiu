'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Input, InputNumber, Modal, Select, Space, Typography } from 'antd';
import { apiFetch } from '@/lib/api';

const BASE = '/ai-chat/points/admin';
const MAX_ACCOUNTS = 50;
const MAX_POINTS = 1_000_000_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USER_ID = /^[a-z0-9_-]{1,191}$/i;
type Account = { id: string; username: string };
type Draft = { recipients: Account[]; points: number; reason: string };
type Intent = Draft & { batchId: string };
type Receipt = { batchId: string; count: number; pointsPerAccount: number; replay: boolean };

const validPoints = (points: unknown) => typeof points === 'number' && Number.isSafeInteger(points) && points >= 1 && points <= MAX_POINTS;
const validReason = (reason: unknown) => typeof reason === 'string' && !!reason.trim() && reason.length <= 200;
const label = (account: Account) => `${account.username} (${account.id})`;

function readPending(prefix: string): Intent[] {
  const storage = window.localStorage;
  const pending: Intent[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const value = storage.getItem(key);
    if (!value) continue;
    const intent: Intent = JSON.parse(value);
    if (!intent || typeof intent.batchId !== 'string' || !UUID_V4.test(intent.batchId) || key !== prefix + intent.batchId
      || !Array.isArray(intent.recipients) || !intent.recipients.length || intent.recipients.length > MAX_ACCOUNTS
      || intent.recipients.some(account => !account || typeof account.id !== 'string' || !USER_ID.test(account.id)
        || typeof account.username !== 'string')
      || new Set(intent.recipients.map(account => account.id)).size !== intent.recipients.length
      || !validPoints(intent.points) || !validReason(intent.reason)) {
      throw new Error('待确认批次记录格式无效');
    }
    pending.push(intent);
  }
  return pending;
}

function definiteRejection(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const { status, response } = error as Error & { status?: number; response?: { code?: string } };
  if ((status === 400 && (response?.code === 'AI_GRANT_BATCH_INVALID' || response?.code === 'AI_GRANT_BATCH_BALANCE_LIMIT'))
    || (status === 404 && response?.code === 'AI_GRANT_BATCH_ACCOUNT_MISSING')
    || (status === 409 && response?.code === 'AI_GRANT_BATCH_CONFLICT')) {
    return error.message;
  }
}

export function AiBatchGrantPanel({ token, operatorId, onGranted }: { token: string; operatorId: string; onGranted: () => void }) {
  const prefix = `ai-points:pending-grant:v1:${encodeURIComponent(operatorId)}:`;
  const [pending, setPending] = useState<Intent[]>([]);
  const [storageReady, setStorageReady] = useState(false);
  const [storageError, setStorageError] = useState('');
  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState<Account[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [recipients, setRecipients] = useState<Account[]>([]);
  const [points, setPoints] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [review, setReview] = useState<{ draft: Draft; batchId?: string }>();
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const [feedback, setFeedback] = useState<{ type: 'error' | 'warning'; text: string }>();
  const activeSearch = useRef<AbortController | null>(null);
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    function refresh() {
      try {
        setPending(readPending(prefix));
        setStorageError('');
      } catch {
        setStorageError('无法读取此账号的待确认批次，请检查浏览器存储后刷新页面。');
      } finally {
        setStorageReady(true);
      }
    }
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key.startsWith(prefix)) refresh();
    }
    refresh();
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [prefix]);

  useEffect(() => () => {
    activeSearch.current?.abort();
    activeRequest.current?.abort();
  }, []);

  async function search(value: string) {
    const query = value.trim();
    if (!query || activeSearch.current) return;
    const controller = new AbortController();
    activeSearch.current = controller;
    setSearching(true);
    setResults([]);
    setSearchError('');
    try {
      const matches = await apiFetch<Account[]>(`${BASE}/accounts?search=${encodeURIComponent(query)}`, {
        token, cache: 'no-store', redirectOnForbidden: false, signal: controller.signal,
      });
      if (!controller.signal.aborted) setResults(matches.filter(account => USER_ID.test(account.id))
        .map(({ id, username }) => ({ id, username })));
    } catch (error) {
      if (!controller.signal.aborted) setSearchError(error instanceof Error ? error.message : '账号搜索失败');
    } finally {
      activeSearch.current = null;
      if (!controller.signal.aborted) setSearching(false);
    }
  }

  function clearPending(batchId: string) {
    window.localStorage.removeItem(prefix + batchId);
    setPending(items => items.filter(item => item.batchId !== batchId));
  }

  async function submitReviewed() {
    if (!review || activeRequest.current || storageError) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    setSubmitting(true);
    setFeedback(undefined);
    setReceipt(undefined);
    let timeout: number | undefined;
    try {
      let intent: Intent;
      try {
        const saved = readPending(prefix);
        if (review.batchId) {
          const original = saved.find(item => item.batchId === review.batchId);
          if (!original || JSON.stringify(original) !== JSON.stringify(review.draft)) {
            setPending(saved);
            setReview(undefined);
            setFeedback({ type: 'warning', text: '待确认批次已变化，请重新核对。' });
            return;
          }
          intent = original;
        } else {
          if (saved.length) {
            setPending(saved);
            setReview(undefined);
            setFeedback({ type: 'warning', text: '请先确认已有批次的结果。' });
            return;
          }
          intent = { ...review.draft, batchId: crypto.randomUUID() };
          window.localStorage.setItem(prefix + intent.batchId, JSON.stringify(intent));
          setPending([intent]);
          setRecipients([]);
          setPoints(null);
          setReason('');
        }
      } catch {
        setFeedback({ type: 'error', text: '无法保存或读取批次，未发送请求。请检查浏览器是否支持安全连接和本地存储。' });
        setReview(undefined);
        return;
      }
      setReview(undefined);
      const { batchId, recipients: accounts, points, reason } = intent;
      const userIds = accounts.map(account => account.id);
      timeout = window.setTimeout(() => controller.abort(), 30_000);
      try {
        const confirmed = await apiFetch<Receipt>(`${BASE}/grant-batches`, {
          token, method: 'POST', redirectOnForbidden: false, signal: controller.signal,
          body: JSON.stringify({ batchId, userIds, points, reason }),
        });
        if (!confirmed || confirmed.batchId !== batchId || confirmed.count !== userIds.length
          || confirmed.pointsPerAccount !== points || typeof confirmed.replay !== 'boolean') {
          throw new Error('收到的回执与原批次不符');
        }
        setReceipt(confirmed);
        onGranted();
      } catch (error) {
        const rejection = definiteRejection(error);
        if (!rejection) {
          const detail = controller.signal.aborted ? '请求等待中断' : error instanceof Error ? error.message : '未收到有效回执';
          setFeedback({ type: 'warning', text: `${detail}。结果尚未确认，请使用原批次重试。` });
          return;
        }
        setRecipients(accounts);
        setPoints(points);
        setReason(reason);
        setFeedback({ type: 'error', text: `该批次未发放：${rejection}。请检查后重新核对。` });
      }
      try {
        clearPending(batchId);
      } catch {
        setStorageError('已收到批次结果，但无法清除浏览器中的待确认记录。请检查存储后刷新页面。');
      }
    } finally {
      if (timeout !== undefined) window.clearTimeout(timeout);
      activeRequest.current = null;
      setSubmitting(false);
    }
  }

  const options = [...new Map([...recipients, ...results].map(account => [account.id, account])).values()];
  const canReview = !!recipients.length && validPoints(points) && validReason(reason);
  const canEdit = storageReady && !storageError && !pending.length && !submitting;

  return (
    <Card title="批量发放赠送积分">
      <Typography.Paragraph type="secondary">逐个选择账号，最多 50 个。批量发放不会改变 AI 开通状态。</Typography.Paragraph>
      {storageError && <Alert type="error" showIcon title={storageError} className="mb-3" />}
      {feedback && <Alert type={feedback.type} showIcon title={feedback.text} className="mb-3" />}
      {receipt && <Alert type="success" showIcon className="mb-3"
        title={`${receipt.replay ? '已确认原批次发放成功，未重复发放' : '批量发放成功'}：${receipt.count} 个账号，每个 ${receipt.pointsPerAccount} 点`}
        description={receipt.batchId} />}
      {!!pending.length && <Space direction="vertical" className="w-full">
        {pending.map(intent => <Alert key={intent.batchId} type="warning" showIcon
          title={`待确认批次 · ${intent.recipients.length} 个账号，每个 ${intent.points} 点`} description={intent.batchId}
          action={<Button loading={submitting} disabled={!!storageError} onClick={() => setReview({ draft: intent, batchId: intent.batchId })}>核对并重试</Button>} />)}
      </Space>}
      {canEdit && <Space direction="vertical" className="w-full">
        <Input.Search aria-label="搜索批量发放账号" placeholder="输入用户名或账号 ID 搜索" maxLength={100}
          value={keyword} onChange={event => setKeyword(event.target.value)} onSearch={search} loading={searching} enterButton="搜索" />
        {searchError && <Alert type="error" showIcon title={searchError} />}
        <Select<string[]> aria-label="批量发放接收账号" mode="multiple" className="w-full" placeholder="从搜索结果选择账号"
          value={recipients.map(account => account.id)} maxCount={MAX_ACCOUNTS} notFoundContent="没有可选账号，请先搜索"
          options={options.map(account => ({ value: account.id, label: label(account) }))}
          onChange={ids => setRecipients(options.filter(account => ids.includes(account.id)))} />
        <Typography.Text type="secondary">已选择 {recipients.length} / {MAX_ACCOUNTS} 个账号</Typography.Text>
        <Space wrap>
          <InputNumber aria-label="每个账号发放积分" placeholder="每账号积分" min={1} max={MAX_POINTS} precision={0}
            value={points} onChange={setPoints} />
          <Input aria-label="批量发放原因" placeholder="发放原因" maxLength={200} value={reason} onChange={event => setReason(event.target.value)} />
          <Button type="primary" disabled={!canReview} onClick={() => {
            if (points !== null && canReview) setReview({ draft: { recipients, points, reason: reason.trim() } });
          }}>核对批次</Button>
        </Space>
      </Space>}
      <Modal title={review?.batchId ? '核对原批次' : '核对批量发放'} open={!!review}
        onCancel={() => setReview(undefined)} onOk={() => void submitReviewed()}
        okText={review?.batchId ? '使用原批次重试' : '确认发放'} cancelText="返回"
        confirmLoading={submitting} okButtonProps={{ disabled: !!storageError }}>
        {review && <>
          {review.batchId && <Typography.Paragraph type="secondary">批次 {review.batchId}</Typography.Paragraph>}
          <Typography.Paragraph strong>
            {review.draft.recipients.length} 个账号，每个 {review.draft.points} 点，合计 {review.draft.points * review.draft.recipients.length} 点
          </Typography.Paragraph>
          <Typography.Paragraph className="break-all">原因：{review.draft.reason}</Typography.Paragraph>
          <ol className="max-h-56 list-decimal overflow-y-auto pl-6">
            {review.draft.recipients.map(account => <li key={account.id} className="break-all">{label(account)}</li>)}
          </ol>
        </>}
      </Modal>
    </Card>
  );
}
