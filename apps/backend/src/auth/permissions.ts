import { ForbiddenException } from '@nestjs/common';
import { PhotoManagementRequestStatus, PhotoManagementTargetType, Prisma, Role } from '@prisma/client';

export const PERMISSION_OPTIONS = [
  { key: 'TOURNAMENTS', label: '创建和编辑赛事', group: '赛事' },
  { key: 'TOURNAMENT_ADMIN', label: '赛事审核、发布和归档', group: '赛事' },
  { key: 'PLAYERS', label: '选手管理与报名审核', group: '赛事' },
  { key: 'PAYMENTS', label: '缴费管理', group: '赛事' },
  { key: 'ORDERBOOK', label: '秩序册导出', group: '赛事' },
  { key: 'DATA_EXPORT', label: '赛程、成绩和报名数据导出', group: '赛事' },
  { key: 'EVENTS', label: '单项管理', group: '赛事' },
  { key: 'TEAMS', label: '团体赛管理', group: '赛事' },
  { key: 'DRAWS', label: '抽签编排与重抽审批', group: '赛事' },
  { key: 'SCHEDULING', label: '场地排程', group: '赛事' },
  { key: 'SCORING', label: '裁判分配与比赛记分管理', group: '赛事' },
  { key: 'MATCH_MANAGEMENT', label: '裁判员对局管理（改时间、场地、裁判、比分，结束与重开）', group: '赛事' },
  { key: 'PHOTOS', label: '赛事与活动图片、水印和二维码（审核开通）', group: '赛事' },
  { key: 'USERS', label: '管理下属账号', group: '账号' },
  { key: 'INVITES', label: '发放和管理邀请码', group: '账号' },
  { key: 'ANNOUNCEMENTS', label: '公告管理', group: '系统' },
  { key: 'AI_CONFIG', label: 'AI 助手配置', group: '系统' },
  { key: 'IMAGE_MODERATION', label: '图片审核配置', group: '系统' },
  { key: 'EMAIL', label: '邮件设置和赛事通知', group: '系统' },
  { key: 'DASHBOARD', label: '仪表盘（本人赛事与图片统计）', group: '系统' },
  { key: 'REGISTRATION', label: '个人赛事报名', group: '个人功能' },
  { key: 'REFEREE', label: '裁判扫码授权与执裁', group: '个人功能' },
  { key: 'PHOTO_UPLOAD', label: '图片员上传', group: '个人功能' },
] as const;
export type PermissionKey = typeof PERMISSION_OPTIONS[number]['key'];
export const PERMISSION_KEYS: string[] = PERMISSION_OPTIONS.map((item) => item.key);
export type PermissionUser = {
  role: Role;
  permissions?: Prisma.JsonValue;
  photoManagementRequests?: Array<{ targetType: PhotoManagementTargetType; targetId: string }>;
};

export const PHOTO_MANAGEMENT_APPROVAL = {
  where: { active: true, status: PhotoManagementRequestStatus.APPROVED },
  select: { targetType: true, targetId: true },
} satisfies Prisma.User$photoManagementRequestsArgs;

