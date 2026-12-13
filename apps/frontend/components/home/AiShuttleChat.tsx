'use client';

import Image from 'next/image';
import { FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { hasFeature } from '@/lib/admin-permissions';
import { AiConversationList, conversationLabel, isConversationId, type AiConversation } from './AiConversationList';
import { AiRequestHistory } from './AiRequestHistory';
import { AiProgressCard } from './AiProgressCard';
import { AiPhotoAccessPanel, type PhotoAccessTarget } from './AiPhotoAccessPanel';
import { AiPointPurchasePanel, readPurchaseIntent, type PointCatalog } from './AiPointPurchasePanel';
import { ChatDelivery, isChatResult, readChatDelivery, recoverChatRequest, resumeChatDelivery, type ChatResult } from './ai-request-recovery';
import {
  CloseOutlined,
  MessageOutlined,
  HistoryOutlined,
  PauseOutlined,
  SendOutlined,
  UserOutlined,
} from '@ant-design/icons';

type ChatMessage = {
  role: 'user' | 'assistant';
  content: string;
  requestId?: string;
  progressSummary?: unknown;
  source?: { title: string; detail: string; snapshotAt: string };
  report?: { filename: string; markdown: string; snapshotAt: string };
  createdTournament?: { tournamentId: string; name: string; startDate: string; endDate: string; dailyStartTime: string; dailyEndTime: string; status: string; isPublished: boolean; reviewUrl: string };
};

type AssistantMode = 'CHAT' | 'EVENT_AGENT';
type PublicAiSettings = {
  enabled: boolean;
  welcomeMessage: string;
  tournamentCreationEnabled?: boolean;
  billedChatEnabled?: boolean;
  billedEventEnabled?: boolean;
};

type EventOption = { id: string; name: string; startDate: string };
type NavigationEntry = { code: string; label: string };
type PaidRequest = { messageId: string; status: 'PENDING' | 'REVIEW' };

function readStoredValue(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

function storeValue(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* Storage is optional. */ }
}

function withConversation(route: string, conversationId: string | null) {
  if (!conversationId) return route;
  return `${route}${route.includes('?') ? '&' : '?'}${new URLSearchParams({ conversationId })}`;
}

function isNavigationEntry(value: unknown): value is NavigationEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<NavigationEntry>;
  return typeof entry.code === 'string' && /^[A-Z_]{1,64}$/.test(entry.code) && typeof entry.label === 'string';
}

const CHAT_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readReport(result: ChatResult): ChatMessage['report'] {
  const report = result.status === 'SETTLED' ? result.report : undefined;
  if (report && typeof report.markdown === 'string' && typeof report.filename === 'string'
    && report.filename.endsWith('.md') && typeof report.snapshotAt === 'string' && Number.isFinite(Date.parse(report.snapshotAt))) {
    return report;
  }
}

function chatResultText(result: ChatResult) {
  if (result.status === 'SETTLED' && typeof result.text === 'string' && result.text) return result.text;
  if (result.paymentStatus === 'REVIEW') return '付费点数核销需要人工复核，请保留原请求。';
  if (result.paymentStatus === 'PENDING') return '付费点数待核销，请查询原请求。';
  if (result.status === 'RELEASED') return result.pointSource === 'PAID' ? '本轮未完成，未核销付费点数。' : '本轮未完成，积分已退回。';
  return '原请求尚未完成，请稍后查询。';
}

const API_BASE = process.env.NEXT_PUBLIC_API_URL;
const CREATE_REQUEST = /^(?:(?:请|帮我|麻烦你|我要|我想|现在|直接)\s*)*(?:新建|创建|建|办).{0,60}(?:赛事|比赛|杯赛|邀请赛|公开赛|锦标赛)/u;
const CONSULT_OR_QUOTE = /^(?:怎么|怎样|如何|示例|例如|公告|引用|转发|如果|假如)|[?？]|(?:怎么|怎样|如何|示例|举例|样例|演示|不要|别|不必|不创建|不新建|只想了解)/u;
const resultDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const CREATED_STATUS: Record<string, string> = { PENDING: '待审核', APPROVED: '已审核', REJECTED: '已驳回' };

type CreatedTournament = NonNullable<ChatMessage['createdTournament']>;
function isCreatedTournament(value: Partial<CreatedTournament>): value is CreatedTournament {
  return typeof value.tournamentId === 'string' && Boolean(value.tournamentId)
    && value.reviewUrl === `/nicaiyixiahh/tournaments?edit=${encodeURIComponent(value.tournamentId)}`
    && typeof value.name === 'string' && typeof value.startDate === 'string' && Number.isFinite(Date.parse(value.startDate))
    && typeof value.endDate === 'string' && Number.isFinite(Date.parse(value.endDate))
    && typeof value.dailyStartTime === 'string' && typeof value.dailyEndTime === 'string'
    && typeof value.status === 'string' && Object.hasOwn(CREATED_STATUS, value.status) && typeof value.isPublished === 'boolean';
}
const FALLBACK_WELCOME = '你好！我是羽动云赛的 AI 小助手，有什么关于赛事的问题可以问我哦。';

async function readApiError(response: Response) {
  const payload = await response.json().catch(() => null);
  const message = payload?.message;
  if (Array.isArray(message)) return message.join('；');
  if (typeof message === 'string') return message;
  return response.statusText || '请求失败';
}

type AiShuttleChatProps = { token?: string; adminMode?: boolean; currentPageTournamentId?: string | null };

