'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { Avatar, Button, Card, Checkbox, Dropdown, Form, Input, InputNumber, Modal, Popconfirm, Progress, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import type { MenuProps } from 'antd';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  LockOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  StopOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { apiFetch } from '@/lib/api';
import { PHOTO_MANAGEMENT_REVIEW_PAGE } from '@/lib/photo-management-access';
import { useCurrentRole } from '@/lib/use-current-role';

type UserRole = 'ROOT' | 'ADMIN' | 'REFEREE' | 'PLAYER' | 'PHOTOGRAPHER';

type UserItem = {
  id: string;
  username: string | null;
  email: string | null;
  name: string;
  role: UserRole;
  status: 'ACTIVE' | 'DISABLED';
  inviteCode: string | null;
  refereedMatchesCount?: number;
  createdAt: string;
  managerId?: string | null;
  staffInviteLimit?: number;
  staffInviteUsed?: number;
  staffInviteRemaining?: number;
  permissionsCustomized?: boolean;
};

type CreatableRole = 'ROOT' | 'ADMIN' | 'REFEREE' | 'PLAYER' | 'PHOTOGRAPHER';

type CreatedUserPayload = {
  username: string;
  email: string;
  password: string;
  role: CreatableRole;
};

const roleLabels: Record<UserRole, string> = {
  ROOT: '超级管理员',
  ADMIN: '管理员',
  REFEREE: '裁判',
  PLAYER: '选手',
  PHOTOGRAPHER: '图片上传员',
};

const roleColors: Record<UserRole, string> = {
  ROOT: 'red',
  ADMIN: 'blue',
  REFEREE: 'green',
  PLAYER: 'gold',
  PHOTOGRAPHER: 'purple',
};

const roleAvatarColors: Record<UserRole, string> = {
  ROOT: '#dc2626',
  ADMIN: '#2563eb',
  REFEREE: '#16a34a',
  PLAYER: '#d97706',
  PHOTOGRAPHER: '#7c3aed',
};

const ROLE_CREATE_ENDPOINT: Record<CreatableRole, string> = {
  ROOT: '/auth/users/root',
  ADMIN: '/auth/users/admin',
  REFEREE: '/auth/users/referee',
  PLAYER: '/auth/users/player',
  PHOTOGRAPHER: '/auth/users/photographer',
};

const usernamePattern = /^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_-]{1,19}$/;
const passwordRule = {
  pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[^\s\u4e00-\u9fa5]{8,32}$/,
  message: '密码需为 8-32 位，并同时包含大写字母、小写字母和数字，且不能包含空格或中文',
};

const statusLabels: Record<UserItem['status'], string> = {
  ACTIVE: '启用',
  DISABLED: '禁用',
};

const ROLE_FILTER_OPTIONS: Array<{ value: UserRole | 'ALL'; label: string }> = [
  { value: 'ALL', label: '全部角色' },
  { value: 'ROOT', label: '超级管理员' },
  { value: 'ADMIN', label: '管理员' },
  { value: 'REFEREE', label: '裁判' },
  { value: 'PLAYER', label: '选手' },
  { value: 'PHOTOGRAPHER', label: '图片上传员' },
];