export const DEFAULT_PERMISSIONS: Record<Role, PermissionKey[]> = {
  ROOT: PERMISSION_OPTIONS.map((item) => item.key),
  // 管理员默认拥有赛事运营的整套功能，只保留四项平台级配置（赛事审核发布、
  // 公告、AI 配置、图片审核、邮件设置）给超级管理员；邀请码始终由角色固定授予。
  ADMIN: [
    'TOURNAMENTS', 'PLAYERS', 'PAYMENTS', 'ORDERBOOK', 'DATA_EXPORT', 'EVENTS', 'TEAMS',
    'DRAWS', 'SCHEDULING', 'SCORING', 'MATCH_MANAGEMENT', 'USERS', 'DASHBOARD',
    'REGISTRATION', 'REFEREE', 'PHOTO_UPLOAD',
  ],
  PLAYER: ['REGISTRATION'],
  REFEREE: ['REFEREE'],
  PHOTOGRAPHER: ['PHOTO_UPLOAD'],
};
export function effectivePermissions(user: PermissionUser): PermissionKey[] {
  if (user.role === Role.ROOT) return [...DEFAULT_PERMISSIONS.ROOT];
  const permissions = !Array.isArray(user.permissions)
    ? [...DEFAULT_PERMISSIONS[user.role]]
    : user.permissions.filter((value): value is PermissionKey => typeof value === 'string' && value !== 'PHOTOS' && PERMISSION_KEYS.includes(value));
  // 邀请码管理属于角色边界，不能靠权限把选手、裁判或图片员变成发码人。
  if (user.role === Role.ADMIN) {
    if (!permissions.includes('INVITES')) permissions.push('INVITES');
    if (user.photoManagementRequests?.length) permissions.push('PHOTOS');
    return permissions;
  }
  return permissions.filter((key) => key !== 'INVITES');
}
export function hasPermission(user: PermissionUser, ...keys: PermissionKey[]) {
  return user.role === Role.ROOT || keys.some((key) => effectivePermissions(user).includes(key));
}

export function approvedPhotoTargetIds(user: PermissionUser, targetType: PhotoManagementTargetType) {
  return user.role === Role.ADMIN
    ? (user.photoManagementRequests ?? []).filter((request) => request.targetType === targetType).map((request) => request.targetId)
    : [];
}

export function canManagePhotoTarget(user: PermissionUser, targetType: PhotoManagementTargetType, targetId: string) {
  return user.role === Role.ROOT || (
    user.role === Role.ADMIN && !!user.photoManagementRequests?.some(
      (request) => request.targetType === targetType && request.targetId === targetId,
    )
  );
}

export function assertCanManagePhotoTarget(user: PermissionUser, targetType: PhotoManagementTargetType, targetId: string) {
  if (!canManagePhotoTarget(user, targetType, targetId)) {
    throw new ForbiddenException('该赛事或活动的图片管理尚未审核开通');
  }
}