export function AiShuttleChat({ token: providedToken, adminMode = false, currentPageTournamentId = null }: AiShuttleChatProps = {}) {
  const { data: session } = useSession();
  const token = providedToken ?? (session?.user?.accessToken as string | undefined);
  const router = useRouter();
  const role = session?.user?.role as string | undefined;
  const permissions = session?.user?.permissions as string[] | undefined;
  const [mode, setMode] = useState<AssistantMode>('CHAT');
  const [shortcutSnapshot, setShortcutSnapshot] = useState<{ scope: string; items: NavigationEntry[] }>();
  const [suggestedShortcut, setSuggestedShortcut] = useState<{ scope: string; item: NavigationEntry }>();
  const [open, setOpen] = useState(false);
  const [settingsSnapshot, setSettingsSnapshot] = useState<{ token?: string; settings: PublicAiSettings }>();
  const [messages, setMessages] = useState<ChatMessage[]>([
    { role: 'assistant', content: FALLBACK_WELCOME },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const settings = settingsSnapshot && settingsSnapshot.token === token ? settingsSnapshot.settings : undefined;
  const settingsLoaded = !!settings;
  const enabled = settings?.enabled ?? true;
  const creationEnabled = settings?.tournamentCreationEnabled === true;
  const billedChatEnabled = settings?.billedChatEnabled === true;
  const billedEventEnabled = settings?.billedEventEnabled === true;
  const welcome = settings?.welcomeMessage || FALLBACK_WELCOME;
  const [threadState, setThreadState] = useState<{ scope: string; errorStatus?: number } | null>(null);
  const [eventOptions, setEventOptions] = useState<EventOption[]>([]);
  const [eventSearch, setEventSearch] = useState('');
  const [eventLoadError, setEventLoadError] = useState('');
  const [selectedEvent, setSelectedEvent] = useState<(EventOption & { account: string }) | null>(null);
  const [chatControlBusy, setChatControlBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [conversationPanelScope, setConversationPanelScope] = useState<string | null>(null);
  const [conversationSelection, setConversationSelection] = useState<{ key: string; id: string | null; item?: AiConversation }>();
  const [photoPanel, setPhotoPanel] = useState<{ token: string; target: PhotoAccessTarget | null } | null>(null);
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  const [catalogSnapshot, setCatalogSnapshot] = useState<{ token: string; accountId: string; catalog: PointCatalog } | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [purchaseIntentAccount, setPurchaseIntentAccount] = useState<string | null>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const conversationButton = useRef<HTMLButtonElement>(null);
  const activeChatId = useRef<string | null>(null);
  const chatControlRef = useRef<AbortController | null>(null);
  const navigationRef = useRef<AbortController | null>(null);
  const [creationKey, setCreationKey] = useState<string | null>(null);
  const [draftMessages, setDraftMessages] = useState<ChatMessage[]>([]);
  const [showCreation, setShowCreation] = useState(false);
  const accountId = session?.user?.id;
  const catalog = catalogSnapshot?.token === token && catalogSnapshot?.accountId === accountId ? catalogSnapshot?.catalog ?? null : null;
  const selectedTournamentId = selectedEvent?.account === accountId ? selectedEvent?.id : undefined;
  const eventMode = billedEventEnabled && mode === 'EVENT_AGENT';
  const isBilledChat = billedChatEnabled && mode === 'CHAT';
  const preferencesKey = accountId && adminMode ? `ai-assistant-preferences:${accountId}` : null;
  const selectionKey = accountId && (isBilledChat || (eventMode && selectedTournamentId))
    ? `ai-conversation:${accountId}:${eventMode ? `event:${selectedTournamentId}` : 'chat'}` : null;
  const currentSelection = conversationSelection && conversationSelection.key === selectionKey ? conversationSelection : undefined;
  const selectionReady = !selectionKey || !!currentSelection;
  const conversationId = currentSelection?.id ?? null;
  const conversationScope = JSON.stringify([accountId, token, mode, eventMode ? selectedTournamentId : null, conversationId]);
  const panelScope = JSON.stringify([selectionKey, token]);
  const conversationPanelOpen = conversationPanelScope === panelScope;
  const committedScope = useRef(conversationScope);

  useEffect(() => {
    if (!selectionKey) return;
    const stored = readStoredValue(selectionKey);
    setConversationSelection(current => current?.key === selectionKey ? current
      : { key: selectionKey, id: isConversationId(stored) ? stored : null });
  }, [selectionKey]);

  const selectConversation = useCallback((id: string | null, item?: AiConversation) => {
    if (!selectionKey) return;
    storeValue(selectionKey, id);
    setConversationSelection({ key: selectionKey, id, item });
  }, [selectionKey]);

  function selectEvent(event: EventOption | null) {
    if (!accountId) return;
    const next = event && { ...event, account: accountId };
    setSelectedEvent(next);
    if (preferencesKey) storeValue(`${preferencesKey}:event`, next ? JSON.stringify(next) : null);
  }

  const changeMode = useCallback((next: AssistantMode) => {
    setMode(next);
    if (preferencesKey) storeValue(`${preferencesKey}:mode`, next);
  }, [preferencesKey]);
  const [confirmedPageScope, setConfirmedPageScope] = useState<string | null>(null);
  const [contextOptions, setContextOptions] = useState<{ scope: string; options: EventOption[] }>();
  const pageScope = JSON.stringify([accountId, token, selectedTournamentId, currentPageTournamentId]);
  const contextBlocked = !!(adminMode && eventMode && currentPageTournamentId
    && selectedTournamentId !== currentPageTournamentId && confirmedPageScope !== pageScope);
  const contextBusy = loading || chatControlBusy;
  const requestRoute = eventMode ? 'event-requests' : 'chat-requests';
  const authorizedContextOptions = contextOptions?.scope === pageScope ? contextOptions.options : undefined;
  const [contextRetry, setContextRetry] = useState(0);

  useEffect(() => {
    setConfirmedPageScope(null);
    setContextOptions(undefined);
    setPhotoPanel(null);
    setHistoryOpen(false);
    setSuggestedShortcut(undefined);
  }, [currentPageTournamentId, accountId, token]);

  useEffect(() => {
    if (!contextBlocked || !open || !token || !API_BASE) return;
    const controller = new AbortController();
    const ids = [...new Set([selectedTournamentId, currentPageTournamentId])].filter((id): id is string => !!id);
    void Promise.allSettled(ids.map(async id => {
      const response = await fetch(`${API_BASE}/ai-chat/event-context/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error('赛事不可访问');
      const event: EventOption = await response.json();
      if (event.id !== id || typeof event.name !== 'string') throw new Error('赛事不可访问');
      return event;
    })).then(results => {
      if (!controller.signal.aborted) {
        setContextOptions({ scope: pageScope, options: results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []) });
      }
    });
    return () => controller.abort();
  }, [contextBlocked, open, token, selectedTournamentId, currentPageTournamentId, pageScope, contextRetry]);
  const legacyRequestStorageKey = accountId ? (eventMode
    ? selectedTournamentId ? `ai-event-request:${accountId}:${selectedTournamentId}` : null
    : `ai-chat-request:${accountId}`) : null;
  const chatStorageKey = legacyRequestStorageKey && selectionReady
    ? conversationId ? `${legacyRequestStorageKey}:${conversationId}` : legacyRequestStorageKey : null;
  const draftStorageKey = accountId && adminMode ? `ai-tournament-draft:${accountId}` : null;
  const canCreate = Boolean(adminMode && token && draftStorageKey && creationEnabled && (role === 'ROOT' || (role === 'ADMIN' && hasFeature(role, permissions, 'TOURNAMENTS'))));
  const rememberCreation = useCallback((key: string | null) => {
    setCreationKey(key);
    if (!draftStorageKey) return;
    try {
      if (key) sessionStorage.setItem(draftStorageKey, key);
      else sessionStorage.removeItem(draftStorageKey);
    } catch { /* Storage can be unavailable. */ }
  }, [draftStorageKey]);
  const [reportFeedback, setReportFeedback] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const dragOrigin = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [launcherPosition, setLauncherPosition] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('ai-shuttle-position');
      if (saved) {
        const parsed = JSON.parse(saved) as { left?: number; top?: number };
        if (Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
          setLauncherPosition({ left: parsed.left!, top: parsed.top! });
        }
      }
    } catch {
      // Ignore unavailable storage and use the default position.
    }
  }, []);

  useEffect(() => {
    if (!launcherPosition) return;
    const clamp = () => {
      const left = Math.min(Math.max(8, launcherPosition.left), window.innerWidth - 80);
      const top = Math.min(Math.max(8, launcherPosition.top), window.innerHeight - 80);
      if (left !== launcherPosition.left || top !== launcherPosition.top) {
        setLauncherPosition({ left, top });
      }
    };
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, [launcherPosition]);

  const startDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const rect = event.currentTarget.getBoundingClientRect();
    dragOrigin.current = {
      x: event.clientX,
      y: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: React.PointerEvent<HTMLElement>) => {
    const origin = dragOrigin.current;
    if (!origin) return;
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (Math.abs(dx) + Math.abs(dy) > 5) origin.moved = true;
    if (!origin.moved) return;
    const left = Math.min(Math.max(8, origin.left + dx), window.innerWidth - 80);
    const top = Math.min(Math.max(8, origin.top + dy), window.innerHeight - 80);
    setLauncherPosition({ left, top });
  };

  const endDrag = () => {
    if (!dragOrigin.current) return;
    suppressClick.current = dragOrigin.current.moved;
    if (dragOrigin.current.moved && launcherPosition) {
      window.localStorage.setItem('ai-shuttle-position', JSON.stringify(launcherPosition));
    }
    dragOrigin.current = null;
  };


  useEffect(() => {
    if (!API_BASE) return;

    let cancelled = false;
    fetch(`${API_BASE}/ai-chat/settings`, { cache: 'no-store', headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readApiError(response));
        return response.json() as Promise<PublicAiSettings>;
      })
      .then((settings) => {
        if (!cancelled) setSettingsSnapshot({ token, settings });
      })
      .catch(() => {
        if (!cancelled) setSettingsSnapshot({ token, settings: { enabled: false, welcomeMessage: FALLBACK_WELCOME } });
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  // Auto-scroll on new content
  useEffect(() => {
    if (!open) return;
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: 'smooth',
    });
  }, [messages, open, loading]);

  const [quoteSnapshot, setPointQuote] = useState<{ scope: string; route: string; revision: number; enabled: boolean; available: number; paidAvailable?: number | null; paidChatEnabled?: boolean; hasPendingPaidChat?: boolean; pendingPaidChat?: PaidRequest | null; quote: { points: number; version: string } | null } | null>(null);
  const [quoteRefresh, setQuoteRefresh] = useState(0);
  const inputText = input.trim();
  const isCreationTurn = canCreate && mode === 'EVENT_AGENT' && (!!creationKey || (CREATE_REQUEST.test(inputText) && !CONSULT_OR_QUOTE.test(inputText)));
  const viewingCreation = mode === 'EVENT_AGENT' && (showCreation || !!creationKey);
  const isPhotoQuestion = eventMode && !isCreationTurn && /^(?:请问)?(?:这场(?:比赛|赛事)的?)?图片管理(?:开通了吗|开通状态|授权状态)[？?。]?$/u.test(inputText);
  const isNavigationCommand = adminMode && eventMode && !creationKey && /^(?:请|帮我|请帮我)?(?:打开|进入|前往)/u.test(inputText);
  const isEventQuery = eventMode && !isCreationTurn && !isPhotoQuestion && !isNavigationCommand;
  const navigationScope = JSON.stringify([pageScope, conversationScope]);
  const shortcuts = shortcutSnapshot?.scope === navigationScope ? shortcutSnapshot.items : [];
  const suggested = suggestedShortcut?.scope === navigationScope ? suggestedShortcut.item : undefined;

  useEffect(() => {
    if (!adminMode || !eventMode || !open || !token || !API_BASE || contextBlocked) return;
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (selectedTournamentId) query.set('tournamentId', selectedTournamentId);
    fetch(`${API_BASE}/ai-chat/navigation?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('快捷入口暂不可用');
      const data: unknown = await response.json();
      if (!controller.signal.aborted && Array.isArray(data)) {
        setShortcutSnapshot({ scope: navigationScope, items: data.filter(isNavigationEntry) });
      }
    }).catch(() => { if (!controller.signal.aborted) setShortcutSnapshot(undefined); });
    return () => controller.abort();
  }, [adminMode, eventMode, open, token, selectedTournamentId, navigationScope, contextBlocked]);

  const resolveShortcut = useCallback(async (selector: { code: string } | { command: string }) => {
    if (!token || !API_BASE || !eventMode || contextBlocked || creationKey || abortRef.current || chatControlRef.current) return;
    const controller = new AbortController();
    navigationRef.current = controller;
    chatControlRef.current = controller;
    setChatControlBusy(true);
    setReportFeedback('');
    setSuggestedShortcut(undefined);
    try {
      const navigationUrl = `${API_BASE}/ai-chat/navigation`;
      const query = new URLSearchParams();
      if (selectedTournamentId) query.set('tournamentId', selectedTournamentId);
      if ('code' in selector) query.set('code', selector.code);
      const headers = { Authorization: `Bearer ${token}` };
      const response = await fetch('command' in selector ? `${navigationUrl}/command` : `${navigationUrl}?${query}`, {
        cache: 'no-store', signal: controller.signal,
        ...('command' in selector ? {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: selector.command, tournamentId: selectedTournamentId }),
        } : { headers }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const data: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (!isNavigationEntry(data)) throw new Error('快捷入口暂不可用');
      if ('command' in selector) {
        setSuggestedShortcut({ scope: navigationScope, item: { code: data.code, label: data.label } });
        return;
      }
      if (data.code !== selector.code || !('href' in data) || typeof data.href !== 'string'
        || !/^\/nicaiyixiahh\/[a-z0-9-]+(?:\/[a-z0-9-]+)?(?:\?(?:create=1|tournamentId=[a-z0-9_-]+))?$/i.test(data.href)) {
        throw new Error('后台入口地址无效');
      }
      setSuggestedShortcut(undefined);
      setOpen(false);
      router.push(data.href);
    } catch (error) {
      if (!controller.signal.aborted) setReportFeedback(error instanceof Error ? error.message : '快捷入口暂不可用');
    } finally {
      if (navigationRef.current === controller) navigationRef.current = null;
      if (chatControlRef.current === controller) {
        chatControlRef.current = null;
        setChatControlBusy(false);
      }
    }
  }, [token, eventMode, selectedTournamentId, navigationScope, router, creationKey, contextBlocked]);

  useEffect(() => () => navigationRef.current?.abort(), [navigationScope, eventMode, open]);

  useEffect(() => {
    if (!contextBlocked) return;
    // Keep the old request ID so its result can be read in the original event.
    if (!creationKey && activeChatId.current) {
      abortRef.current?.abort();
      abortRef.current = null;
      activeChatId.current = null;
      setLoading(false);
    }
    chatControlRef.current?.abort();
    chatControlRef.current = null;
    setChatControlBusy(false);
  }, [contextBlocked, pageScope, creationKey]);
  useLayoutEffect(() => {
    if (committedScope.current === conversationScope) return;
    committedScope.current = conversationScope;
    abortRef.current?.abort();
    abortRef.current = null;
    activeChatId.current = null;
    chatControlRef.current?.abort();
    chatControlRef.current = null;
    setLoading(false);
    setChatControlBusy(false);
    setThreadState(null);
    setHistoryOpen(false);
    setPhotoPanel(null);
    setMessages([{ role: 'assistant', content: welcome }]);
    setReportFeedback('');
    setQuoteRefresh(value => value + 1);
  }, [conversationScope, welcome]);

  const threadRoute = isBilledChat ? 'chat-thread' : eventMode && !contextBlocked && selectedTournamentId
    ? `event-thread/${encodeURIComponent(selectedTournamentId)}` : null;
  const threadReady = threadState?.scope === conversationScope && threadState.errorStatus === undefined;
  useEffect(() => {
    if (!API_BASE || !token || !open || !threadRoute || !selectionReady || loading || chatControlBusy
      || threadState?.scope === conversationScope || abortRef.current || chatControlRef.current || viewingCreation) return;
    const request = new AbortController();
    let errorStatus = 500;
    fetch(`${API_BASE}/ai-chat/${withConversation(threadRoute, conversationId)}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request.signal,
    }).then(async response => {
      if (!response.ok) {
        errorStatus = response.status;
        throw new Error(await readApiError(response));
      }
      return response.json() as Promise<{ messageId: string; question: string | null; text: string; report?: ChatMessage['report']; progressSummary?: unknown }[]>;
    }).then(turns => {
      if (request.signal.aborted || committedScope.current !== conversationScope || abortRef.current || chatControlRef.current) return;
      const restored: ChatMessage[] = [];
      for (const { messageId, question, text, report, progressSummary } of turns) {
        if (question) restored.push({ role: 'user', content: question, requestId: messageId });
        restored.push({ role: 'assistant', content: text, requestId: messageId,
          report: readReport({ messageId, status: 'SETTLED', charged: 0, text, report }),
          progressSummary,
        });
      }
      setMessages(restored.length ? restored : [{ role: 'assistant', content: welcome }]);
      setThreadState({ scope: conversationScope });
    }).catch(() => {
      if (request.signal.aborted || committedScope.current !== conversationScope) return;
      if (conversationId && errorStatus === 404) {
        selectConversation(null);
        return;
      }
      setThreadState({ scope: conversationScope, errorStatus });
    });
    return () => request.abort();
  }, [threadRoute, open, token, threadState, loading, chatControlBusy, viewingCreation, selectionReady, conversationId, conversationScope, selectConversation, welcome]);

  useEffect(() => {
    if (!open || !threadRoute) setThreadState(null);
  }, [open, threadRoute]);

  const waitingForThread = !!threadRoute && !threadReady && !isCreationTurn && !viewingCreation;
  const isProgress = isEventQuery && /^(?:请|帮我)?(?:查看|查询|分析|生成)?\s*(?:(?:今天|今日|当前|实时|\d{4}-\d{2}-\d{2})\s*)?(?:(?:男单|女单|男双|女双|混双)\s*)?(?:赛事|比赛)?进度(?:分析|怎么样|如何)?[。！？?]?$/u.test(inputText);
  const isDispatch = isEventQuery && /^(?:请)?(?:给出|生成|查看|查询)?(?:今天|今日|当前)?场地调度建议[。！？?]?$/u.test(inputText);
  const isReport = isEventQuery && /^(?:请)?(?:生成|查看)?(?:(?:今日|今天|\d{4}-\d{2}-\d{2})[ ]*赛事报告|实时赛事简报|赛事简报|赛后总结)[。！!]?$/u.test(inputText);
  const quoteRoute = contextBlocked ? null : isCreationTurn ? 'points/tournament-quote' : !selectionReady ? null
    : isBilledChat ? withConversation('chat-quote', conversationId)
      : isEventQuery && selectedTournamentId ? withConversation(
        `event-quote/${encodeURIComponent(selectedTournamentId)}${isReport ? '?feature=REPORT' : isDispatch ? '?feature=SCHEDULING_ADVICE' : isProgress ? '?feature=PROGRESS' : ''}`,
        conversationId,
      ) : null;

  useEffect(() => {
    if (!API_BASE || !token || !open || !eventMode) return;
    const request = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${API_BASE}/ai-chat/event-options?search=${encodeURIComponent(eventSearch.trim())}`, {
          headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request.signal,
        });
        if (!response.ok) throw new Error(await readApiError(response));
        const options: EventOption[] = await response.json();
        if (!request.signal.aborted) { setEventOptions(options); setEventLoadError(''); }
      } catch (error) {
        if (!request.signal.aborted) { setEventOptions([]); setEventLoadError(error instanceof Error ? error.message : '赛事加载失败'); }
      }
    }, 250);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [token, open, eventMode, eventSearch]);
  useEffect(() => {
    if (!API_BASE || !token || !open || !quoteRoute) return;
    const request = new AbortController();
    fetch(`${API_BASE}/ai-chat/${quoteRoute}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error('报价暂不可用');
      const result = await response.json();
      if (!request.signal.aborted && committedScope.current === conversationScope) {
        setPointQuote({ ...result, scope: conversationScope, route: quoteRoute, revision: quoteRefresh });
      }
    }).catch(() => {
      if (!request.signal.aborted && committedScope.current === conversationScope) setPointQuote(null);
    });
    return () => request.abort();
  }, [token, open, quoteRoute, quoteRefresh, conversationScope]);

  const pointQuote = quoteSnapshot?.scope === conversationScope && quoteSnapshot.route === quoteRoute && quoteSnapshot.revision === quoteRefresh ? quoteSnapshot : null;
  const isCancellation = !!creationKey && /^(?:取消(?:建赛|创建)?|停止建赛|不建了|不用建了|不要创建了)[。！!]?$/u.test(inputText);
  const canUseGift = !!pointQuote?.enabled && !!pointQuote.quote && pointQuote.available >= pointQuote.quote.points;
  const supportsPaidPoints = isBilledChat || isEventQuery;
  const pendingPaidChat = supportsPaidPoints ? pointQuote?.pendingPaidChat : null;
  const paidChatBlocked = supportsPaidPoints && (pointQuote?.hasPendingPaidChat === true || !!pendingPaidChat);
  const usePaidPoints = supportsPaidPoints && !canUseGift && !paidChatBlocked && !!pointQuote?.enabled && !!pointQuote.quote
    && pointQuote.paidChatEnabled === true && typeof pointQuote.paidAvailable === 'number' && pointQuote.paidAvailable >= pointQuote.quote.points;
  const canAfford = canUseGift || usePaidPoints;
  const canSend = Boolean(API_BASE && token && settingsLoaded && enabled && inputText && !loading && !chatControlBusy && !contextBlocked
    && (isCreationTurn || isNavigationCommand || (!waitingForThread && selectionReady && (!threadRoute || threadReady)))
    && (!(isEventQuery || isPhotoQuestion) || !!selectedTournamentId)
    && (!(isCreationTurn || isBilledChat || isEventQuery) || (isCreationTurn && isCancellation) || canAfford));

  const readChatRequest = useCallback(async (cancel: boolean) => {
    if (!API_BASE || !token || !chatStorageKey || chatControlBusy || (!cancel && (waitingForThread || contextBlocked))) return;
    const running = abortRef.current;
    if (!cancel && running) return;
    if (cancel && !activeChatId.current) {
      running?.abort();
      abortRef.current = null;
      setLoading(false);
      setQuoteRefresh((n) => n + 1);
      return;
    }
    setChatControlBusy(true);
    const control = new AbortController();
    chatControlRef.current = control;
    try {
      const id = cancel ? activeChatId.current : pendingPaidChat?.messageId ?? readStoredValue(chatStorageKey);
      if (!id || !CHAT_MESSAGE_ID.test(id)) throw new Error('没有可恢复的聊天请求');
      const reconcile = !cancel && pendingPaidChat?.status === 'PENDING' && pendingPaidChat.messageId === id;
      const suffix = cancel ? '/cancel' : reconcile ? '/reconcile' : '';
      const response = await fetch(`${API_BASE}/ai-chat/${requestRoute}/${id}${suffix}`, {
        method: cancel || reconcile ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: control.signal,
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const result: unknown = await response.json();
      if (control.signal.aborted) return;
      if (!isChatResult(result, id)) throw new Error('原请求状态未确认');
      if (cancel && running && abortRef.current === running) {
        running.abort();
        abortRef.current = null;
        activeChatId.current = null;
        setLoading(false);
      }
      setMessages((history) => {
        const answer: ChatMessage = { role: 'assistant', content: chatResultText(result), requestId: id, report: readReport(result),
          progressSummary: result.status === 'SETTLED' ? result.progressSummary : undefined };
        return history.some((item) => item.role === 'assistant' && item.requestId === id)
          ? history.map((item) => item.role === 'assistant' && item.requestId === id ? answer : item) : [...history, answer];
      });
    } catch (error) {
      if (!control.signal.aborted) setReportFeedback(error instanceof Error ? error.message : '原请求状态未确认');
    } finally {
      if (chatControlRef.current === control) {
        chatControlRef.current = null;
        setChatControlBusy(false);
        setQuoteRefresh((n) => n + 1);
      }
    }
  }, [token, chatStorageKey, chatControlBusy, requestRoute, waitingForThread, pendingPaidChat, contextBlocked]);

  const stopGeneration = () => {
    if (activeChatId.current) { void readChatRequest(true); return; }
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setQuoteRefresh((n) => n + 1);
  };

  // Stop reading streams on unmount without cancelling the server-side request.
  useEffect(() => () => {
    abortRef.current?.abort();
    chatControlRef.current?.abort();
  }, []);

  const submit = useCallback(
    async (event?: FormEvent<HTMLFormElement>) => {
      event?.preventDefault();
      if (!canSend || !API_BASE) return;

      const userText = input.trim();
      if (abortRef.current || chatControlRef.current) return;
      if (isNavigationCommand) {
        setInput('');
        await resolveShortcut({ command: userText });
        return;
      }
      if (isPhotoQuestion && token && selectedTournamentId) {
        setPhotoPanel({ token, target: { type: 'TOURNAMENT', id: selectedTournamentId } });
        setInput('');
        return;
      }
      const wantsCreate = mode === 'EVENT_AGENT' && CREATE_REQUEST.test(userText) && !CONSULT_OR_QUOTE.test(userText);
      const key = canCreate && mode === 'EVENT_AGENT'
        ? creationKey ?? (wantsCreate ? crypto.randomUUID() : null)
        : null;
      if (key && key !== creationKey) rememberCreation(key);
      const requestId = isBilledChat || isEventQuery ? crypto.randomUUID() : undefined;
      const userMessage: ChatMessage = { role: 'user', content: userText, requestId };
      const setTurnMessages = key ? setDraftMessages : setMessages;
      const historyMessages = [...(key ? draftMessages : messages), userMessage];
      setShowCreation(!!key);
      setTurnMessages(historyMessages);
      setInput('');
      setLoading(true);

      activeChatId.current = requestId ?? null;
      if (requestId && chatStorageKey) storeValue(chatStorageKey, requestId);
      setTurnMessages((prev) => [...prev, { role: 'assistant', content: '', requestId }]);

      const abortController = new AbortController();
      abortRef.current = abortController;

      const chatHistory = historyMessages
        .filter((m, i) => !(i === 0 && m.role === 'assistant'))
        .slice(-24)
        .map((m) => ({ role: m.role, content: m.content }));

      let rejected = false;
      const updateRequestReply = (content: string, result?: ChatResult) => {
        if (abortRef.current !== abortController || abortController.signal.aborted) return;
        setTurnMessages((previous) => previous.map((message) => message.role === 'assistant' && message.requestId === requestId
          ? { role: 'assistant', requestId, content, report: result && readReport(result),
            progressSummary: result?.status === 'SETTLED' ? result.progressSummary : undefined } : message));
      };
      const delivery = requestId ? new ChatDelivery(requestId, updateRequestReply) : undefined;
      const streamSignal = requestId ? AbortSignal.any([abortController.signal, AbortSignal.timeout(60_000)]) : abortController.signal;
      const showDeliveryResult = () => {
        if (delivery?.result) updateRequestReply(chatResultText(delivery.result), delivery.result);
        else if (delivery?.error) updateRequestReply(delivery.error);
        return Boolean(delivery?.result || delivery?.error || delivery?.pendingPayment);
      };
      try {
        const response = await fetch(`${API_BASE}/ai-chat/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ messages: key || requestId ? [{ role: 'user', content: userText }] : chatHistory, mode, ...(key ? {
            createTournamentIntent: true, tournamentCreationKey: key, clientMessageId: crypto.randomUUID(),
            priceVersion: pointQuote?.quote?.version,
          } : requestId ? { clientMessageId: requestId, priceVersion: pointQuote?.quote?.version,
            ...(isEventQuery ? { tournamentId: selectedTournamentId } : {}),
            ...(conversationId ? { conversationId } : {}),
            ...(usePaidPoints ? { pointSource: 'PAID' } : {}),
          } : {}) }),
          signal: streamSignal,
        });

        if (!response.ok) {
          rejected = response.status < 500 && response.status !== 408;
          throw new Error(await readApiError(response));
        }

        if (delivery) {
          await readChatDelivery(response, delivery, streamSignal);
          if (abortRef.current !== abortController || abortController.signal.aborted) return;
          if (showDeliveryResult()) return;
          throw new Error('连接已断开');
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error('No response body');

        const decoder = new TextDecoder();
        let buffer = '';
        let contentText = '';
        let sourceInfo: ChatMessage['source'];
        let createdTournament: CreatedTournament | undefined;
        let reportInfo: ChatMessage['report'];

        while (true) {
          const { done, value } = await reader.read();
          if (abortRef.current !== abortController || abortController.signal.aborted) return;
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6).trim();
            if (data === '[DONE]') continue;

            try {
              const parsed = JSON.parse(data);
              if (parsed.type === 'report' && typeof parsed.markdown === 'string' && typeof parsed.filename === 'string') {
                reportInfo = { filename: parsed.filename, markdown: parsed.markdown, snapshotAt: parsed.snapshotAt };
              } else if (parsed.type === 'replace') {
                contentText = parsed.text ?? '';
              } else if (key && parsed.type === 'tournament_created' && isCreatedTournament(parsed)) {
                createdTournament = parsed;
                contentText = '赛事已创建';
                setCreationKey(null);
              } else if (key && parsed.type === 'tournament_cancelled') {
                contentText = '已取消建赛，未创建赛事';
                rememberCreation(null);
              } else if (parsed.type === 'source' && parsed.title && parsed.detail && parsed.snapshotAt) {
                sourceInfo = { title: parsed.title, detail: parsed.detail, snapshotAt: parsed.snapshotAt };
              } else if (parsed.type === 'content' && parsed.text) {
                contentText += parsed.text;
              } else if (parsed.type === 'error' && parsed.text) {
                contentText = parsed.text;
              }
            } catch {
              // skip non-JSON
            }

            // Update the assistant message in place
            setTurnMessages((prev) => {
              const next = [...prev];
              const idx = next.length - 1;
              if (next[idx]?.role === 'assistant') {
                next[idx] = {
                  role: 'assistant',
                  content: contentText,
                  requestId,
                  ...(sourceInfo ? { source: sourceInfo } : {}),
                  ...(createdTournament ? { createdTournament } : {}),
                  ...(reportInfo ? { report: reportInfo } : {}),
                };
              }
              return next;
            });
          }
        }
      } catch (error) {
        const stillCurrent = () => abortRef.current === abortController && !abortController.signal.aborted;
        if (!stillCurrent()) return;
        if (requestId && delivery && token && !rejected) {
          if (showDeliveryResult()) return;
          const url = `${API_BASE}/ai-chat/${requestRoute}/${encodeURIComponent(requestId)}`;
          const resumed = await resumeChatDelivery(url, token, delivery, abortController.signal).catch(() => 'unavailable');
          if (!stillCurrent()) return;
          if (resumed === 'forbidden') {
            updateRequestReply('当前账号已无法读取原请求。');
            return;
          }
          if (showDeliveryResult()) return;
          updateRequestReply('连接中断，正在查询原请求…');
          const recovered = await recoverChatRequest(url, token, requestId, abortController.signal).catch(() => null);
          if (!stillCurrent()) return;
          if (recovered) updateRequestReply(chatResultText(recovered), recovered);
          else updateRequestReply('暂未确认原请求结果，请稍后点击「查询原请求」。');
          return;
        }
        const errorMsg = error instanceof Error ? error.message : 'AI 服务连接异常，请稍后再试。';
        setTurnMessages((prev) => {
          const next = [...prev];
          const idx = next.length - 1;
          if (next[idx]?.role === 'assistant') {
            next[idx] = { role: 'assistant', content: errorMsg, requestId };
          }
          return next;
        });
      } finally {
        if (abortRef.current === abortController) {
          abortRef.current = null;
          activeChatId.current = null;
          if (key || requestId) setQuoteRefresh((value) => value + 1);
          setLoading(false);
        }
      }
    },
    [canSend, canCreate, creationKey, input, messages, draftMessages, token, mode, pointQuote, rememberCreation, isBilledChat, isEventQuery, selectedTournamentId, conversationId, chatStorageKey, requestRoute, usePaidPoints, isPhotoQuestion, isNavigationCommand, resolveShortcut],
  );

  useLayoutEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    chatControlRef.current?.abort();
    chatControlRef.current = null;
    activeChatId.current = null;
    setChatControlBusy(false);
    setHistoryOpen(false);
    setPhotoPanel(null);
    setPurchaseOpen(false);
    setReportFeedback('');
    let rememberedEvent: (EventOption & { account: string }) | null = null;
    if (preferencesKey) {
      try {
        const saved = JSON.parse(readStoredValue(`${preferencesKey}:event`) ?? 'null');
        if (saved?.account === accountId && typeof saved.id === 'string' && typeof saved.name === 'string'
          && typeof saved.startDate === 'string') rememberedEvent = saved;
      } catch { /* Ignore invalid storage. */ }
    }
    setSelectedEvent(rememberedEvent);
    setEventOptions([]);
    setEventSearch('');
    setEventLoadError('');
    setCreationKey(null);
    setDraftMessages([]);
    setShowCreation(false);
    setLoading(false);
    setInput('');
    const savedMode = preferencesKey ? readStoredValue(`${preferencesKey}:mode`) : null;
    setMode(savedMode === 'EVENT_AGENT' ? 'EVENT_AGENT' : 'CHAT');
    setMessages([{ role: 'assistant', content: FALLBACK_WELCOME }]);
    setConversationPanelScope(null);
  }, [accountId, preferencesKey]);

  const recoverCreation = useCallback(async () => {
    if (!canCreate || !draftStorageKey || !token || !API_BASE || abortRef.current || chatControlRef.current) return;
    const request = new AbortController();
    abortRef.current = request;
    setLoading(true);
    try {
      const key = readStoredValue(draftStorageKey);
      if (!key) throw new Error('没有可恢复的建赛记录');
      const response = await fetch(`${API_BASE}/ai-chat/tournament-drafts/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request.signal,
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const result = await response.json();
      if (request.signal.aborted) return;
      setShowCreation(true);
      if (result.kind === 'created' && isCreatedTournament(result)) {
        setCreationKey(null);
        setDraftMessages((history) => history.some((m) => m.createdTournament?.tournamentId === result.tournamentId)
          ? history : [...history, { role: 'assistant', content: '已恢复原建赛结果', createdTournament: result }]);
      } else if (result.kind === 'collecting') {
        setCreationKey(key);
        setDraftMessages((history) => [...history, { role: 'assistant', content: '已恢复建赛草稿，请继续补充资料，或输入「取消建赛」。' }]);
      } else if (result.kind === 'cancelled') {
        rememberCreation(null);
        setDraftMessages((history) => [...history, { role: 'assistant', content: '这次建赛已取消' }]);
      } else {
        throw new Error('建赛状态暂未确认');
      }
    } catch (error) {
      if (!request.signal.aborted) setReportFeedback(error instanceof Error ? error.message : '建赛状态查询失败');
    } finally {
      if (abortRef.current === request) { abortRef.current = null; setLoading(false); }
    }
  }, [canCreate, draftStorageKey, token, rememberCreation]);

  async function copyReport(markdown: string) {
    try {
      await navigator.clipboard.writeText(markdown);
      if (committedScope.current === conversationScope) setReportFeedback('报告 Markdown 已复制');
    } catch {
      if (committedScope.current === conversationScope) setReportFeedback('剪贴板写入失败，请下载 Markdown 文件');
    }
  }

  function downloadReport(report: NonNullable<ChatMessage['report']>) {
    const url = URL.createObjectURL(new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = report.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setReportFeedback('报告下载已发起');
  }

  const disabledText = !API_BASE
    ? 'AI 服务地址未配置。'
    : settingsLoaded
      ? 'AI 助手暂未开放。'
      : 'AI 助手加载中。';

  useEffect(() => {
    if (!open || !API_BASE || !token || !accountId || !billedChatEnabled) return;
    setPurchaseIntentAccount(readPurchaseIntent(accountId) ? accountId : null);
    const request = new AbortController();
    fetch(`${API_BASE}/ai-chat/points/point-packages`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('购点套餐暂不可用');
      return response.json() as Promise<PointCatalog>;
    }).then(result => {
      if (!request.signal.aborted && Array.isArray(result.packages)) {
        setCatalogSnapshot({ token, accountId, catalog: result });
      }
    }).catch(() => {
      if (!request.signal.aborted) setCatalogSnapshot(null);
    });
    return () => request.abort();
  }, [open, token, accountId, billedChatEnabled, catalogRevision]);

  const canViewPurchase = Boolean(accountId && token && API_BASE && (catalog?.purchaseEnabled || purchaseIntentAccount === accountId));
  const canManageConversations = Boolean(API_BASE && token && selectionKey && selectionReady && !contextBlocked && !viewingCreation);
  const selectedConversationLabel = currentSelection?.item ? conversationLabel(currentSelection.item)
    : conversationId ? `会话 · ${conversationId.slice(0, 4)}` : '默认会话';
  const closeConversationPanel = () => {
    setConversationPanelScope(null);
    window.requestAnimationFrame(() => conversationButton.current?.focus());
  };
  const switchConversation = (id: string | null, item?: AiConversation) => {
    if (id !== conversationId) setInput('');
    selectConversation(id, item);
  };
  const displayedMessages: ChatMessage[] = viewingCreation ? draftMessages : waitingForThread ? []
    : messages.length === 1 && messages[0]?.content === FALLBACK_WELCOME ? [{ role: 'assistant', content: welcome }] : messages;
  if (adminMode && !token) return null;

  return (
    <>
      {open ? (
        <section className="ai-chat-window fixed bottom-24 right-3 z-[70] flex h-[min(620px,calc(100vh-132px))] w-[calc(100vw-24px)] max-w-[380px] flex-col overflow-hidden rounded-2xl border border-cyan-100/40 bg-white text-slate-900 shadow-[0_26px_70px_rgba(2,8,23,0.38)] md:right-24 md:top-[calc(50%-310px)] md:bottom-auto">
          {/* Header */}
          <header className="flex h-14 shrink-0 items-center justify-between gap-3 bg-gradient-to-r from-[#0c4da2] via-[#147bd1] to-[#f59e0b] px-4 text-white">
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/16 ring-1 ring-white/28">
                <Image
                  src="/generated/logo-badminton.svg"
                  alt=""
                  width={54}
                  height={38}
                  className="h-7 w-10 object-contain"
                />
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-black">羽毛球 AI</h2>
                <p className="truncate text-[11px] font-semibold text-white/78">
                  {loading ? '正在回复...' : enabled ? '在线' : '未开放'}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {canViewPurchase && !purchaseOpen && !historyOpen && !conversationPanelOpen ? (
                <button type="button" disabled={loading || chatControlBusy}
                  onClick={() => setPurchaseOpen(true)} className="rounded-md px-2 py-1 text-xs text-white hover:bg-white/16 disabled:opacity-50">
                  {catalog?.purchaseEnabled ? '购买点数' : '购点订单'}
                </button>
              ) : null}
              {canManageConversations && !historyOpen && !purchaseOpen && !conversationPanelOpen ? (
                <button ref={historyButton} type="button" title="请求历史" aria-label="请求历史"
                  disabled={loading || chatControlBusy} onClick={() => { setReportFeedback(''); setHistoryOpen(true); }}
                  className="grid h-8 w-8 place-items-center rounded-full text-white hover:bg-white/16 disabled:opacity-50"><HistoryOutlined /></button>
              ) : null}
            <button
              type="button"
              title="关闭"
              aria-label="关闭 AI 聊天"
              onClick={() => { navigationRef.current?.abort(); setHistoryOpen(false); setConversationPanelScope(null); setPurchaseOpen(false); setPhotoPanel(null); setOpen(false); }}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-white/86 transition hover:bg-white/16 hover:text-white"
            >
              <CloseOutlined style={{ fontSize: 14 }} />
            </button>
            </div>
          </header>

          {contextBlocked ? (
            <section aria-label="确认查询赛事" className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-sm">
              <h3 className="font-semibold">请选择要查询的赛事</h3>
              <p className="text-slate-600">当前页面的赛事与悬浮窗所选赛事不同。确认后即可继续查询。</p>
              {!authorizedContextOptions ? <p role="status">正在核对可访问赛事…</p> : (
                <>
                  {authorizedContextOptions.length === 0 && <p role="status">暂无可确认的赛事。</p>}
                  {authorizedContextOptions.map(item => (
                    <button key={item.id} type="button" disabled={contextBusy}
                      className="block w-full break-words rounded-lg border border-sky-200 p-2.5 text-left text-sky-800 disabled:opacity-50"
                      onClick={() => {
                        if (!accountId || abortRef.current || chatControlRef.current) return;
                        const staying = item.id === selectedTournamentId;
                        selectEvent(item);
                        setConfirmedPageScope(pageScope);
                        setThreadState(null);
                        setReportFeedback('');
                        if (!staying && !creationKey) {
                          setInput('');
                          setShowCreation(false);
                        }
                      }}>
                      {item.id === selectedTournamentId ? '继续查询' : '切换到'}「{item.name}」
                    </button>
                  ))}
                  <button type="button" className="text-sky-800 underline" onClick={() => {
                    setContextOptions(undefined);
                    setContextRetry(value => value + 1);
                  }}>重新核验</button>
                </>
              )}
              <button type="button" disabled={loading || chatControlBusy} className="block text-sky-800 underline disabled:opacity-50"
                onClick={() => {
                  changeMode('CHAT');
                   setInput('');
                }}>返回普通聊天</button>
            </section>
          ) : photoPanel && photoPanel.token === token && API_BASE && token ? (
            <AiPhotoAccessPanel key={JSON.stringify([accountId, token, photoPanel.target])}
              apiBase={API_BASE} token={token} initialTarget={photoPanel.target}
              onClose={() => setPhotoPanel(null)}
              onNavigate={href => { setPhotoPanel(null); setOpen(false); router.push(href); }} />
          ) : purchaseOpen && canViewPurchase && API_BASE && token && accountId ? (
            <AiPointPurchasePanel key={`${accountId}:${token}`} apiBase={API_BASE} token={token} accountId={accountId} catalog={catalog}
              onRefreshCatalog={() => setCatalogRevision(value => value + 1)}
              onClose={() => {
                setPurchaseOpen(false);
                setPurchaseIntentAccount(readPurchaseIntent(accountId) ? accountId : null);
                setQuoteRefresh(value => value + 1);
              }} />
          ) : conversationPanelOpen && canManageConversations && API_BASE && token ? (
            <AiConversationList key={panelScope} apiBase={API_BASE} token={token}
              tournamentId={eventMode ? selectedTournamentId : undefined} selectedId={conversationId}
              onSelect={switchConversation} onClose={closeConversationPanel}
              onDelete={id => {
                if (legacyRequestStorageKey) storeValue(`${legacyRequestStorageKey}:${id}`, null);
                if (id === conversationId) switchConversation(null);
              }} />
          ) : historyOpen && canManageConversations && API_BASE && token ? (
            <AiRequestHistory key={conversationScope} apiBase={API_BASE} token={token}
              eventMode={eventMode} tournamentId={selectedTournamentId} conversationId={conversationId ?? undefined} onDownload={downloadReport}
              onDeleted={(messageId) => {
                if (committedScope.current !== conversationScope) return;
                setMessages(history => history.filter(message => message.requestId !== messageId));
                if (chatStorageKey && readStoredValue(chatStorageKey) === messageId) storeValue(chatStorageKey, null);
              }}
              onClose={() => { setHistoryOpen(false); window.requestAnimationFrame(() => historyButton.current?.focus()); }} />
          ) : <>
          {adminMode ? (
            <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-2.5">
              <div className="flex rounded-xl bg-slate-100 p-1 text-xs font-semibold">
                <button type="button" disabled={loading || chatControlBusy} onClick={() => { if (mode !== 'CHAT') { changeMode('CHAT'); setInput(''); } }} className={`flex-1 rounded-lg px-3 py-2 ${mode === 'CHAT' ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500'}`}>普通聊天</button>
                <button type="button" disabled={loading || chatControlBusy} onClick={() => { if (mode !== 'EVENT_AGENT') { changeMode('EVENT_AGENT'); setInput(''); } }} className={`flex-1 rounded-lg px-3 py-2 ${mode === 'EVENT_AGENT' ? 'bg-white text-sky-700 shadow-sm' : 'text-slate-500'}`}>赛事辅助</button>
              </div>
              {eventMode && shortcuts.length > 0 ? (
                <div className="mt-2 flex gap-1.5 overflow-x-auto" aria-label="后台快捷入口">
                  {shortcuts.map(item => (
                    <button key={item.code} type="button" disabled={loading || chatControlBusy || !!creationKey}
                      onClick={() => void resolveShortcut({ code: item.code })}
                      className="shrink-0 rounded-full bg-sky-50 px-2.5 py-1.5 text-xs font-semibold text-sky-800 disabled:opacity-50">
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}
              {eventMode && suggested ? (
                <button type="button" disabled={loading || chatControlBusy || !!creationKey}
                  onClick={() => void resolveShortcut({ code: suggested.code })}
                  className="mt-2 rounded-md bg-sky-800 px-3 py-2 text-xs text-white disabled:opacity-50">
                  打开{suggested.label}
                </button>
              ) : null}
              {eventMode ? (
                <div className="mt-2 grid gap-1.5">
                  <div className="flex flex-wrap gap-2">
                    {selectedTournamentId && <button type="button" disabled={!token || loading || chatControlBusy || !!creationKey}
                      onClick={() => { if (token) setPhotoPanel({ token, target: { type: 'TOURNAMENT', id: selectedTournamentId } }); }}
                      className="rounded-lg border border-sky-200 px-2 py-1.5 text-xs text-sky-800 disabled:opacity-50">赛事图片授权</button>}
                    <button type="button" disabled={!token || loading || chatControlBusy || !!creationKey}
                      onClick={() => { if (token) setPhotoPanel({ token, target: null }); }}
                      className="rounded-lg border border-sky-200 px-2 py-1.5 text-xs text-sky-800 disabled:opacity-50">活动图片授权</button>
                  </div>
                  <input aria-label="搜索赛事" placeholder="搜索赛事" maxLength={80} value={eventSearch}
                    disabled={loading || chatControlBusy} onChange={(event) => setEventSearch(event.target.value)}
                    className="min-w-0 rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                  <select aria-label="当前查询赛事" value={selectedTournamentId ?? ''} disabled={loading || chatControlBusy || !!creationKey}
                    onChange={(event) => {
                      if (abortRef.current || chatControlRef.current || creationKey) return;
                      const next = eventOptions.find((item) => item.id === event.target.value);
                      selectEvent(next ?? null);
                      setShowCreation(false);
                      setInput('');
                    }} className="min-w-0 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs">
                    <option value="">选择查询赛事</option>
                    {selectedTournamentId && selectedEvent && !eventOptions.some((item) => item.id === selectedTournamentId) ? (
                      <option value={selectedEvent.id}>{selectedEvent.name}</option>
                    ) : null}
                    {eventOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                  {eventLoadError ? <p role="alert" className="text-xs text-red-700">{eventLoadError}</p> : null}
                  {(['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] as const).every(feature => hasFeature(role, permissions, feature)) ? (
                    <select aria-label="选择赛事报告类型" value="" disabled={!selectedTournamentId || loading || chatControlBusy || !!creationKey}
                      onChange={(event) => { if (event.target.value) setInput(event.target.value); }}
                      className="min-w-0 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs">
                      <option value="">赛事报告</option>
                      <option value="实时赛事简报">实时赛事简报</option>
                      <option value="今日赛事报告">今日赛事报告</option>
                      <option value="赛后总结">赛后总结</option>
                    </select>
                  ) : null}
                  {hasFeature(role, permissions, 'SCHEDULING') ? (
                    <button type="button" disabled={!selectedTournamentId || loading || chatControlBusy || !!creationKey}
                      onClick={() => setInput('场地调度建议')} className="justify-self-start rounded-lg border border-sky-200 px-2 py-1.5 text-xs text-sky-800 disabled:opacity-50">场地调度建议</button>
                   ) : null}
                   {hasFeature(role, permissions, 'SCHEDULING') ? (
                     <button type="button" disabled={!selectedTournamentId || loading || chatControlBusy || !!creationKey}
                       onClick={() => setInput('赛事进度分析')} className="justify-self-start rounded-lg border border-sky-200 px-2 py-1.5 text-xs text-sky-800 disabled:opacity-50">进度分析</button>
                  ) : null}
                </div>
              ) : null}
              {canCreate && mode === 'EVENT_AGENT' ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" disabled={loading || !!creationKey} onClick={() => setInput('帮我创建一场羽毛球比赛')} className="rounded-lg border border-sky-200 px-2 py-1.5 text-xs text-sky-800 disabled:opacity-50">对话建赛</button>
                  <button type="button" disabled={loading} onClick={() => void recoverCreation()} className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs disabled:opacity-50">恢复建赛</button>
                </div>
              ) : null}
            </div>
          ) : null}

          {canManageConversations ? (
            <div className="flex shrink-0 items-center border-b border-slate-200 px-3 py-1.5">
              <button ref={conversationButton} type="button" disabled={loading || chatControlBusy}
                aria-label={`管理会话，当前：${selectedConversationLabel}`}
                className="inline-flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs font-semibold text-sky-800 hover:bg-sky-50 disabled:opacity-50"
                onClick={() => setConversationPanelScope(panelScope)}>
                <MessageOutlined /><span className="truncate">{selectedConversationLabel}</span><span className="shrink-0 text-slate-500">切换</span>
              </button>
            </div>
          ) : null}
          {viewingCreation && !creationKey ? (
            <div className="shrink-0 border-b border-slate-200 px-3 py-1.5">
              <button type="button" disabled={loading || chatControlBusy} onClick={() => { setShowCreation(false); setInput(''); }}
                className="rounded-md px-2 py-1 text-xs font-semibold text-sky-800 hover:bg-sky-50 disabled:opacity-50">返回赛事会话</button>
            </div>
          ) : null}

          {/* Messages */}
          <div
            ref={scrollRef}
            className="ai-chat-messages flex-1 space-y-3 overflow-y-auto bg-[linear-gradient(180deg,#f8fbff,#eef7ff)] px-4 py-4"
          >
            {displayedMessages.map((message, index) => (
              <div
                key={`${message.role}-${index}`}
                className={`flex items-start gap-2 ${message.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}
              >
                {/* Avatar */}
                {message.role === 'assistant' ? (
                  <span className="ai-avatar grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white ring-1 ring-sky-200 overflow-hidden">
                    <Image
                      src="/logo.png"
                      alt=""
                      width={32}
                      height={32}
                      className="h-full w-full object-contain"
                    />
                  </span>
                ) : (
                  <span className="ai-avatar grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#1167d8] text-white shadow-sm">
                    <UserOutlined style={{ fontSize: 15 }} />
                  </span>
                )}

                {message.role === 'assistant' ? (
                  <div className="max-w-[82%] min-w-0">
                    {/* Content bubble */}
                    <div className="ai-bubble-assistant whitespace-pre-wrap break-words rounded-2xl rounded-bl-md border border-sky-100 bg-white px-3.5 py-2.5 text-sm leading-6 shadow-sm text-slate-800">
                      {message.content || (
                        <span className="ai-typing-cursor inline-block h-4 w-1.5 animate-pulse rounded-sm bg-sky-400 align-middle" />
                      )}
                    </div>
                    {message.source ? (
                      <p className="mt-1.5 px-1 text-[10px] leading-4 text-slate-500">
                        {message.source.title} · {message.source.detail} · {new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(message.source.snapshotAt))}
                      </p>
                    ) : null}
                    <AiProgressCard summary={message.progressSummary} />
                    {message.report ? (
                      <div className="mt-2 flex flex-wrap gap-2 text-xs">
                        <button type="button" onClick={() => void copyReport(message.report!.markdown)} className="rounded-lg border border-sky-200 px-3 py-2 text-sky-800">复制 Markdown</button>
                        <button type="button" onClick={() => downloadReport(message.report!)} className="rounded-lg border border-sky-200 px-3 py-2 text-sky-800">下载简报</button>
                      </div>
                    ) : null}
                    {message.createdTournament ? (
                      <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-slate-700">
                        <p className="break-words font-semibold text-slate-900">{message.createdTournament.name}</p>
                        <p className="mt-1">{resultDate.format(new Date(message.createdTournament.startDate))} 至 {resultDate.format(new Date(message.createdTournament.endDate))}</p>
                        <p>{message.createdTournament.dailyStartTime}–{message.createdTournament.dailyEndTime}（北京时间）</p>
                        <p className="mt-1">{CREATED_STATUS[message.createdTournament.status]} · {message.createdTournament.isPublished ? '已发布' : '未发布'}</p>
                        <button type="button" onClick={() => { setOpen(false); router.push(message.createdTournament!.reviewUrl); }} className="mt-2 rounded-lg bg-sky-700 px-3 py-2 font-semibold text-white">查看并核对赛事</button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="ai-bubble-user max-w-[78%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[#1167d8] px-3.5 py-2.5 text-sm leading-6 text-white shadow-sm">
                    {message.content}
                  </div>
                )}
              </div>
            ))}
          </div>

          <p role="status" aria-live="polite" className="px-3 text-xs text-slate-600">{reportFeedback}</p>
          {/* Input */}
          <form onSubmit={(e) => submit(e)} className="shrink-0 border-t border-slate-200 bg-white p-3">
            {isCreationTurn || isBilledChat || isEventQuery ? (
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <p role="status">
                  {isCreationTurn && isCancellation ? '取消建赛 · 0 点'
                    : pointQuote?.quote && pointQuote.enabled
                      ? `本轮 ${pointQuote.quote.points} ${usePaidPoints ? '付费点' : '赠送点'} · 赠送余额 ${pointQuote.available} 点${supportsPaidPoints && pointQuote.paidAvailable != null ? ` · 付费余额 ${pointQuote.paidAvailable} 点` : ''}${canAfford ? '' : ' · 当前不可发送'}`
                      : pointQuote && !pointQuote.enabled ? '该账号尚未开通 AI 点数' : '积分报价暂不可用'}
                </p>
                {(isBilledChat || (isEventQuery && !viewingCreation)) && chatStorageKey ? (
                  <button type="button" disabled={loading || chatControlBusy || waitingForThread} onClick={() => void readChatRequest(false)} className="text-sky-800 underline disabled:opacity-50">查询原请求</button>
                ) : null}
              </div>
            ) : null}
            {paidChatBlocked ? (
              <p role="status" className="mb-2 text-xs text-amber-800">
                {pendingPaidChat ? '当前会话有待核销的付费请求，可查询原请求。' : '其他会话有待核销的付费请求。请切换到该会话查询原请求。'}
              </p>
            ) : null}
            {waitingForThread ? (
              <div role="status" className="mb-2 text-xs text-slate-600">
                {threadState?.scope === conversationScope && threadState.errorStatus !== undefined ? (
                  <button type="button" onClick={() => setThreadState(null)} className="text-sky-800 underline">聊天记录读取失败，重试</button>
                ) : '正在恢复对话…'}
              </div>
            ) : null}
            {!enabled || !API_BASE ? (
              <p className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-700">
                {disabledText}
              </p>
            ) : null}
            <div className="flex items-end gap-2">
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value)}
                disabled={loading || !enabled || !API_BASE}
                rows={1}
                maxLength={1000}
                placeholder={mode === 'EVENT_AGENT' ? '询问当前赛事…' : '聊聊羽毛球、规则或活动策划…'}
                className="max-h-28 min-h-10 flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm leading-5 text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-sky-400 focus:bg-white focus:ring-4 focus:ring-sky-100 disabled:cursor-not-allowed disabled:bg-slate-100"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              {loading ? (
                <button
                  type="button"
                  title="停止回答"
                  aria-label="停止 AI 回答"
                  onClick={stopGeneration}
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-amber-500 text-white shadow-[0_10px_22px_rgba(217,119,6,0.3)] transition hover:bg-amber-600"
                >
                  <PauseOutlined style={{ fontSize: 16 }} />
                </button>
              ) : (
                <button
                  type="submit"
                  title="发送"
                  aria-label="发送消息"
                  disabled={!canSend}
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#0c63d4] text-white shadow-[0_10px_22px_rgba(12,99,212,0.26)] transition hover:bg-[#074da8] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:shadow-none"
                >
                  <SendOutlined style={{ fontSize: 14 }} />
                </button>
              )}
            </div>
          </form>
          </>}
        </section>
      ) : null}

      {/* Floating shuttlecock button */}
      <button
        type="button"
        title="拖动移动，点击打开羽毛球 AI"
        aria-label="打开羽毛球 AI"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={() => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          setOpen((prev) => !prev);
        }}
        style={launcherPosition ? { left: launcherPosition.left, top: launcherPosition.top, touchAction: 'none' } : { touchAction: 'none' }}
        className={`ai-shuttle-button fixed z-[71] grid h-[72px] w-[72px] place-items-center rounded-full border border-cyan-100/50 bg-[radial-gradient(circle_at_35%_22%,rgba(255,255,255,0.92),rgba(125,211,252,0.36)_35%,rgba(12,77,162,0.9)_72%)] shadow-[0_18px_44px_rgba(14,165,233,0.42)] ring-4 ring-white/12 transition hover:scale-105 focus:outline-none focus:ring-4 focus:ring-amber-300/50 ${launcherPosition ? "" : "bottom-24 right-4 md:top-1/2 md:bottom-auto md:-translate-y-1/2"}`}
      >
        <Image
          src="/generated/shuttlecock-glow.svg"
          alt=""
          width={104}
          height={68}
          className="h-16 w-24 max-w-none -translate-x-1 translate-y-0.5 object-contain"
        />
        <span className="absolute right-1.5 top-1.5 grid h-6 min-w-6 place-items-center rounded-full bg-amber-300 px-1 text-[10px] font-black leading-none text-[#06245f] ring-2 ring-white">
          AI
        </span>
        <span className="absolute -left-1 bottom-1 grid h-7 w-7 place-items-center rounded-full bg-white text-[#0c63d4] shadow-md">
          <SendOutlined style={{ fontSize: 13 }} />
        </span>
      </button>
    </>
  );
}