export default function AdminUsersPage() {
  const { data: session } = useSession();
  const token = session?.user?.accessToken;
  const role = useCurrentRole();
  const [quotaTarget, setQuotaTarget] = useState<UserItem | null>(null);
  const [quotaLimit, setQuotaLimit] = useState(20);
  const [quotaSaving, setQuotaSaving] = useState(false);
  const [ownQuota, setOwnQuota] = useState<{ limit: number | null; used: number; remaining: number | null }>();
  const [permissionTarget, setPermissionTarget] = useState<UserItem | null>(null);
  const [permissionOptions, setPermissionOptions] = useState<Array<{ key: string; label: string; group: string }>>([]);
  const [permissionDefaults, setPermissionDefaults] = useState<Record<string, string[]>>({});
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
  const [customPermissions, setCustomPermissions] = useState(false);
  const [permissionSaving, setPermissionSaving] = useState(false);
  const currentUserId = (session?.user as { id?: string } | undefined)?.id;
  const [users, setUsers] = useState<UserItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetSubmitting, setResetSubmitting] = useState(false);
  const [resetTarget, setResetTarget] = useState<UserItem | null>(null);
  const [temporaryPassword, setTemporaryPassword] = useState<string | null>(null);
  const [passwordTargets, setPasswordTargets] = useState<UserItem[]>([]);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [passwordForm] = Form.useForm<{ newPassword: string }>();
  const [roleFilter, setRoleFilter] = useState<UserRole | 'ALL'>('ALL');
  const [keyword, setKeyword] = useState('');
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<UserItem | null>(null);
  const [renameSubmitting, setRenameSubmitting] = useState(false);
  const [roleOpen, setRoleOpen] = useState(false);
  const [roleTarget, setRoleTarget] = useState<UserItem | null>(null);
  const [roleSubmitting, setRoleSubmitting] = useState(false);
  const [form] = Form.useForm();
  const [renameForm] = Form.useForm();
  const [roleForm] = Form.useForm();

  const filteredUsers = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return users.filter((user) => {
      if (roleFilter !== 'ALL' && user.role !== roleFilter) return false;
      if (!query) return true;
      return [user.username, user.name, user.email, user.inviteCode]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query));
    });
  }, [keyword, roleFilter, users]);
  const activeCount = filteredUsers.filter((user) => user.status === 'ACTIVE').length;
  const disabledCount = filteredUsers.length - activeCount;
  const selectedCount = selectedUserIds.length;
  const selectedIds = new Set(selectedUserIds);
  const passwordSelection = users.filter(user => selectedIds.has(user.id) && user.id !== currentUserId && canManageUser(user));
  const searchableSelection = filteredUsers.filter(user => user.id !== currentUserId && canManageUser(user));
  const assignablePermissionOptions = useMemo(
    () => permissionOptions.filter((item) => item.key !== 'INVITES' && item.key !== 'PHOTOS'),
    [permissionOptions],
  );

  async function openPermissions(user: UserItem) {
    if (!token) return;
    try {
      const [catalog, saved] = await Promise.all([
        apiFetch<{ options: Array<{ key: string; label: string; group: string }>; defaults: Record<string, string[]> }>('/auth/permission-options', { token }),
        apiFetch<{ permissions: string[]; customized: boolean }>(`/auth/users/${user.id}/permissions`, { token }),
      ]);
      setPermissionOptions(catalog.options);
      setPermissionDefaults(catalog.defaults);
      setSelectedPermissions(saved.permissions.filter((key) => key !== 'INVITES' && key !== 'PHOTOS'));
      setCustomPermissions(saved.customized);
      setPermissionTarget(user);
    } catch (error) { message.error(error instanceof Error ? error.message : '加载功能权限失败'); }
  }

  async function savePermissions() {
    if (!token || !permissionTarget) return;
    setPermissionSaving(true);
    try {
      await apiFetch(`/auth/users/${permissionTarget.id}/permissions`, { method: 'PATCH', token, body: JSON.stringify({ permissions: customPermissions ? selectedPermissions : null }) });
      message.success('功能权限已保存，接口权限立即生效');
      window.dispatchEvent(new Event('permissions-updated'));
      setPermissionTarget(null);
      await loadUsers();
    } catch (error) { message.error(error instanceof Error ? error.message : '保存功能权限失败'); }
    finally { setPermissionSaving(false); }
  }

  function canManageUser(user: UserItem) {
    return role === 'ROOT' || (user.managerId === currentUserId && ['PLAYER', 'REFEREE', 'PHOTOGRAPHER'].includes(user.role));
  }

  function canCreateRole(value: string) {
    return role === 'ROOT' || ['PLAYER', 'REFEREE', 'PHOTOGRAPHER'].includes(value);
  }

  function confirmDelete(user: UserItem) {
    Modal.confirm({
      title: `确认删除账号「${user.username ?? user.email ?? '未命名'}」？`,
      content: '删除后该账号将无法登录，且此操作不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => deleteUser(user.id),
    });
  }

  function moreMenuItems(user: UserItem): NonNullable<MenuProps['items']> {
    const isSelf = user.id === currentUserId;
    const items: NonNullable<MenuProps['items']> = [
      { key: 'set-password', icon: <LockOutlined />, label: '设置密码' },
      { key: 'reset', icon: <LockOutlined />, label: '生成临时密码' },
      { key: 'rename', icon: <EditOutlined />, label: '修改昵称' },
    ];
    if (role === 'ROOT') {
      items.push({
        key: 'role',
        icon: <SafetyCertificateOutlined />,
        label: '修改角色',
        disabled: isSelf,
      });
      if (user.role !== 'ROOT') {
        items.push({
          key: 'permissions',
          icon: <SafetyCertificateOutlined />,
          label: '功能权限',
        });
        items.push({
          key: 'quota',
          icon: <TeamOutlined />,
          label: '分配余额',
        });
      }
    }
    items.push({ type: 'divider' });
    items.push({
      key: 'delete',
      icon: <DeleteOutlined />,
      label: '删除账号',
      danger: true,
      disabled: isSelf,
    });
    return items;
  }

  function handleMoreAction(user: UserItem, key: string) {
    switch (key) {
      case 'set-password':
        openPasswordForm([user]);
        break;
      case 'reset':
        setResetTarget(user);
        setTemporaryPassword(null);
        setResetOpen(true);
        break;
      case 'rename':
        openRename(user);
        break;
      case 'role':
        openRole(user);
        break;
      case 'permissions':
        void openPermissions(user);
        break;
      case 'quota':
        setQuotaTarget(user);
        setQuotaLimit(user.staffInviteLimit ?? 20);
        break;
      case 'delete':
        confirmDelete(user);
        break;
      default:
        break;
    }
  }

  async function saveQuota() {
    if (!token || !quotaTarget) return;
    setQuotaSaving(true);
    try {
      await apiFetch(`/auth/users/${quotaTarget.id}/invite-quota`, { method: 'PATCH', token, body: JSON.stringify({ limit: quotaLimit }) });
      message.success('邀请码余额已更新');
      setQuotaTarget(null);
      await loadUsers();
    } catch (error) { message.error(error instanceof Error ? error.message : '更新额度失败'); }
    finally { setQuotaSaving(false); }
  }

  const loadUsers = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const [data, quota] = await Promise.all([
        apiFetch<UserItem[]>('/auth/users', { token }),
        apiFetch<{ limit: number | null; used: number; remaining: number | null }>('/auth/invite-quota', { token }),
      ]);
      setUsers(data);
      setOwnQuota(quota);
      setSelectedUserIds((prev) => {
        const selectableIds = new Set(data.filter((user) => user.id !== currentUserId).map((user) => user.id));
        return prev.filter((id) => selectableIds.has(id));
      });
    } catch (error) {
      message.error(error instanceof Error ? error.message : '加载账号失败');
    } finally {
      setLoading(false);
    }
  }, [currentUserId, token]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadUsers();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadUsers]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSelectedUserIds([]);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [keyword, roleFilter]);

  useEffect(() => {
    if (!currentUserId) return;
    const timer = window.setTimeout(() => {
      setSelectedUserIds((prev) => prev.filter((id) => id !== currentUserId));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [currentUserId]);

  async function createUser(values: CreatedUserPayload) {
    if (!token) return;
    const endpoint = ROLE_CREATE_ENDPOINT[values.role];
    if (!endpoint) {
      message.error('未知的角色类型');
      return;
    }
    try {
      await apiFetch(endpoint, {
        method: 'POST',
        token,
        body: JSON.stringify({ username: values.username, email: values.email, password: values.password }),
      });
      message.success(`已创建${roleLabels[values.role]}账号`);
      setOpen(false);
      form.resetFields();
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建账号失败');
    }
  }

  async function deleteUser(id: string) {
    if (!token) return;
    try {
      await apiFetch(`/auth/users/${id}`, { method: 'DELETE', token });
      message.success('账号已删除');
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '删除账号失败');
    }
  }

  async function deleteSelectedUsers() {
    if (!token || selectedUserIds.length === 0) return;
    const ids = selectedUserIds.filter((id) => id !== currentUserId);
    if (!ids.length) {
      setSelectedUserIds([]);
      message.warning('请选择要删除的账号');
      return;
    }
    setBatchDeleting(true);
    try {
      const result = await apiFetch<{ deleted: number }>('/auth/users', {
        method: 'DELETE',
        token,
        body: JSON.stringify({ ids }),
      });
      message.success(`已删除 ${result.deleted} 个账号`);
      setSelectedUserIds([]);
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '批量删除账号失败');
    } finally {
      setBatchDeleting(false);
    }
  }

  async function updateStatus(user: UserItem, status: UserItem['status']) {
    if (!token) return;
    try {
      await apiFetch(`/auth/users/${user.id}/status`, {
        method: 'PATCH',
        token,
        body: JSON.stringify({ status }),
      });
      message.success(status === 'ACTIVE' ? '账号已启用' : '账号已禁用');
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '更新状态失败');
    }
  }

  function openRename(user: UserItem) {
    setRenameTarget(user);
    renameForm.setFieldsValue({ name: user.username ?? '' });
    setRenameOpen(true);
  }

  async function submitRename() {
    if (!token || !renameTarget) return;
    let values: { name: string };
    try {
      values = await renameForm.validateFields();
    } catch {
      return;
    }
    const nextName = values.name.trim();
    setRenameSubmitting(true);
    try {
      await apiFetch(`/auth/users/${renameTarget.id}/name`, {
        method: 'PATCH',
        token,
        body: JSON.stringify({ name: nextName }),
      });
      message.success('昵称已修改');
      setRenameOpen(false);
      setRenameTarget(null);
      renameForm.resetFields();
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '修改昵称失败');
    } finally {
      setRenameSubmitting(false);
    }
  }

  function openRole(user: UserItem) {
    setRoleTarget(user);
    roleForm.setFieldsValue({ role: user.role });
    setRoleOpen(true);
  }

  async function submitRole() {
    if (!token || !roleTarget) return;
    let values: { role: UserRole };
    try {
      values = await roleForm.validateFields();
    } catch {
      return;
    }
    setRoleSubmitting(true);
    try {
      await apiFetch(`/auth/users/${roleTarget.id}/role`, {
        method: 'PATCH',
        token,
        body: JSON.stringify({ role: values.role }),
      });
      message.success('已修改用户权限');
      setRoleOpen(false);
      setRoleTarget(null);
      roleForm.resetFields();
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '修改权限失败');
    } finally {
      setRoleSubmitting(false);
    }
  }

  async function resetPassword() {
    if (!token || !resetTarget) return;
    setResetSubmitting(true);
    try {
      const result = await apiFetch<{ temporaryPassword: string }>(`/auth/users/${resetTarget.id}/reset-password`, {
        method: 'POST',
        token,
      });
      setTemporaryPassword(result.temporaryPassword);
      message.success('临时密码已生成，请仅通过线下方式告知用户');
      await loadUsers();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '重置密码失败');
    } finally {
      setResetSubmitting(false);
    }
  }

  function openPasswordForm(targets: UserItem[]) {
    // 一次一个账号算一次 bcrypt，量太大容易撞网关超时：超过 100 个让管理员分批。
    if (targets.length > 100) {
      message.error(`一次最多设置 100 个账号的密码，当前选中 ${targets.length} 个，请分批操作`);
      return;
    }
    passwordForm.resetFields();
    setPasswordTargets(targets);
  }

  async function submitPasswords() {
    if (!token || !passwordTargets.length || passwordSubmitting) return;
    let values: { newPassword: string };
    try {
      values = await passwordForm.validateFields();
    } catch {
      return;
    }
    setPasswordSubmitting(true);
    try {
      const result = await apiFetch<{ updated: number }>('/auth/users/passwords', {
        method: 'POST',
        token,
        body: JSON.stringify({ userIds: passwordTargets.map(user => user.id), newPassword: values.newPassword }),
      });
      message.success(`已设置 ${result.updated} 个账号的密码`);
      setPasswordTargets([]);
      passwordForm.resetFields();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '设置密码失败');
    } finally {
      setPasswordSubmitting(false);
    }
  }

  const columns = [
    {
      title: '用户',
      key: 'user',
      width: 220,
      render: (_: unknown, row: UserItem) => {
        const name = row.username || row.name || row.email || '未命名';
        const initial = name.slice(0, 1).toUpperCase();
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <Avatar
              size={34}
              style={{
                background: roleAvatarColors[row.role],
                flex: 'none',
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              {initial}
            </Avatar>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Typography.Text strong ellipsis={{ tooltip: name }} style={{ fontSize: 13 }}>
                  {name}
                </Typography.Text>
                {row.id === currentUserId ? (
                  <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 10 }}>本人</Tag>
                ) : null}
              </div>
              <Typography.Text
                type="secondary"
                ellipsis={{ tooltip: row.email ?? '' }}
                style={{ display: 'block', fontSize: 12 }}
              >
                {row.email || '未填写邮箱'}
              </Typography.Text>
            </div>
          </div>
        );
      },
    },
    {
      title: '角色',
      dataIndex: 'role',
      key: 'role',
      width: 100,
      render: (value: UserRole) => <Tag color={roleColors[value]}>{roleLabels[value]}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 80,
      render: (value: UserItem['status']) => (
        <Tag color={value === 'ACTIVE' ? 'green' : 'red'}>{statusLabels[value]}</Tag>
      ),
    },
    {
      title: '邀请码',
      dataIndex: 'inviteCode',
      key: 'inviteCode',
      width: 140,
      render: (value: string | null) => value ? (
        <Typography.Text copyable={{ text: value }} style={{ fontSize: 12 }}>
          {value}
        </Typography.Text>
      ) : (
        <Typography.Text type="secondary">—</Typography.Text>
      ),
    },
    {
      title: '邀请码占用',
      key: 'staffQuota',
      width: 120,
      render: (_: unknown, row: UserItem) => {
        if (row.role !== 'ADMIN') return '—';
        const used = row.staffInviteUsed ?? 0;
        const limit = row.staffInviteLimit ?? 20;
        return (
          <div>
            <div style={{ color: '#475569', fontSize: 12 }}>{used} / {limit}</div>
            <Progress
              percent={limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0}
              showInfo={false}
              size="small"
              strokeColor={used >= limit ? '#dc2626' : '#2563eb'}
              style={{ marginTop: 2 }}
            />
          </div>
        );
      },
    },
    {
      title: '已裁场次',
      dataIndex: 'refereedMatchesCount',
      key: 'refereedMatchesCount',
      width: 90,
      render: (value: number | undefined, row: UserItem) =>
        row.role === 'REFEREE' ? (
          <Tag color={value ? 'blue' : 'default'}>{value ?? 0} 场</Tag>
        ) : (
          '—'
        ),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 130,
      render: (value: string) => {
        const date = new Date(value);
        return (
          <div style={{ fontSize: 12 }}>
            {date.toLocaleDateString('zh-CN')}
            <div style={{ color: '#94a3b8', fontSize: 11 }}>
              {date.toLocaleTimeString('zh-CN', { hour12: false })}
            </div>
          </div>
        );
      },
    },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_: unknown, row: UserItem) => {
        if (!canManageUser(row)) {
          return <Typography.Text type="secondary">只读</Typography.Text>;
        }
        const isSelf = row.id === currentUserId;
        return (
          <Space size={4} wrap>
            {row.status === 'ACTIVE' ? (
              <Button
                size="small"
                icon={<StopOutlined />}
                disabled={isSelf}
                title={isSelf ? '不能禁用自己的账号' : undefined}
                onClick={() => updateStatus(row, 'DISABLED')}
              >
                禁用
              </Button>
            ) : (
              <Button size="small" icon={<CheckCircleOutlined />} onClick={() => updateStatus(row, 'ACTIVE')}>
                启用
              </Button>
            )}
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                items: moreMenuItems(row),
                onClick: ({ key }) => handleMoreAction(row, key),
              }}
            >
              <Button size="small" icon={<MoreOutlined />}>更多</Button>
            </Dropdown>
          </Space>
        );
      },
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <Typography.Title level={3} style={{ margin: 0 }}>用户管理</Typography.Title>
          <Typography.Text type="secondary">
            管理超级管理员 / 管理员 / 裁判 / 选手 / 图片上传员账号，支持搜索、状态切换和密码重置。
          </Typography.Text>
        </div>
        <Space wrap>
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索用户名 / 邮箱 / 邀请码"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            style={{ width: 240 }}
          />
          <Select
            value={roleFilter}
            onChange={(value) => setRoleFilter(value)}
            options={ROLE_FILTER_OPTIONS.filter((item) => role === 'ROOT' || ['ALL', 'PLAYER', 'REFEREE', 'PHOTOGRAPHER'].includes(item.value))}
            style={{ width: 140 }}
          />
          <Popconfirm
            title={`确认删除选中的 ${selectedCount} 个账号？`}
            description="此操作不可恢复。"
            okText="确认删除"
            cancelText="取消"
            onConfirm={deleteSelectedUsers}
            disabled={selectedCount === 0}
          >
            <Button danger icon={<DeleteOutlined />} disabled={selectedCount === 0} loading={batchDeleting}>
              批量删除{selectedCount ? `(${selectedCount})` : ''}
            </Button>
          </Popconfirm>
          <Button icon={<LockOutlined />} disabled={!passwordSelection.length} onClick={() => openPasswordForm(passwordSelection)}>
            批量设置密码{passwordSelection.length ? ` (${passwordSelection.length})` : ''}
          </Button>
          <Button icon={<ReloadOutlined />} onClick={() => void loadUsers()} loading={loading}>刷新</Button>
          {role === 'ROOT' ? (
            <Button href={PHOTO_MANAGEMENT_REVIEW_PAGE} icon={<SafetyCertificateOutlined />}>图片管理申请</Button>
          ) : null}
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setOpen(true)}>新建账号</Button>
        </Space>
      </div>

      {role !== 'ROOT' && ownQuota ? (
        <Card
          size="small"
          title="邀请码余额"
          extra={<Tag color="blue">余额 {ownQuota.remaining ?? '—'}</Tag>}
        >
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>总额度</Typography.Text>
              <div style={{ fontSize: 20, fontWeight: 800, lineHeight: 1.2 }}>{ownQuota.limit ?? '—'}</div>
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>已占用</Typography.Text>
              <div style={{ fontSize: 20, fontWeight: 800, lineHeight: 1.2 }}>{ownQuota.used}</div>
            </div>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>余额</Typography.Text>
              <div style={{ fontSize: 20, fontWeight: 800, lineHeight: 1.2, color: '#2563eb' }}>
                {ownQuota.remaining ?? '—'}
              </div>
            </div>
          </div>
          <Progress
            percent={ownQuota.limit ? Math.min(100, Math.round((ownQuota.used / ownQuota.limit) * 100)) : 0}
            showInfo={false}
            strokeColor="#2563eb"
            style={{ marginTop: 12 }}
          />
          <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
            创建邀请码时按使用次数预扣余额，注册不再重复扣除；直接创建裁判/图片员账号占用 1 次。删除不返还。
          </Typography.Text>
        </Card>
      ) : null}

      <Card
        title={<span style={{ fontSize: 14, fontWeight: 700 }}>账号列表</span>}
        extra={
          <Space size={8} wrap>
            <Button size="small" disabled={!searchableSelection.length} onClick={() => setSelectedUserIds(searchableSelection.map(user => user.id))}>
              全选筛选结果
            </Button>
            <Typography.Text type="secondary">共 {filteredUsers.length} 个账号</Typography.Text>
            <Tag color="green">启用 {activeCount}</Tag>
            <Tag color="red">禁用 {disabledCount}</Tag>
          </Space>
        }
        styles={{ body: { padding: 0 } }}
      >
        <Table
          rowKey="id"
          loading={loading}
          dataSource={filteredUsers}
          rowSelection={{
            selectedRowKeys: selectedUserIds,
            onChange: (keys) => setSelectedUserIds(keys.map(String)),
            getCheckboxProps: (row) => ({
              disabled: row.id === currentUserId || !canManageUser(row),
              name: row.username ?? row.email ?? row.id,
            }),
          }}
          columns={columns}
          scroll={{ x: 1090 }}
          tableLayout="fixed"
          size="middle"
          pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
          locale={{ emptyText: '暂无账号' }}
        />
      </Card>

      <Modal title={permissionTarget ? `功能权限：${permissionTarget.username}` : '功能权限'} open={!!permissionTarget} onCancel={() => setPermissionTarget(null)} onOk={savePermissions} confirmLoading={permissionSaving} width={760} okText="保存权限">
        <Typography.Paragraph type="secondary">自定义功能不会扩大赛事归属范围，也不会重置邀请码余额。邀请码权限由角色固定：仅管理员和超级管理员拥有；修改角色会恢复角色默认权限。</Typography.Paragraph>
        {permissionTarget?.role === 'ADMIN' ? (
          <Space style={{ display: 'flex', marginBottom: 16 }}>
            <Typography.Text>图片管理按赛事和活动逐项审核</Typography.Text>
            <Link href={PHOTO_MANAGEMENT_REVIEW_PAGE} onClick={() => setPermissionTarget(null)}>查看审核</Link>
          </Space>
        ) : null}
        <Space style={{ marginBottom: 16 }}>
          <Switch checked={customPermissions} onChange={(checked) => { setCustomPermissions(checked); if (!checked && permissionTarget) setSelectedPermissions(permissionDefaults[permissionTarget.role] ?? []); }} />
          <Typography.Text>{customPermissions ? '自定义功能' : '使用角色默认权限'}</Typography.Text>
          {customPermissions && <Button onClick={() => setSelectedPermissions(assignablePermissionOptions.map((item) => item.key))}>全选</Button>}
          {customPermissions && <Button onClick={() => setSelectedPermissions([])}>清空</Button>}
        </Space>
        <Checkbox.Group value={selectedPermissions} disabled={!customPermissions} onChange={(keys) => setSelectedPermissions(keys as string[])} style={{ width: '100%' }}>
          {[...new Set(assignablePermissionOptions.map((item) => item.group))].map((group) => <div key={group} style={{ width: '100%', marginBottom: 16 }}>
            <Typography.Text strong>{group}</Typography.Text>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, marginTop: 10 }}>
              {assignablePermissionOptions.filter((item) => item.group === group).map((item) => <Checkbox key={item.key} value={item.key}>{item.label}</Checkbox>)}
            </div>
          </div>)}
        </Checkbox.Group>
      </Modal>
      <Modal title={quotaTarget ? `分配余额：${quotaTarget.username}` : '分配余额'} open={!!quotaTarget} onCancel={() => setQuotaTarget(null)} onOk={saveQuota} confirmLoading={quotaSaving}>
        <Typography.Paragraph>邀请码余额默认 20。当前已占用 {quotaTarget?.staffInviteUsed ?? 0} 次，删除账号或邀请码不会返还。总额度不能低于已占用数量。</Typography.Paragraph>
        <InputNumber aria-label="邀请码总额度" min={quotaTarget?.staffInviteUsed ?? 0} max={2147483647} precision={0} value={quotaLimit} onChange={(value) => setQuotaLimit(value ?? 0)} style={{ width: '100%' }} />
      </Modal>
      <Modal title="新建账号" open={open} onCancel={() => setOpen(false)} onOk={() => form.submit()} destroyOnHidden>
        <Form form={form} layout="vertical" onFinish={createUser} initialValues={{ role: 'REFEREE' }}>
          <Form.Item name="role" label="角色" rules={[{ required: true }]} extra="管理员只能创建自己的选手、裁判和图片员账号。直接创建裁判/图片员账号会占用邀请码余额，删除不返还。">
            <Select
              options={[
                { value: 'ROOT', label: '超级管理员 · 查看全部并分配管理员名额' },
                { value: 'ADMIN', label: '管理员 · 管理自己的赛事和选手，导出秩序册' },
                { value: 'REFEREE', label: '裁判 · 仅可记分,无后台权限' },
                { value: 'PLAYER', label: '选手 · 仅可查看本人报名信息' },
                { value: 'PHOTOGRAPHER', label: '图片上传员 · 仅可进入赛事图片上传页' },
              ].filter((item) => canCreateRole(item.value))}
            />
          </Form.Item>
          <Form.Item
            name="username"
            label="用户名"
            rules={[
              { required: true, message: '请输入用户名' },
              {
                pattern: usernamePattern,
                message: '用户名需为 2-20 位中文、字母、数字、下划线或连字符，首字符需为中文或字母',
              },
            ]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="email"
            label="邮箱"
            rules={[
              { required: true, message: '请输入邮箱' },
              { type: 'email', message: '邮箱格式不正确' },
            ]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[
              { required: true, message: '请输入密码' },
              passwordRule,
            ]}
          >
            <Input.Password />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={roleTarget ? `修改角色：${roleTarget.username || roleTarget.email}` : '修改角色'}
        open={roleOpen}
        onOk={submitRole}
        onCancel={() => {
          setRoleOpen(false);
          setRoleTarget(null);
          roleForm.resetFields();
        }}
        confirmLoading={roleSubmitting}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary">
          超级管理员可将该用户调整为任意角色(包括超级管理员)。角色变更会恢复该角色的默认功能权限，在后端即时生效;对方刷新页面或重新登录后,前端显示与菜单权限同步更新。
        </Typography.Paragraph>
        <Form form={roleForm} layout="vertical">
          <Form.Item name="role" label="角色" rules={[{ required: true, message: '请选择角色' }]}>
            <Select
              options={(Object.keys(roleLabels) as UserRole[]).map((r) => ({
                value: r,
                label: roleLabels[r],
              }))}
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={renameTarget ? `修改昵称：${renameTarget.username || renameTarget.email}` : '修改昵称'}
        open={renameOpen}
        onOk={submitRename}
        onCancel={() => {
          setRenameOpen(false);
          setRenameTarget(null);
          renameForm.resetFields();
        }}
        confirmLoading={renameSubmitting}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary">
          超级管理员修改昵称不消耗用户本人的改名次数。昵称在所有用户中唯一，且会同步为登录用户名。
        </Typography.Paragraph>
        <Form form={renameForm} layout="vertical">
          <Form.Item
            name="name"
            label="新昵称"
            rules={[
              { required: true, message: '请输入新昵称' },
              {
                pattern: usernamePattern,
                message: '昵称需为 2-20 位中文、字母、数字、下划线或连字符，首字符需为中文或字母',
              },
            ]}
          >
            <Input maxLength={20} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={passwordTargets.length === 1 ? `设置 ${passwordTargets[0].username || passwordTargets[0].email || '账号'} 的密码` : '批量设置密码'}
        open={passwordTargets.length > 0}
        onOk={submitPasswords}
        onCancel={() => {
          if (passwordSubmitting) return;
          setPasswordTargets([]);
          passwordForm.resetFields();
        }}
        confirmLoading={passwordSubmitting}
        okText="保存密码"
        destroyOnHidden
      >
        {passwordTargets.length > 1 && (
          <Typography.Paragraph>将选中的 {passwordTargets.length} 个账号设置为同一个新密码。</Typography.Paragraph>
        )}
        <Form form={passwordForm} layout="vertical" preserve={false}>
          <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: '请输入新密码' }, passwordRule]}>
            <Input.Password autoComplete="new-password" maxLength={32} disabled={passwordSubmitting} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={resetTarget ? `为 ${resetTarget.email || resetTarget.username} 生成临时密码` : '生成临时密码'}
        open={resetOpen}
        onCancel={() => {
          setResetOpen(false);
          setResetTarget(null);
          setTemporaryPassword(null);
        }}
        onOk={resetPassword}
        confirmLoading={resetSubmitting}
        okText="生成临时密码"
        destroyOnHidden
      >
        <Typography.Paragraph>
          系统将生成一次性临时密码，并要求用户下次登录后立即修改。
        </Typography.Paragraph>
        {temporaryPassword ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-bold text-amber-700">
            临时密码：{temporaryPassword}
          </div>
        ) : null}
      </Modal>
    </Space>
  );
}