// 空集合表示仅超级管理员可用。未列出的控制器仍走各自的角色守卫。
export function requiredPermissions(controller: string, action: string, kind?: string): PermissionKey[] | undefined {
  const tournamentRead: PermissionKey[] = ['TOURNAMENTS', 'TOURNAMENT_ADMIN', 'PLAYERS', 'PAYMENTS', 'ORDERBOOK', 'DATA_EXPORT', 'EVENTS', 'TEAMS', 'DRAWS', 'SCHEDULING', 'SCORING', 'PHOTOS', 'EMAIL', 'DASHBOARD'];
  switch (controller) {
    case 'AuthController':
      if (['createRoot', 'createAdmin', 'updateUserRole', 'updateInviteQuota', 'setUserPermissions', 'getUserPermissions', 'permissionOptions'].includes(action)) return [];
      if (action === 'getInviteQuota') return ['INVITES'];
      if (action.toLowerCase().includes('invitecode')) return ['INVITES'];
      return ['USERS'];
    case 'TournamentsController':
      if (['findAll', 'findOne'].includes(action)) return tournamentRead;
      if (['create', 'uploadCover', 'update'].includes(action)) return ['TOURNAMENTS'];
      // 管理员可以删除自己创建的赛事（RolesGuard 会再校验归属），
      // 超级管理员不受赛事归属限制。
      if (action === 'remove') return ['TOURNAMENTS', 'TOURNAMENT_ADMIN'];
      // 大屏设置属于赛事编辑：能编辑赛事的人就能排布自己的大屏，赛事管理员同样可以调整。
      if (['getScreenSettings', 'updateScreenSettings'].includes(action)) return ['TOURNAMENTS', 'TOURNAMENT_ADMIN'];
      return ['TOURNAMENT_ADMIN'];
    case 'PlayersController': return ['PLAYERS'];
    case 'AdminCompetitionsController':
      if (action === 'listCompetitions') return tournamentRead;
      if (action === 'createPhotoAccess') return ['PHOTOS'];
      // 排名沿用控制器的管理员角色和赛事归属校验。
      if (action === 'getRankings' || action === 'updateRankings') return undefined;
      if (action === 'publishCompetition' || action === 'unpublishCompetition') return ['TOURNAMENT_ADMIN'];
      return ['PLAYERS'];
    case 'EventsController': return ['findOne', 'findByTournament'].includes(action) ? tournamentRead : ['EVENTS'];
    case 'ExportsController':
      if (action === 'listFiles') return ['ORDERBOOK', 'DATA_EXPORT'];
      return [action === 'download' && kind === 'orderbook' ? 'ORDERBOOK' : 'DATA_EXPORT'];
    case 'TeamCompetitionsController': return ['TEAMS'];
    case 'DrawsController': return ['getSecondStage', 'confirmSecondStage'].includes(action) ? ['DRAWS', 'REFEREE'] : ['DRAWS'];
    case 'SchedulingController': return ['SCHEDULING'];
    case 'CheckInController': return ['SCHEDULING', 'SCORING'];
    case 'ScoringController':
      if (['authorizeTournament', 'listAuthorizedTournaments', 'listRefereeMatches', 'listTournamentCourts', 'listCourtMatches', 'claimCourtMatch', 'getRefereeEncounter', 'getRefereeRoster', 'saveRefereeLineup', 'claimMatchAsReferee'].includes(action)) return ['REFEREE'];
      // 比赛结束签字开关、电子比分单与签名图片：只给有「裁判分配」权限的后台账号，裁判账号调不到。
      if ([
        'listAssignableReferees', 'getRefereeAccessCode', 'correctMatchScore', 'assignReferee', 'forfeitTeamMatch', 'refereeCourts', 'saveRefereeCourts', 'saveRefereeScanScope', 'revokeRefereeGrant',
        'getSignatureSetting', 'updateSignatureSetting', 'listTournamentScoreSheets', 'listMatchScoreSheets', 'downloadScoreSheetFile',
      ].includes(action)) return ['SCORING'];
      return ['SCORING', 'REFEREE'];
    case 'AdminPhotosController':
      if (action === 'listTournamentStats') return ['PHOTOS', 'DASHBOARD'];
      return ['listPhotoTargets', 'getPhotoTarget'].includes(action) ? undefined : ['PHOTOS'];
    case 'PhotoActivitiesController':
      if (['approve', 'reject', 'delete'].includes(action)) return [];
      return ['create', 'update'].includes(action) ? undefined : ['PHOTOS'];
    case 'PhotosController': return ['PHOTO_UPLOAD'];
    case 'AdminAnnouncementsController': return ['ANNOUNCEMENTS'];
    case 'AiConfigController': return ['AI_CONFIG'];
    case 'ImageModerationController': return ['IMAGE_MODERATION'];
    case 'AdminEmailController': return ['EMAIL'];
    // AI 对话用量是全平台数据，只有超级管理员能看。
    case 'UsageMetricsController': return [];
    // 直播管理（直播间、OBS 记分牌令牌、播放地址）仅限超级管理员。
    case 'BroadcastsController': return [];
    // 裁判员对局管理（赛事级对阵、时间、比分、结束状态与修改）：管理员默认有，只能管自己的赛事。
    case 'MatchManagementController': return ['MATCH_MANAGEMENT'];
    // 全服维护开关与维护页内容仅限超级管理员。
    case 'AdminMaintenanceController': return [];
    // 赛事统计跟着「仪表盘」权限；学校名称归并是全局数据，仅限超级管理员。
    case 'AdminStatisticsController': return action === 'tournamentStatistics' ? ['DASHBOARD'] : [];
    case 'RegistrationGroupsController': return action === 'list' ? tournamentRead : ['TOURNAMENTS'];
    case 'CompetitionsController': return ['REGISTRATION'];
    case 'AdminPaymentsController': return ['PAYMENTS'];
    default: return undefined;
  }
}
