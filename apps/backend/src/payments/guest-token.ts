import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';

// 查询报名后签发的短期凭证：姓名 + 联系方式匹配即视为本人，凭证只用于这一条游客报名
// （或一支队伍）的缴费查看/下单；30 分钟有效，不能当长期报名编号使用。
const PREFIX = 'glt_';
export const GUEST_LINK_TTL_MS = 30 * 60_000;
export const TEAM_SUBJECT_PREFIX = 'team:';

function signingKey() {
  return process.env.JWT_SECRET ?? process.env.REGISTRATION_IDENTITY_KEY ?? '';
}

function sign(payload: string) {
  return createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

export type GuestSubject =
  | { kind: 'REGISTRATION'; id: string }
  | { kind: 'TEAM'; id: string };

/** subjectId 是报名记录 ID，或团体赛的 `team:<队伍ID>`。 */
export function signGuestLink(competitionId: string, subjectId: string, now = Date.now()) {
  const payload = `${PREFIX}${(now + GUEST_LINK_TTL_MS).toString(36)}.${competitionId}.${subjectId}`;
  return `${payload}.${sign(payload)}`;
}

/** 校验查询凭证，返回 subjectId；过期、被篡改或签名不符时返回 null。 */
export function verifyGuestLink(competitionId: string, token: string | null | undefined, now = Date.now()): string | null {
  if (!token?.startsWith(PREFIX)) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [head, competition, subjectId] = parts;
  if (competition !== competitionId || !subjectId) return null;
  const expires = Number.parseInt(head.slice(PREFIX.length), 36);
  if (!Number.isSafeInteger(expires) || expires <= now) return null;
  const payload = token.slice(0, token.lastIndexOf('.'));
  const provided = Buffer.from(token.slice(token.lastIndexOf('.') + 1));
  const expected = Buffer.from(sign(payload));
  return provided.length === expected.length && timingSafeEqual(provided, expected) ? subjectId : null;
}

/**
 * 游客编排：先按报名编号（guestToken）找报名，再按查询页签发的短期凭证找报名或队伍。
 * 两种情况都只接受尚未绑定登录账号的报名；队伍按赛事归属校验。
 */
export async function resolveGuestSubject(
  db: PrismaService,
  competitionId: string,
  token: string,
): Promise<GuestSubject | null> {
  const direct = token ? await db.competitionRegistration.findFirst({
    where: { competitionId, guestToken: token, userId: null },
    select: { id: true },
  }) : null;
  if (direct) return { kind: 'REGISTRATION', id: direct.id };

  const signed = verifyGuestLink(competitionId, token);
  if (!signed) return null;
  if (signed.startsWith(TEAM_SUBJECT_PREFIX)) {
    const teamId = signed.slice(TEAM_SUBJECT_PREFIX.length);
    if (!teamId) return null;
    const team = await db.team.findFirst({
      where: { id: teamId, teamCompetition: { tournamentId: competitionId } },
      select: { id: true },
    });
    return team ? { kind: 'TEAM', id: team.id } : null;
  }
  const registration = await db.competitionRegistration.findFirst({
    where: { id: signed, competitionId, userId: null },
    select: { id: true },
  });
  return registration ? { kind: 'REGISTRATION', id: registration.id } : null;
}
