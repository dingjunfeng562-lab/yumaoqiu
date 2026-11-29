'use client';
import { useCurrentAccess } from '@/lib/use-current-role';

import type { Key } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Alert, Button, Card, Checkbox, Form, Input, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography, message } from 'antd';
import { AuditOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, FileExcelOutlined, PlusOutlined, RollbackOutlined, StopOutlined, TeamOutlined, UserAddOutlined, UsergroupAddOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { apiFetch } from '@/lib/api';
import { GroupAdminFields } from '@/components/admin/GroupAdminFields';
import type { AgeRule, GroupFields } from '@/lib/registration-groups';
import { importTeamRoster, parseTeamRoster, TeamRosterImportInput, type TeamImportCompetition } from '@/components/TeamRosterImport';
import {
  duplicateIdentities,
  fieldStateText,
  identityForSubmit,
  identityImportCheck,
  ignoredFieldsNotice,
  importFieldRules,
  lenientWarningNotice,
  maskIdentityNumber,
  type IdentityImportCheck,
  type ImportFieldRules,
  warningConfirmLines,
} from '@/lib/import-fields';
import { confirmImportWarnings } from '@/components/admin/confirmImportWarnings';
import SocialPlayerImportModal from '@/components/SocialPlayerImport';
import ExcelRosterImportModal from '@/components/ExcelRosterImport';
import {
  RegistrationEditModal,
  isEditDeadlinePassed,
  showRedrawPrompt,
  type EditableFieldRules,
  type RedrawEvent,
} from '@/components/admin/RegistrationEditModal';

type CompetitionEventOption = {
  id: string;
  type: string;
  label: string;
  isDouble: boolean;
  entrantType?: 'SCHOOL' | 'SOCIAL';
  groupLabel?: string | null;
  groupId?: string | null;
  groupFields?: GroupFields | null;
  ageRule?: AgeRule | null;
};

type Competition = {
  id: string;
  title: string;
  eventOptions?: CompetitionEventOption[];
  registrationFieldRules?: import('@/lib/excel-roster').RosterFieldRules | null;
  fieldRules?: EditableFieldRules | null;
  // 过了这个时间不能再改报名信息和组别，删除不受影响。
  registrationEditDeadline?: string | null;
  maxRegistrationEvents?: number;
  allowCrossEventRegistration?: boolean;
};

type Player = {
  id: string;
  competitionRegistrationId?: string | null;
  eventId?: string;
  email: string;
  name: string;
  primaryName?: string;
  teamName?: string | null;
  isTemporary?: boolean;
  isSocial?: boolean;
  entrantType?: 'SCHOOL' | 'SOCIAL';
  entrantTypeLabel?: string;
  college?: string;
  majorGrade?: string;
  partner?: {
    name: string;
    studentId?: string;
    genderLabel?: string;
    school?: string;
    college?: string;
    majorGrade?: string;
    className?: string;
    phone?: string;
    age?: number | null;
    shirtSize?: string;
  } | null;
  studentId: string;
  school?: string;
  className: string;
  phone: string;
  genderLabel: string;
  // 年龄和衣服尺寸只在线上报名里收集，后台直接录入的选手为空。
  age?: number | null;
  shirtSize?: string;
  eventName: string;
  createdAt: string;
  statusLabel: string;
};

type LibraryPlayer = {
  id: string;
  name: string;
  gender: 'MALE' | 'FEMALE';
  affiliation: string;
  contact?: string | null;
  notes?: string | null;
};

type BatchImportItem = {
  name: string;
  gender: 'MALE' | 'FEMALE';
  studentId: string;
  school: string;
  className: string;
  // 粘贴格式第 5 列是「学院班级」。后端把 college 作为学生组必填校验项，
  // 因此这一列要同时作为 college 提交；majorGrade 预留扩展。
  college?: string;
  majorGrade?: string;
  contact: string;
  teamName?: string;
  partnerName?: string;
  partnerGender?: 'MALE' | 'FEMALE';
  partnerStudentId?: string;
  partnerSchool?: string;
  partnerClassName?: string;
  partnerCollege?: string;
  partnerMajorGrade?: string;
  partnerContact?: string;
  // 行末可选的身份证号列（组别收身份证号时）。
  identityNumber?: string;
  partnerIdentityNumber?: string;
};

type ParsedBatchRow = Partial<BatchImportItem> & {
  key: string;
  lineNumber: number;
  raw: string;
  error?: string;
  /** 标黄提醒（身份证号没填或有误、年龄不符），不拦导入。 */
  warning?: string;
};

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function normalizeGenderValue(value?: string) {
  const normalized = value?.trim().toUpperCase();
  if (normalized === '男' || normalized === 'MALE' || normalized === 'M') return 'MALE';
  if (normalized === '女' || normalized === 'FEMALE' || normalized === 'F') return 'FEMALE';
  return null;
}

function genderText(value?: string) {
  if (value === 'MALE') return '男';
  if (value === 'FEMALE') return '女';
  return value || '-';
}

type PlayerFormValues = {
  identityNumber?: string; partnerIdentityNumber?: string;
  college?: string; majorGrade?: string; partnerCollege?: string; partnerMajorGrade?: string;
  eventId: string;
  name: string;
  gender: 'MALE' | 'FEMALE';
  studentId?: string;
  school: string;
  className?: string;
  contact: string;
  teamName?: string;
  partnerName?: string;
  partnerGender?: 'MALE' | 'FEMALE';
  partnerStudentId?: string;
  partnerSchool?: string;
  partnerClassName?: string;
  partnerContact?: string;
};

type LibrarySelectionFormValues = {
  eventId: string;
  player1Id: string;
  player2Id?: string;
  teamName?: string;
};

const GENDER_OPTIONS = [
  { value: 'MALE', label: '男' },
  { value: 'FEMALE', label: '女' },
];

function normalizeRouteParam(value?: string | string[]) {
  return Array.isArray(value) ? value[0] : value;
}

function splitClipboardLine(line: string) {
  return line
    .trim()
    .split(/[\s、，,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// 行末可以加身份证号：单打 1 列；双打 2 列（本人、搭档），只填本人的也行。组别不收集身份证号时这几列忽略。
function parseBatchRows(text: string, isDouble: boolean, idCollected: boolean): ParsedBatchRow[] {
  const expectedCount = isDouble ? 13 : 6;
  const allowedCounts = isDouble ? [13, 14, 15] : [6, 7];
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .filter(({ line }) => line.trim())
    .map(({ line, lineNumber }) => {
      const parts = splitClipboardLine(line);
      const base = {
        key: `${lineNumber}-${line}`,
        lineNumber,
        raw: line,
        identityNumber: parts[expectedCount],
        partnerIdentityNumber: parts[expectedCount + 1],
      };
      if (!allowedCounts.includes(parts.length)) {
        return {
          ...base,
          error: `需要 ${expectedCount} 个字段${idCollected ? `（行末可再加${isDouble ? '本人、搭档' : ''}身份证号）` : ''}，当前 ${parts.length} 个`,
        };
      }

      if (!isDouble) {
        const [name, genderRaw, studentId, school, className, contact] = parts;
        const gender = normalizeGenderValue(genderRaw);
        if (!gender) return { ...base, name, studentId, school, className, contact, error: '性别需填写男或女' };
        return { ...base, name, gender, studentId, school, className, contact };
      }

      const [
        teamName,
        name,
        genderRaw,
        studentId,
        school,
        className,
        contact,
        partnerName,
        partnerGenderRaw,
        partnerStudentId,
        partnerSchool,
        partnerClassName,
        partnerContact,
      ] = parts;
      const gender = normalizeGenderValue(genderRaw);
      const partnerGender = normalizeGenderValue(partnerGenderRaw);
      if (!gender || !partnerGender) {
        return {
          ...base,
          teamName,
          name,
          studentId,
          school,
          className,
          contact,
          partnerName,
          partnerStudentId,
          partnerSchool,
          partnerClassName,
          partnerContact,
          error: '性别和搭档性别需填写男或女',
        };
      }
      return {
        ...base,
        teamName,
        name,
        gender,
        studentId,
        school,
        className,
        contact,
        partnerName,
        partnerGender,
        partnerStudentId,
        partnerSchool,
        partnerClassName,
        partnerContact,
      };
    });
}

/**
 * 按组别「报名字段」检查身份证号。后台批量导入不强制：必填没填、号码有误、年龄不符只标黄提醒，照常导入
 * （有误的号码不提交）；本人和搭档同号、同一批里重复仍然拦下。不收集时不检查，导入时忽略。
 */
function checkBatchIdentities(rows: ParsedBatchRow[], rules: ImportFieldRules, isDouble: boolean): ParsedBatchRow[] {
  if (rules.fields.identityNumber === 'hidden') return rows;
  const checks = rows.map((row): { own: IdentityImportCheck; partner: IdentityImportCheck } | null => (row.error ? null : {
    own: identityImportCheck(row.identityNumber, rules),
    partner: isDouble ? identityImportCheck(row.partnerIdentityNumber, rules, '搭档') : {},
  }));
  // 只有有效、会提交的号码才查重。
  const duplicates = duplicateIdentities(rows.flatMap((row, index) => {
    const check = checks[index];
    return check ? [
      { key: `${row.lineNumber}`, identityNumber: check.own.submit },
      ...(isDouble ? [{ key: `${row.lineNumber}-partner`, identityNumber: check.partner.submit }] : []),
    ] : [];
  }));
  return rows.map((row, index) => {
    const check = checks[index];
    if (!check) return row;
    if (isDouble && check.own.submit && check.own.submit === check.partner.submit) return { ...row, error: '本人和搭档不能使用同一身份证号' };
    const duplicateOf = duplicates.get(`${row.lineNumber}`) ?? duplicates.get(`${row.lineNumber}-partner`);
    if (duplicateOf) return { ...row, error: `身份证号与第 ${duplicateOf.split('-')[0]} 行重复` };
    const warnings = [check.own.warning, check.partner.warning].filter(Boolean);
    return warnings.length ? { ...row, warning: warnings.join('；') } : row;
  });
}

export default function AdminCompetitionPlayersPage() {
  const params = useParams<{ id: string }>();

  const id = normalizeRouteParam(params?.id);
  const router = useRouter();
  const { data: session } = useSession();
  const access = useCurrentAccess();
  const token = session?.user?.accessToken as string | undefined;
  // 参赛选手写操作由实时的选手管理权限控制。
  const canManage = access.can('PLAYERS');
  const canManageTeams = access.can('TEAMS');
  const [teamCompetitions, setTeamCompetitions] = useState<TeamImportCompetition[]>([]);
  const [competition, setCompetition] = useState<Competition | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [teamRosters, setTeamRosters] = useState<Array<{ id: string; name: string; teams: Array<{ id: string; name: string; members: Array<{ name: string; gender: string | null }> }> }>>([]);
  useEffect(() => {
    if (!id || !token) return;
    let alive = true;
    apiFetch<Array<{ id: string; name: string; teams: Array<{ id: string; name: string; members: Array<{ name: string; gender: string | null }> }> }>>(`/competitions/${id}/team-rosters`, { token })
      .then((rows) => { if (alive) setTeamRosters(Array.isArray(rows) ? rows : []); })
      .catch(() => {});
    return () => { alive = false; };
  }, [id, token]);

  const [eventIdFilter, setEventIdFilter] = useState('all');
  const [entrantTypeFilter, setEntrantTypeFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [batchEventId, setBatchEventId] = useState<string>();
  const [batchText, setBatchText] = useState('');
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [teamBatchParsing, setTeamBatchParsing] = useState(false);
  // 结合组别报名字段的校验（如身份证号必填却没填），由导入组件回报。
  const [teamBatchFieldsValid, setTeamBatchFieldsValid] = useState(true);
  const [socialModalOpen, setSocialModalOpen] = useState(false);
  // Excel 模板批量导入（.xls/.xlsx）：自动识别项目与双打配对。
  const [excelModalOpen, setExcelModalOpen] = useState(false);
  // 手工新增/编辑表单是否按第三方人员格式（单位、无学号/学院班级/队伍名称）。
  const [formSocial, setFormSocial] = useState(false);
  const [libraryModalOpen, setLibraryModalOpen] = useState(false);
  const [libraryPlayers, setLibraryPlayers] = useState<LibraryPlayer[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [librarySubmitting, setLibrarySubmitting] = useState(false);
  const [libraryForm] = Form.useForm<LibrarySelectionFormValues>();
  const [form] = Form.useForm<PlayerFormValues>();
  const [formModalOpen, setFormModalOpen] = useState(false);
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<Key[]>([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [editingRegistrationId, setEditingRegistrationId] = useState<string | null>(null);
  // 删除报名只开放给管理员和超级管理员；这一页只看报名信息，不显示缴费情况。
  const canDelete = canManage && (access.role === 'ADMIN' || access.role === 'ROOT');
  const editLocked = isEditDeadlinePassed(competition?.registrationEditDeadline);
  const watchedFormEventId = Form.useWatch('eventId', form);
  const watchedLibraryEventId = Form.useWatch('eventId', libraryForm);
  const watchedLibraryPlayer1Id = Form.useWatch('player1Id', libraryForm);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (eventIdFilter !== 'all') params.set('eventId', eventIdFilter);
    if (entrantTypeFilter !== 'all') params.set('entrantType', entrantTypeFilter);
    if (search.trim()) params.set('search', search.trim());
    const value = params.toString();
    return value ? `?${value}` : '';
  }, [eventIdFilter, entrantTypeFilter, search]);

  const eventOptions = useMemo(
    () =>
      competition?.eventOptions?.map((event) => ({
        value: event.id,
        label: event.label,
      })) ?? [],
    [competition],
  );
  const selectedBatchEvent = useMemo(
    () => competition?.eventOptions?.find((event) => event.id === batchEventId),
    [competition, batchEventId],
  );
  const formEvent = competition?.eventOptions?.find(event => event.id === watchedFormEventId);
  const formIsDouble = useMemo(
    () => Boolean(competition?.eventOptions?.find((event) => event.id === watchedFormEventId)?.isDouble),
    [competition, watchedFormEventId],
  );
  const selectedLibraryEvent = useMemo(
    () => competition?.eventOptions?.find((event) => event.id === watchedLibraryEventId),
    [competition, watchedLibraryEventId],
  );
  const libraryEventIsDouble = Boolean(selectedLibraryEvent?.isDouble);
  const libraryPlayer1 = useMemo(
    () => libraryPlayers.find((player) => player.id === watchedLibraryPlayer1Id),
    [libraryPlayers, watchedLibraryPlayer1Id],
  );
  const eligibleLibraryPlayers = useMemo(() => {
    if (!selectedLibraryEvent) return libraryPlayers;
    if (selectedLibraryEvent.type.startsWith('MENS_')) {
      return libraryPlayers.filter((player) => player.gender === 'MALE');
    }
    if (selectedLibraryEvent.type.startsWith('WOMENS_')) {
      return libraryPlayers.filter((player) => player.gender === 'FEMALE');
    }
    return libraryPlayers;
  }, [libraryPlayers, selectedLibraryEvent]);
  const libraryPlayerOptions = useMemo(
    () => eligibleLibraryPlayers.map((player) => ({
      value: player.id,
      label: `${player.name} · ${genderText(player.gender)} · ${player.affiliation}`,
    })),
    [eligibleLibraryPlayers],
  );
  const libraryPartnerOptions = useMemo(() => {
    return eligibleLibraryPlayers
      .filter((player) => player.id !== watchedLibraryPlayer1Id)
      .filter((player) => selectedLibraryEvent?.type !== 'MIXED_DOUBLES' || !libraryPlayer1 || player.gender !== libraryPlayer1.gender)
      .map((player) => ({
        value: player.id,
        label: `${player.name} · ${genderText(player.gender)} · ${player.affiliation}`,
      }));
  }, [eligibleLibraryPlayers, libraryPlayer1, selectedLibraryEvent, watchedLibraryPlayer1Id]);
  // 批量新增按所选项目的组别报名字段检查；没有组别的老赛事不收身份证号。
  const batchRules = useMemo(
    () => importFieldRules(selectedBatchEvent?.groupFields, selectedBatchEvent?.ageRule, selectedBatchEvent?.entrantType === 'SCHOOL'),
    [selectedBatchEvent],
  );
  const parsedBatchRows = useMemo(() => {
    const isDouble = Boolean(selectedBatchEvent?.isDouble);
    const rows = parseBatchRows(batchText, isDouble, batchRules.fields.identityNumber !== 'hidden');
    return checkBatchIdentities(rows, batchRules, isDouble);
  }, [batchText, selectedBatchEvent?.isDouble, batchRules]);
  // 组别不收集却填了的列：不拦，提示导入时忽略（服务端会丢掉）。
  const batchIgnoredNotice = useMemo(() => {
    const rowsWith = (has: (row: ParsedBatchRow) => unknown) => parsedBatchRows.filter((row) => !row.error && has(row)).map((row) => row.lineNumber);
    return ignoredFieldsNotice([
      { label: '身份证号', rows: batchRules.fields.identityNumber === 'hidden' ? rowsWith((row) => row.identityNumber || row.partnerIdentityNumber) : [] },
      { label: '学号', rows: batchRules.grouped && batchRules.fields.studentId === 'hidden' ? rowsWith((row) => row.studentId || row.partnerStudentId) : [] },
      { label: '性别', rows: batchRules.grouped && batchRules.fields.gender === 'hidden' ? rowsWith((row) => row.gender || row.partnerGender) : [] },
    ], batchRules.grouped);
  }, [batchRules, parsedBatchRows]);
  const batchErrorCount = parsedBatchRows.filter((row) => row.error).length;
  const batchWarningRows = parsedBatchRows.filter((row) => !row.error && row.warning);
  const batchTeam = teamCompetitions.find(team => team.id === batchEventId);
  const parsedTeamBatch = parseTeamRoster(batchText);

  const loadData = useCallback(async () => {
    if (!token || !id) return;
    setLoading(true);
    try {
      const [competitionList, playerData, teamData] = await Promise.all([
        apiFetch<Competition[]>('/admin/competitions', { token }),
        apiFetch<Player[]>(`/admin/competitions/${id}/players${query}`, { token }),
        canManageTeams ? apiFetch<TeamImportCompetition[]>(`/team-competitions?tournamentId=${id}`, { token }) : Promise.resolve([]),
      ]);
      setCompetition(competitionList.find((item) => item.id === id) ?? null);
      setPlayers(playerData);
      setTeamCompetitions(teamData);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '参赛选手列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [token, id, query, canManageTeams]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadData();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadData]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSelectedPlayerIds([]);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [eventIdFilter, entrantTypeFilter, search]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!canManage) setSelectedPlayerIds([]);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [canManage]);

  // 删除只删这一个项目（真删除），该选手报的其他项目保留；已抽签的项目删除后需要重新抽签。
  async function removePlayer(record: Player) {
    if (!token || !id) return;
    try {
      const result = await apiFetch<{ deleted: number; redrawEvents?: RedrawEvent[] }>(
        `/admin/competitions/${id}/players/${record.id}/remove`,
        { method: 'PATCH', token },
      );
      message.success('已删除该报名');
      setSelectedPlayerIds((current) => current.filter((key) => key !== record.id));
      showRedrawPrompt(result);
      await loadData();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除失败');
    }
  }

  async function removeSelectedPlayers() {
    if (!token || !id || !selectedPlayerIds.length) return;
    const selectedIdSet = new Set(selectedPlayerIds.map(String));
    const selectedPlayers = players.filter((player) => selectedIdSet.has(player.id));
    if (!selectedPlayers.length) {
      setSelectedPlayerIds([]);
      return;
    }

    setBulkDeleting(true);
    try {
      // 一次提交：有一条不能删（签表已冻结、已发布或已开赛）就整批不删。
      const result = await apiFetch<{ deleted: number; redrawEvents?: RedrawEvent[] }>(
        `/admin/competitions/${id}/players/delete`,
        { method: 'POST', token, body: JSON.stringify({ registrationIds: selectedPlayers.map((player) => player.id) }) },
      );
      message.success(`已批量删除 ${result.deleted} 条参赛记录`);
      setSelectedPlayerIds([]);
      showRedrawPrompt(result);
      await loadData();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '批量删除失败');
    } finally {
      setBulkDeleting(false);
    }
  }

  function openBatchModal() {
    const defaultEvent =
      competition?.eventOptions?.find((event) => event.id === eventIdFilter) ??
      competition?.eventOptions?.[0];
    setBatchEventId(defaultEvent?.id ?? teamCompetitions[0]?.id);
    setBatchText('');
    setBatchModalOpen(true);
  }

  async function openLibraryModal() {
    if (!competition?.eventOptions?.length || !token) {
      message.warning('当前赛事暂无参赛项目');
      return;
    }
    const defaultEvent =
      competition.eventOptions.find((event) => event.id === eventIdFilter) ?? competition.eventOptions[0];
    libraryForm.resetFields();
    libraryForm.setFieldsValue({ eventId: defaultEvent.id });
    setLibraryModalOpen(true);
    setLibraryLoading(true);
    try {
      const data = await apiFetch<LibraryPlayer[]>('/players', { token });
      setLibraryPlayers(data);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '选手库加载失败');
    } finally {
      setLibraryLoading(false);
    }
  }

  async function submitLibraryPlayer() {
    if (!token || !id) return;
    let values: LibrarySelectionFormValues;
    try {
      values = await libraryForm.validateFields();
    } catch {
      return;
    }
    setLibrarySubmitting(true);
    try {
      await apiFetch(`/admin/competitions/${id}/players/from-library`, {
        method: 'POST',
        token,
        body: JSON.stringify(values),
      });
      message.success('已从选手库加入参赛名单');
      setLibraryModalOpen(false);
      libraryForm.resetFields();
      await loadData();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加入参赛名单失败');
    } finally {
      setLibrarySubmitting(false);
    }
  }

  async function submitBatchPlayers() {
    if (!token || !id) return;
    if (batchTeam) {
      setBatchSubmitting(true);
      try {
        const result = await importTeamRoster(batchTeam, batchText, token);
        if (!result) return; // 标黄提醒确认框里点了取消
        message.success(`已导入 ${result.teamCount} 个团体、${result.playerCount} 名队员${result.drawCleared ? '；原对阵尚未发布，已清空，请在团体赛中重新生成' : '，请在团体赛管理中查看名单'}`);
        setBatchModalOpen(false); setBatchText(''); await loadData();
      } catch (error) { message.error(error instanceof Error ? error.message : '团体导入失败'); }
      finally { setBatchSubmitting(false); }
      return;
    }
    if (!batchEventId) {
      message.warning('请选择参赛项目');
      return;
    }
    if (!parsedBatchRows.length) {
      message.warning('请先粘贴选手数据');
      return;
    }
    const firstError = parsedBatchRows.find((row) => row.error);
    if (firstError) {
      message.error(`第 ${firstError.lineNumber} 行：${firstError.error}`);
      return;
    }
    const lines = warningConfirmLines(batchWarningRows.map((row) => ({
      row: row.lineNumber,
      name: [row.name, row.partnerName].filter(Boolean).join(' / '),
      warning: row.warning!,
    })));
    if (!(await confirmImportWarnings(batchWarningRows.length, lines))) return;

    const playersPayload = parsedBatchRows.map((row) => ({
      name: row.name ?? '',
      gender: row.gender ?? 'MALE',
      studentId: row.studentId ?? '',
      school: row.school ?? '',
      className: row.className ?? '',
      // 第 5 列（学院班级）同时作为 college 提交：学生组赛事的字段规则要求
      // 学院必填，此前只传 className 会导致「第 N 行缺少学院」。
      college: row.college ?? row.className ?? '',
      majorGrade: row.majorGrade,
      row: row.lineNumber,
      contact: row.contact ?? '',
      teamName: row.teamName,
      partnerName: row.partnerName,
      partnerGender: row.partnerGender,
      partnerStudentId: row.partnerStudentId,
      partnerSchool: row.partnerSchool,
      partnerClassName: row.partnerClassName,
      partnerCollege: row.partnerCollege ?? row.partnerClassName,
      partnerContact: row.partnerContact,
      identityNumber: identityForSubmit(row.identityNumber, batchRules),
      partnerIdentityNumber: selectedBatchEvent?.isDouble ? identityForSubmit(row.partnerIdentityNumber, batchRules) : undefined,
    }));

    setBatchSubmitting(true);
    try {
      const result = await apiFetch<{ createdCount: number }>(`/admin/competitions/${id}/players/batch`, {
        method: 'POST',
        body: JSON.stringify({ eventId: batchEventId, players: playersPayload }),
        token,
      });
      message.success(`已新增 ${result.createdCount} 条参赛记录`);
      setBatchModalOpen(false);
      setBatchText('');
      await loadData();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '批量新增失败');
    } finally {
      setBatchSubmitting(false);
    }
  }

  function openCreateModal() {
    if (!competition?.eventOptions?.length) {
      message.warning('当前赛事暂无参赛项目');
      return;
    }
    setFormSocial(false);
    const defaultEvent =
      competition.eventOptions.find((event) => event.id === eventIdFilter) ?? competition.eventOptions[0];
    form.resetFields();
    form.setFieldsValue({ eventId: defaultEvent?.id, gender: 'MALE' });
    setFormModalOpen(true);
  }

  function openEditModal(record: Player) {
    setEditingRegistrationId(record.id);
  }

  async function submitPlayerForm() {
    if (!token || !id) return;
    let values: PlayerFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const isDouble = Boolean(
      competition?.eventOptions?.find((event) => event.id === values.eventId)?.isDouble,
    );
    const payload: Record<string, string | boolean | undefined> = formSocial
      ? {
          social: true,
          eventId: values.eventId,
          name: values.name.trim(),
          gender: values.gender,
          school: values.school.trim(),
          contact: values.contact.trim(),
        }
      : {
          eventId: values.eventId,
          name: values.name.trim(),
          gender: values.gender,
          studentId: values.studentId?.trim(),
          school: values.school.trim(),
          className: values.className?.trim(),
          contact: values.contact.trim(),
        };
    if (isDouble && formSocial) {
      payload.teamName = values.teamName?.trim() || undefined;
      payload.partnerName = values.partnerName?.trim();
      payload.partnerGender = values.partnerGender;
      payload.partnerContact = values.partnerContact?.trim();
    } else if (isDouble) {
      payload.teamName = values.teamName?.trim();
      payload.partnerName = values.partnerName?.trim();
      payload.partnerGender = values.partnerGender;
      payload.partnerStudentId = values.partnerStudentId?.trim();
      payload.partnerSchool = values.partnerSchool?.trim();
      payload.partnerClassName = values.partnerClassName?.trim();
      payload.partnerContact = values.partnerContact?.trim();
    }

    if (formEvent?.groupFields) {
      Object.assign(payload, values, { entrantType: formEvent.entrantType, social: formEvent.entrantType === 'SOCIAL' });
    }
    setFormSubmitting(true);
    try {
      const result = await apiFetch<{ status?: string }>(`/admin/competitions/${id}/players`, {
        method: 'POST',
        body: JSON.stringify(payload),
        token,
      });
      message.success(result.status === 'pending' ? '已保存，请在报名审核页完成资格核验' : '已新增参赛选手');
      setFormModalOpen(false);
      await loadData();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setFormSubmitting(false);
    }
  }

  const columns = [
    {
      title: '邮箱',
      dataIndex: 'email',
      key: 'email',
      width: 170,
      ellipsis: true,
      render: (value: string) => value || <Typography.Text type="secondary">临时录入</Typography.Text>,
    },
    {
      title: '队伍/姓名',
      key: 'name',
      width: 160,
      render: (_: unknown, record: Player) => (
        <Space direction="vertical" size={0}>
          {record.teamName ? (
            <Typography.Text strong>{record.teamName}</Typography.Text>
          ) : null}
          <Space size={4}>
            <Typography.Text type={record.teamName ? 'secondary' : undefined}>
              {record.primaryName || record.name}
            </Typography.Text>
            {record.isSocial ? <Tag color="purple">第三方</Tag> : record.isTemporary ? <Tag color="orange">临时</Tag> : null}
          </Space>
          {record.partner ? (
            <Typography.Text type="secondary">
              {record.partner.name}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学号',
      key: 'studentId',
      width: 120,
      render: (_: unknown, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.studentId || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">{record.partner.studentId || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学校/单位',
      dataIndex: 'school',
      key: 'school',
      width: 140,
      render: (value: string | undefined, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{value || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">{record.partner.school || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学院班级',
      key: 'className',
      width: 150,
      render: (_: unknown, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.className || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">{record.partner.className || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '联系电话',
      dataIndex: 'phone',
      key: 'phone',
      width: 120,
      render: (value: string | undefined, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{value || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">{record.partner.phone || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '性别',
      dataIndex: 'genderLabel',
      key: 'genderLabel',
      width: 55,
      render: (value: string | undefined, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{value || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">{record.partner.genderLabel || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '年龄 / 衣服尺寸',
      key: 'ageShirt',
      width: 120,
      render: (_: unknown, record: Player) => {
        const text = (age?: number | null, shirt?: string) => (age == null && !shirt ? '-' : `${age != null ? `${age}岁` : '-'} / ${shirt || '-'}`);
        return (
          <Space direction="vertical" size={0}>
            <Typography.Text>{text(record.age, record.shirtSize)}</Typography.Text>
            {record.partner ? (
              <Typography.Text type="secondary">{text(record.partner.age, record.partner.shirtSize)}</Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: '参赛项目',
      dataIndex: 'eventName',
      key: 'eventName',
      width: 160,
      render: (value: string) => <Tag color="blue">{value}</Tag>,
    },
    {
      title: '组别',
      key: 'entrantType',
      width: 80,
      render: (_: unknown, record: Player) => (
        <Tag color={record.entrantType === 'SOCIAL' || record.isSocial ? 'orange' : 'geekblue'}>
          {record.entrantTypeLabel ?? (record.isSocial ? '第三方' : '学生组')}
        </Tag>
      ),
    },
    {
      title: '学院/年级专业',
      key: 'college',
      width: 170,
      render: (_: unknown, record: Player) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{[record.college, record.majorGrade].filter(Boolean).join(' / ') || record.className || '-'}</Typography.Text>
          {record.partner ? (
            <Typography.Text type="secondary">
              {[record.partner.college, record.partner.majorGrade].filter(Boolean).join(' / ') || record.partner.className || '-'}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '报名时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 140,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: '审核状态',
      key: 'status',
      width: 90,
      render: (_: unknown, record: Player) => <Tag color="green">{record.statusLabel}</Tag>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 180,
      render: (_: unknown, record: Player) =>
        canManage ? (
          <Space>
            <Tooltip title={editLocked ? '已过报名信息修改截止时间' : undefined}>
              <Button size="small" icon={<EditOutlined />} disabled={editLocked} onClick={() => openEditModal(record)}>
                编辑
              </Button>
            </Tooltip>
            {canDelete ? (
              <Popconfirm
                title="确认删除该报名？"
                description="只删除这一个项目，报名信息一并删除，不能恢复。"
                okText="确认删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => removePlayer(record)}
              >
                <Button size="small" danger icon={<StopOutlined />}>删除</Button>
              </Popconfirm>
            ) : null}
          </Space>
        ) : (
          <Typography.Text type="secondary">只读</Typography.Text>
        ),
    },
  ];

  const batchPreviewColumns = [
    { title: '行', dataIndex: 'lineNumber', key: 'lineNumber', width: 64 },
    {
      title: '队伍/姓名',
      key: 'name',
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text strong>{record.teamName || '-'}</Typography.Text>
          ) : null}
          <Typography.Text>{record.name || '-'}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{record.partnerName || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '性别',
      key: 'gender',
      width: 80,
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{genderText(record.gender)}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{genderText(record.partnerGender)}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学号',
      key: 'studentId',
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.studentId || '-'}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{record.partnerStudentId || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学校',
      key: 'school',
      width: 160,
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.school || '-'}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{record.partnerSchool || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '学院班级',
      key: 'className',
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.className || '-'}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{record.partnerClassName || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '联系方式',
      key: 'contact',
      render: (_: unknown, record: ParsedBatchRow) => (
        <Space direction="vertical" size={0}>
          <Typography.Text>{record.contact || '-'}</Typography.Text>
          {selectedBatchEvent?.isDouble ? (
            <Typography.Text type="secondary">{record.partnerContact || '-'}</Typography.Text>
          ) : null}
        </Space>
      ),
    },
    ...(batchRules.fields.identityNumber !== 'hidden' || parsedBatchRows.some((row) => row.identityNumber || row.partnerIdentityNumber)
      ? [{
          title: `身份证号（${fieldStateText(batchRules.fields.identityNumber)}）`,
          key: 'identityNumber',
          width: 170,
          render: (_: unknown, record: ParsedBatchRow) => {
            // 不收集、号码有误时划掉并变灰：导入时不保存。
            const ignored = batchRules.fields.identityNumber === 'hidden';
            const show = (value?: string) => {
              if (!value) return <Typography.Text type="secondary">-</Typography.Text>;
              const dropped = ignored || !identityForSubmit(value, batchRules);
              return (
                <Typography.Text type={dropped ? 'secondary' : undefined} delete={dropped}
                  title={dropped ? ignored ? '本组不收集身份证号，导入时忽略' : '身份证号有误，导入时不保存' : undefined}>
                  {maskIdentityNumber(value)}
                </Typography.Text>
              );
            };
            return (
              <Space direction="vertical" size={0}>
                {show(record.identityNumber)}
                {selectedBatchEvent?.isDouble ? show(record.partnerIdentityNumber) : null}
              </Space>
            );
          },
        }]
      : []),
    {
      title: '状态',
      key: 'status',
      width: 220,
      // 表格比弹窗宽，状态列固定在右侧，不用横向滚动也能看到提醒。
      fixed: 'right' as const,
      render: (_: unknown, record: ParsedBatchRow) =>
        record.error ? <Tag color="red" style={{ whiteSpace: 'normal' }}>{record.error}</Tag>
          : record.warning ? <Tag color="gold" style={{ whiteSpace: 'normal' }}>{record.warning}，照常导入</Tag>
            : <Tag color="green">可导入</Tag>,
    },
  ];

  const batchFormatText = (selectedBatchEvent?.isDouble
    ? '双打：队伍名称、姓名、性别、学号、学校、学院班级、联系方式、搭档姓名、搭档性别、搭档学号、搭档学校、搭档学院班级、搭档联系方式'
    : '单打：姓名、性别、学号、学校、学院班级、联系方式')
    + (batchRules.fields.identityNumber === 'hidden'
      ? ''
      : `；行末再加${selectedBatchEvent?.isDouble ? '本人身份证号、搭档身份证号' : '身份证号'}（本组${fieldStateText(batchRules.fields.identityNumber)}）`);
  const rowSelection = canManage
    ? {
        selectedRowKeys: selectedPlayerIds,
        onChange: (keys: Key[]) => setSelectedPlayerIds(keys),
      }
    : undefined;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 0, flexWrap: 'wrap' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0 }}>
            参赛选手
          </Typography.Title>
          <Typography.Text type="secondary">
            {competition?.title ?? '当前赛事'}，这里只显示审核通过的报名记录。
          </Typography.Text>
        </div>
        <Space wrap>
          <Select
            value={eventIdFilter}
            onChange={setEventIdFilter}
            style={{ width: 220 }}
            options={[{ value: 'all', label: '全部项目' }, ...eventOptions]}
          />
          <Select
            value={entrantTypeFilter}
            onChange={setEntrantTypeFilter}
            style={{ width: 130 }}
            options={[
              { value: 'all', label: '全部组别' },
              { value: 'SCHOOL', label: '学生组' },
              { value: 'SOCIAL', label: '第三方' },
            ]}
          />
          <Input.Search
            allowClear
            placeholder="搜索邮箱、姓名、学号、学校"
            onSearch={setSearch}
            style={{ width: 260 }}
          />
          {canManage ? (
            <>
              <Button
                type="primary"
                icon={<UserAddOutlined />}
                onClick={openLibraryModal}
                disabled={!competition?.eventOptions?.length}
              >
                从选手库选择
              </Button>
              <Button
                icon={<PlusOutlined />}
                onClick={openCreateModal}
                disabled={!competition?.eventOptions?.length}
              >
                手工新增
              </Button>
              <Button
                icon={<UsergroupAddOutlined />}
                onClick={openBatchModal}
                disabled={!competition?.eventOptions?.length && !teamCompetitions.length}
              >
                批量新增
              </Button>
              <Button
                icon={<TeamOutlined />}
                onClick={() => setSocialModalOpen(true)}
                disabled={!competition?.eventOptions?.length}
              >
                第三方人员
              </Button>
              <Button
                icon={<FileExcelOutlined />}
                onClick={() => setExcelModalOpen(true)}
                disabled={!competition?.eventOptions?.length}
              >
                Excel 导入
              </Button>
              {canDelete ? (
                <Popconfirm
                  title={`确认批量删除选中的 ${selectedPlayerIds.length} 条参赛记录？`}
                  description="只删除选中的项目，报名信息一并删除，不能恢复。"
                  okText="确认删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true, loading: bulkDeleting }}
                  onConfirm={removeSelectedPlayers}
                  disabled={!selectedPlayerIds.length || bulkDeleting}
                >
                  <Button
                    danger
                    icon={<DeleteOutlined />}
                    disabled={!selectedPlayerIds.length || bulkDeleting}
                    loading={bulkDeleting}
                  >
                    批量删除{selectedPlayerIds.length ? `（${selectedPlayerIds.length}）` : ''}
                  </Button>
                </Popconfirm>
              ) : null}
            </>
          ) : null}
          <Button icon={<DownloadOutlined />} onClick={() => message.info('导出按钮已预留，可在后续接入 Excel 导出。')}>
            导出
          </Button>
          <Button icon={<AuditOutlined />} onClick={() => router.push(`/nicaiyixiahh/competitions/${id}/registrations`)}>
            报名审核
          </Button>
          <Button icon={<RollbackOutlined />} onClick={() => router.push('/nicaiyixiahh/competitions')}>
            返回
          </Button>
        </Space>
      </div>
      {editLocked && competition?.registrationEditDeadline ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 16 }}
          title={`已过报名信息修改截止时间（${dayjs(competition.registrationEditDeadline).format('YYYY-MM-DD HH:mm')}），不能再修改报名信息和组别，删除不受影响。`}
          description="如需修改，请先在缴费管理中调整截止时间。"
        />
      ) : null}
      <Card
        style={{ marginTop: 16 }}
        title={<span style={{ fontSize: 14, fontWeight: 700 }}>参赛选手列表</span>}
        extra={<Typography.Text type="secondary">共 {players.length} 人</Typography.Text>}
        styles={{ body: { padding: 0 } }}
      >
        <Table
          rowKey="id"
          rowSelection={rowSelection}
          columns={columns}
          dataSource={players}
          loading={loading}
          pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
          scroll={{ x: 1580, y: 'calc(100vh - 440px)' }}
          tableLayout="fixed"
          size="middle"
          locale={{ emptyText: '暂无参赛选手' }}
        />
      </Card>
      {teamRosters.some((row) => row.teams.length) ? (
        <Card
          style={{ marginTop: 16 }}
          title={<span style={{ fontSize: 14, fontWeight: 700 }}>团体赛队员（只读）</span>}
          extra={<Typography.Text type="secondary">{teamRosters.reduce((sum, row) => sum + row.teams.length, 0)} 支代表队 · {teamRosters.reduce((sum, row) => sum + row.teams.reduce((n, team) => n + team.members.length, 0), 0)} 人</Typography.Text>}
        >
          {teamRosters.map((row) => <div key={row.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[...row.teams].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((team) => <details key={team.id} style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '8px 12px' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 700 }}>{team.name}<span style={{ marginLeft: 8, fontSize: 12, color: '#94a3b8' }}>{team.members.length} 人</span></summary>
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {team.members.map((member) => <Tag key={member.name}>{member.name}{member.gender ? ` · ${member.gender === 'FEMALE' ? '女' : '男'}` : ''}</Tag>)}
              </div>
            </details>)}
          </div>)}
        </Card>
      ) : null}
      <Modal
        title="从选手库选择参赛选手"
        open={libraryModalOpen}
        onCancel={() => {
          setLibraryModalOpen(false);
          libraryForm.resetFields();
        }}
        onOk={submitLibraryPlayer}
        okText="加入参赛名单"
        confirmLoading={librarySubmitting}
        forceRender
        width={560}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="选手来源于后台“选手管理”中的正式选手"
          description="系统会按参赛项目自动筛选性别，并检查重复报名和报名项目上限。"
        />
        <Form form={libraryForm} layout="vertical">
          <Form.Item
            label="参赛项目"
            name="eventId"
            rules={[{ required: true, message: '请选择参赛项目' }]}
          >
            <Select
              options={eventOptions}
              placeholder="选择参赛项目"
              onChange={() => {
                libraryForm.setFieldsValue({
                  player1Id: undefined,
                  player2Id: undefined,
                  teamName: undefined,
                });
              }}
            />
          </Form.Item>
          <Form.Item
            label={libraryEventIsDouble ? '队员一' : '参赛选手'}
            name="player1Id"
            rules={[{ required: true, message: '请选择选手' }]}
          >
            <Select
              showSearch
              allowClear
              loading={libraryLoading}
              optionFilterProp="label"
              options={libraryPlayerOptions}
              placeholder={libraryLoading ? '正在加载选手库' : '搜索姓名、性别或学院班级'}
              notFoundContent={libraryLoading ? '加载中...' : '选手库中没有符合当前项目的选手'}
              onChange={() => libraryForm.setFieldValue('player2Id', undefined)}
            />
          </Form.Item>
          {libraryEventIsDouble ? (
            <>
              <Form.Item
                label="队员二（搭档）"
                name="player2Id"
                rules={[{ required: true, message: '请选择搭档' }]}
              >
                <Select
                  showSearch
                  allowClear
                  disabled={!watchedLibraryPlayer1Id}
                  loading={libraryLoading}
                  optionFilterProp="label"
                  options={libraryPartnerOptions}
                  placeholder={watchedLibraryPlayer1Id ? '搜索搭档' : '请先选择队员一'}
                />
              </Form.Item>
              <Form.Item
                label="队伍名称"
                name="teamName"
                rules={[{ required: true, message: '请填写队伍名称' }]}
              >
                <Input placeholder="例如：飞羽队" maxLength={120} />
              </Form.Item>
            </>
          ) : null}
        </Form>
        {!libraryLoading && libraryPlayers.length === 0 ? (
          <Button type="link" style={{ paddingInline: 0 }} onClick={() => router.push('/nicaiyixiahh/players')}>
            选手库为空，前往选手管理添加
          </Button>
        ) : null}
      </Modal>
      <Modal
        title="批量新增参赛选手"
        open={batchModalOpen}
        onCancel={() => setBatchModalOpen(false)}
        onOk={submitBatchPlayers}
        cancelText="取消"
        okText={batchTeam ? `导入 ${parsedTeamBatch.groups.length} 个团体、${parsedTeamBatch.rows.length} 人` : `新增 ${parsedBatchRows.length - batchErrorCount} 条`}
        okButtonProps={{ disabled: batchTeam ? !parsedTeamBatch.valid || !teamBatchFieldsValid || teamBatchParsing : !parsedBatchRows.length || batchErrorCount > 0 }}
        confirmLoading={batchSubmitting}
        width={1100}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Select
            value={batchEventId}
            onChange={(value) => {
              setBatchEventId(value);
              setBatchText('');
            }}
            options={[...eventOptions, ...teamCompetitions.map(team => ({ value: team.id, label: `团体赛 · ${team.name}` }))]}
            placeholder="选择参赛项目"
            style={{ width: '100%', maxWidth: 480 }}
          />
          {batchTeam ? <TeamRosterImportInput competition={batchTeam} text={batchText} onChange={setBatchText} token={token} onBusyChange={setTeamBatchParsing} onValidChange={setTeamBatchFieldsValid} /> : <>
          <Alert
            type={batchErrorCount ? 'error' : 'info'}
            showIcon
            message={batchFormatText}
            description="每行一条记录，字段可用空格、顿号、逗号或制表符分隔。"
          />
          {batchIgnoredNotice ? <Alert type="warning" showIcon title={batchIgnoredNotice} /> : null}
          {batchWarningRows.length ? <Alert type="warning" showIcon title={lenientWarningNotice(batchWarningRows.length)} /> : null}
          <Input.TextArea
            rows={8}
            value={batchText}
            onChange={(event) => setBatchText(event.target.value)}
            placeholder={
              selectedBatchEvent?.isDouble
                ? '例如：一队、张三、男、2024001、第一大学、计算机1班、13800000000、李四、男、2024002、第一大学、计算机1班、13900000000'
                : '例如：张三、男、2024001、第一大学、计算机1班、13800000000'
            }
          />
          <Table
            size="small"
            rowKey="key"
            columns={batchPreviewColumns}
            dataSource={parsedBatchRows}
            pagination={false}
            scroll={{ x: 1180, y: 260 }}
          />
          </>}
        </Space>
      </Modal>
      {id ? (
        <SocialPlayerImportModal
          competitionId={id}
          events={competition?.eventOptions ?? []}
          defaultEventId={competition?.eventOptions?.find((event) => event.id === eventIdFilter)?.id}
          open={socialModalOpen}
          token={token}
          onClose={() => setSocialModalOpen(false)}
          onImported={loadData}
        />
      ) : null}
      {id ? (
        <ExcelRosterImportModal
          competitionId={id}
          events={competition?.eventOptions ?? []}
          existingPlayers={players}
          fieldRules={competition?.registrationFieldRules ?? undefined}
          maxEventsPerPerson={competition?.maxRegistrationEvents ?? 2}
          allowCrossEvent={competition?.allowCrossEventRegistration ?? true}
          open={excelModalOpen}
          token={token}
          onClose={() => setExcelModalOpen(false)}
          onImported={loadData}
        />
      ) : null}
      {id ? (
        <RegistrationEditModal
          open={!!editingRegistrationId}
          registrationId={editingRegistrationId}
          basePath={`/admin/competitions/${id}/players`}
          token={token}
          events={competition?.eventOptions ?? []}
          fieldRules={competition?.fieldRules ?? competition?.registrationFieldRules ?? null}
          editDeadline={competition?.registrationEditDeadline}
          onClose={() => setEditingRegistrationId(null)}
          onSaved={async (result) => {
            setEditingRegistrationId(null);
            showRedrawPrompt(result);
            await loadData();
          }}
        />
      ) : null}
      <Modal
        title="新增参赛选手"
        open={formModalOpen}
        onCancel={() => setFormModalOpen(false)}
        onOk={submitPlayerForm}
        okText="保存"
        confirmLoading={formSubmitting}
        forceRender
        width={formIsDouble ? 720 : 480}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            label="参赛项目"
            name="eventId"
            rules={[{ required: true, message: '请选择参赛项目' }]}
          >
            <Select options={eventOptions} placeholder="选择参赛项目" />
          </Form.Item>
          {formEvent?.groupFields ? <GroupAdminFields fields={formEvent.groupFields} doubles={formIsDouble} /> : <>
          <Form.Item style={{ marginBottom: 12 }}>
            <Checkbox checked={formSocial} onChange={(e) => setFormSocial(e.target.checked)}>
              第三方人员（填写单位，无需学号、学院班级）
            </Checkbox>
          </Form.Item>
          <Typography.Text strong>{formIsDouble ? '队员一' : '选手信息'}</Typography.Text>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              columnGap: 12,
              marginTop: 8,
            }}
          >
            <Form.Item label="姓名" name="name" rules={[{ required: true, message: '请填写姓名' }]}>
              <Input placeholder="姓名" />
            </Form.Item>
            <Form.Item label="性别" name="gender" rules={[{ required: true, message: '请选择性别' }]}>
              <Select options={GENDER_OPTIONS} placeholder="性别" />
            </Form.Item>
            {formSocial ? null : (
              <Form.Item label="学号" name="studentId" rules={[{ required: true, message: '请填写学号' }]}>
                <Input placeholder="学号" />
              </Form.Item>
            )}
            <Form.Item
              label={formSocial ? '单位' : '学校'}
              name="school"
              rules={[{ required: true, message: formSocial ? '请填写单位' : '请填写学校' }]}
            >
              <Input placeholder={formSocial ? '单位' : '学校'} />
            </Form.Item>
            {formSocial ? null : (
              <Form.Item label="学院班级" name="className" rules={[{ required: true, message: '请填写学院班级' }]}>
                <Input placeholder="学院班级" />
              </Form.Item>
            )}
            <Form.Item label="联系方式" name="contact" rules={[{ required: true, message: '请填写联系方式' }]}>
              <Input placeholder="联系方式" />
            </Form.Item>
          </div>
          {formIsDouble ? (
            <>
              <Form.Item
                label={formSocial ? '队伍名称（选填）' : '队伍名称'}
                name="teamName"
                rules={[{ required: !formSocial, message: '请填写队伍名称' }]}
              >
                <Input placeholder="队伍名称" />
              </Form.Item>
              <Typography.Text strong>{formSocial ? '队友（单位同上）' : '队员二（搭档）'}</Typography.Text>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                  columnGap: 12,
                  marginTop: 8,
                }}
              >
                <Form.Item
                  label="搭档姓名"
                  name="partnerName"
                  rules={[{ required: true, message: '请填写搭档姓名' }]}
                >
                  <Input placeholder="搭档姓名" />
                </Form.Item>
                <Form.Item
                  label="搭档性别"
                  name="partnerGender"
                  rules={[{ required: true, message: '请选择搭档性别' }]}
                >
                  <Select options={GENDER_OPTIONS} placeholder="搭档性别" />
                </Form.Item>
                {formSocial ? null : (
                  <>
                    <Form.Item
                      label="搭档学号"
                      name="partnerStudentId"
                      rules={[{ required: true, message: '请填写搭档学号' }]}
                    >
                      <Input placeholder="搭档学号" />
                    </Form.Item>
                    <Form.Item
                      label="搭档学校"
                      name="partnerSchool"
                      rules={[{ required: true, message: '请填写搭档学校' }]}
                    >
                      <Input placeholder="搭档学校" />
                    </Form.Item>
                    <Form.Item
                      label="搭档学院班级"
                      name="partnerClassName"
                      rules={[{ required: true, message: '请填写搭档学院班级' }]}
                    >
                      <Input placeholder="搭档学院班级" />
                    </Form.Item>
                  </>
                )}
                <Form.Item
                  label="搭档联系方式"
                  name="partnerContact"
                  rules={[{ required: true, message: '请填写搭档联系方式' }]}
                >
                  <Input placeholder="搭档联系方式" />
                </Form.Item>
              </div>
            </>
          ) : null}
          </>}

        </Form>
      </Modal>
    </div>
  );
}
