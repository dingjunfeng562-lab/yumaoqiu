import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OnlineRegistrationPayment, EntrantType, PaymentCollectionMethod, PaymentStatus, Prisma, RegistrationStatus } from '@prisma/client';
import type { opcpay, Purchase } from 'opcpay';
import { PrismaService } from '../prisma/prisma.service';
import { legacyGroupId } from '../registration-groups/registration-groups.service';
import { eventDisplayLabel } from '../common/entrant';
import { teamCompetitionLabel } from '../common/team-competition-label';
import { FeeKind, FeeSetting, feeAmount, feeKindForEvent, lockPaymentRegistration, ONLINE_CASH_NOTE, ONLINE_QUOTA_NOTE, registrationDisplayName } from './payment-rules';
import { configuredOption, priceInFen, purchaseExpiry, quotaBalance, readOnlineRules } from './opcpay-rules';
import { resolveGuestSubject, TEAM_SUBJECT_PREFIX } from './guest-token';

const CHECK_MS = 15_000;
const LEASE_MS = 240_000;
const REVIEW_AFTER_MS = 48 * 60 * 60_000;

// TypeScript's CommonJS output rewrites import() to require(), which cannot load
// the SDK's ESM entry point with top-level await. Keep this fixed import native.
const importOpcpay = new Function('return import("opcpay")') as () => Promise<typeof import('opcpay')>;
type Db = Prisma.TransactionClient;

type OnlinePaymentView = {
  status: 'AVAILABLE' | 'PROCESSING' | 'AWAITING_PAYMENT' | 'SETTLED' | 'REVIEW';
  purchaseUrl: string | null;
  canPurchase: boolean;
  canConsume: boolean;
  entitlementUnavailable: boolean;
  remaining: number | null;
  quotaUnit: string | null;
  quotaAmount: number | null;
  priceFen?: number;
  // 二维码剩余有效秒数，前端据此显示支付倒计时。
  expiresIn: number | null;
};

/**
 * 付款人身份。登录用户直接用登录态里的用户 ID；游客没有登录态，用报名记录 ID 派生一个
 * 服务端稳定的商户 user_id（`guest_` 前缀），客户端无法指定。callbackQuery 让游客付款后
 * 回到能读状态的缴费页。
 */
type Payer = {
  userId: string;
  competitionRegistration?: Prisma.CompetitionRegistrationWhereInput;
  callbackQuery?: string;
};

/** 在线缴费的目标：单项报名，或团体赛的一支队伍。 */
type Target = {
  kind: 'REGISTRATION' | 'TEAM';
  key: string;
  eventId: string;
  tournamentId: string;
  groupId: string;
  feeKind: FeeKind;
  feeFen: number;
  payable: boolean;
  online: boolean;
  entrantType: EntrantType;
  displayName: string;
  itemName: string;
  paid: boolean;
  teamId?: string;
};

const GUEST_PREFIX = 'guest_';
const TEAM_PREFIX = TEAM_SUBJECT_PREFIX;
const TEAM_USER_PREFIX = 'team_';

@Injectable()
export class OpcpayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OpcpayService.name);
  private readonly rules = readOnlineRules(process.env.OPCPAY_RULES);
  private client?: Promise<opcpay>;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private cachedCatalog?: { until: number; result: ReturnType<OpcpayService['readCatalog']> };

  constructor(private readonly db: PrismaService) {}

  get enabled() {
    return this.hasKey && process.env.OPCPAY_ENABLED === 'true' && this.rules.length > 0;
  }

  hasConfiguredGroup(groupId: string) {
    return this.enabled && this.rules.some((rule) => rule.groupId === groupId);
  }

  async validateGroupSettings(groupId: string, setting: FeeSetting) {
    if (!this.hasConfiguredGroup(groupId)) throw new BadRequestException('本组暂未配置支付宝套餐');
    const catalog = await this.catalog();
    if (!catalog?.caps.transaction_query) throw new ServiceUnavailableException('暂时无法核验一人付套餐或查单能力');
    for (const kind of ['SINGLES', 'DOUBLES', 'TEAM'] as const) {
      const amount = feeAmount(setting, kind);
      if (!amount) continue;
      const rules = this.rules.filter((rule) => rule.groupId === groupId && rule.feeKind === kind);
      if (rules.length !== 1 || (rules[0].quotaUnit && !catalog.caps.consumption) ||
          !configuredOption(catalog.product, rules[0], amount, true)) {
        const label = kind === 'SINGLES' ? '单打' : kind === 'DOUBLES' ? '双打' : '团体赛';
        throw new BadRequestException(`${label}收费缺少适用的支付宝套餐`);
      }
    }
  }

  private get hasKey() {
    return !!process.env.opcpay_api_key?.trim();
  }

  onModuleInit() {
    if (!this.hasKey) return;
    this.timer = setInterval(() => void this.reconcile(), CHECK_MS);
    this.timer.unref();
    void this.reconcile();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private provider() {
    return this.client ??= importOpcpay().then(({ opcpay: Client }) => new Client());
  }

  private async readCatalog() {
    const pay = await this.provider();
    const [availability, product] = await Promise.all([pay.capabilities(), pay.product()]);
    const caps = availability.capabilities;
    if (!availability.provider_configured || !caps.purchase_entry || !caps.entitlement_query ||
        product.capability_status !== 'ENABLED' || !Array.isArray(product.charging_options)) return null;
    return { caps, product };
  }

  private catalog() {
    const now = Date.now();
    if (!this.cachedCatalog || this.cachedCatalog.until <= now) {
      const result = this.readCatalog().catch(() => null);
      this.cachedCatalog = { until: now + 30_000, result };
    }
    return this.cachedCatalog.result;
  }

  private async target(db: Db, payer: Payer, id: string): Promise<Target | null> {
    if (id.startsWith(TEAM_PREFIX)) return this.teamTarget(db, id.slice(TEAM_PREFIX.length));
    const row = await db.registration.findFirst({
      where: { id, competitionRegistration: payer.competitionRegistration ?? { id: '__none__' } },
      include: {
        event: { include: { tournament: { select: { isPublished: true } } } },
        competitionRegistration: { select: { status: true } },
        player1: { select: { name: true } },
        player2: { select: { name: true } },
      },
    });
    if (!row) return null;
    const { tournamentId, entrantType, type } = row.event;
    const groupId = row.event.groupId ?? legacyGroupId(tournamentId, entrantType);
    const setting = await db.tournamentPaymentSetting.findUnique({
      where: { tournamentId_groupId: { tournamentId, groupId } },
    });
    const feeKind = feeKindForEvent(type);
    const feeFen = feeAmount(setting, feeKind);
    const payable = row.status === RegistrationStatus.APPROVED && row.event.tournament.isPublished &&
      row.competitionRegistration?.status === RegistrationStatus.APPROVED && row.paymentStatus === PaymentStatus.UNPAID && feeFen > 0;
    return {
      kind: 'REGISTRATION', key: row.id, eventId: row.eventId, tournamentId, groupId, feeKind, feeFen,
      payable, online: setting?.collectionMethod === PaymentCollectionMethod.ONLINE,
      entrantType, displayName: registrationDisplayName(row), itemName: eventDisplayLabel(row.event),
      paid: row.paymentStatus === PaymentStatus.PAID,
    };
  }

  private async teamTarget(db: Db, teamId: string): Promise<Target | null> {
    const team = await db.team.findFirst({
      where: { id: teamId },
      include: { teamCompetition: { include: { tournament: { select: { isPublished: true } } } } },
    });
    if (!team) return null;
    const competition = team.teamCompetition;
    const tournamentId = competition.tournamentId;
    const groupId = competition.groupId ?? legacyGroupId(tournamentId, competition.entrantType);
    const setting = await db.tournamentPaymentSetting.findUnique({
      where: { tournamentId_groupId: { tournamentId, groupId } },
    });
    const feeFen = feeAmount(setting, 'TEAM');
    const payable = competition.tournament.isPublished && team.paymentStatus === PaymentStatus.UNPAID && feeFen > 0;
    return {
      kind: 'TEAM', key: `${TEAM_PREFIX}${team.id}`, eventId: competition.id, tournamentId, groupId,
      feeKind: 'TEAM', feeFen, payable, online: setting?.collectionMethod === PaymentCollectionMethod.ONLINE,
      entrantType: competition.entrantType, displayName: team.name, itemName: teamCompetitionLabel(competition.name),
      teamId: team.id, paid: team.paymentStatus === PaymentStatus.PAID,
    };
  }

  private async offer(target: Target) {
    if (!this.enabled || !target.payable || !target.online) return null;
    const rules = this.rules.filter((rule) => rule.groupId === target.groupId && rule.feeKind === target.feeKind);
    if (rules.length !== 1) return null;
    const [rule] = rules;
    const catalog = await this.catalog();
    if (!catalog || (rule.quotaUnit && !catalog.caps.consumption)) return null;
    const sku = configuredOption(catalog.product, rule, target.feeFen, catalog.caps.transaction_query);
    return sku ? { rule, ...sku, canVerifyPurchase: catalog.caps.transaction_query } : null;
  }

  private userPayer(userId: string): Payer {
    return { userId, competitionRegistration: { userId } };
  }

  /**
   * 游客身份来自服务端校验过的报名编号（guestToken）或查询页签发的短期凭证，
   * 不接受客户端自报的 ID。团体赛以 `team:<队伍ID>` 为主体，客户端同样不能指定。
   */
  private async guestContext(competitionId: string, token: string) {
    const subject = await resolveGuestSubject(this.db, competitionId, token);
    if (!subject) throw new NotFoundException('报名记录不存在');
    const payer: Payer = subject.kind === 'TEAM'
      ? { userId: `${TEAM_USER_PREFIX}${subject.id}`, callbackQuery: `&token=${encodeURIComponent(token)}` }
      : {
        userId: `${GUEST_PREFIX}${subject.id}`,
        competitionRegistration: { id: subject.id, userId: null },
        callbackQuery: `&token=${encodeURIComponent(token)}`,
      };
    return { payer, subject };
  }

  async guestPayer(competitionId: string, token: string): Promise<Payer> {
    return (await this.guestContext(competitionId, token)).payer;
  }

  async options(userId: string, tournamentId: string) {
    return this.optionsFor(this.userPayer(userId), tournamentId);
  }

  async guestOptions(competitionId: string, token: string) {
    const { payer, subject } = await this.guestContext(competitionId, token);
    if (!this.enabled) return { ids: [] as string[] };
    if (subject.kind === 'TEAM') {
      const target = await this.teamTarget(this.db, subject.id);
      if (!target?.payable) return { ids: [] as string[] };
      const existing = await this.findPayment(payer, target.key);
      return { ids: existing || await this.offer(target) ? [target.key] : [] };
    }
    return this.optionsFor(payer, competitionId);
  }

  private async optionsFor(payer: Payer, tournamentId: string) {
    if (!this.enabled) return { ids: [] as string[] };
    const rows = await this.db.registration.findMany({
      where: {
        event: { tournamentId },
        competitionRegistration: { ...(payer.competitionRegistration ?? { id: '__none__' }), status: RegistrationStatus.APPROVED },
        paymentStatus: PaymentStatus.UNPAID,
      },
      select: { id: true },
    });
    const ids = await Promise.all(rows.map(async ({ id }) => {
      const target = await this.target(this.db, payer, id);
      if (!target?.payable) return null;
      const existing = await this.findPayment(payer, id);
      return existing || await this.offer(target) ? id : null;
    }));
    return { ids: ids.filter((id): id is string => id !== null) };
  }

  async view(userId: string, id: string): Promise<OnlinePaymentView> {
    return this.viewFor(this.userPayer(userId), id);
  }

  async guestView(competitionId: string, token: string, id: string): Promise<OnlinePaymentView> {
    const { payer, subject } = await this.guestContext(competitionId, token);
    if (subject.kind === 'TEAM' && id !== `${TEAM_PREFIX}${subject.id}`) throw new NotFoundException('未找到报名项目');
    return this.viewFor(payer, id);
  }

  private async viewFor(payer: Payer, id: string): Promise<OnlinePaymentView> {
    if (!this.enabled) throw new NotFoundException('线上缴费暂未开放');
    const target = await this.target(this.db, payer, id);
    if (!target) throw new NotFoundException('未找到报名项目');
    const found = await this.findPayment(payer, id);
    // 链接已过期又没付钱：当成没有进行中的订单，选手可以重新生成付款入口。
    const payment = found && this.expiredPurchase(found) ? null : found;
    const offer = payment ? null : await this.offer(target);
    if (!payment && !offer) throw new NotFoundException('本项目暂未开放线上缴费');
    const payable = payment ? this.sameTarget(payment, target) : target.payable;
    const quotaUnit = payment?.quotaUnit ?? offer?.rule.quotaUnit ?? null;
    const quotaAmount = payment?.quotaAmount ?? offer?.rule.quotaAmount ?? null;
    let canPurchase = payable && !!offer?.canVerifyPurchase && !payment?.purchaseAt && !payment?.consumeAt && !payment?.reviewReason;
    let canConsume = false;
    let entitlementUnavailable = false;
    let remaining: number | null = null;
    if (quotaAmount && payable && !payment?.purchaseAt && !payment?.consumeAt && !payment?.reviewReason) {
      const access = await this.quotaAccess(payer.userId, quotaUnit, quotaAmount).catch(() => null);
      remaining = quotaBalance(access, quotaUnit);
      canConsume = remaining !== null && remaining >= quotaAmount && access?.access_granted === true;
      canPurchase = canPurchase && remaining !== null && remaining < quotaAmount;
      entitlementUnavailable = remaining === null || (remaining >= quotaAmount && !canConsume);
    }
    const purchaseUrl = payable && !payment?.consumeAt && !payment?.reviewReason && !payment?.tradeNo &&
      (!payment?.purchaseExpiresAt || payment.purchaseExpiresAt.getTime() > Date.now())
      ? payment?.purchaseUrl ?? null : null;
    const expiresIn = purchaseUrl && payment?.purchaseExpiresAt
      ? Math.max(0, Math.floor((payment.purchaseExpiresAt.getTime() - Date.now()) / 1000)) : null;
    return {
      status: payment?.settledAt && target.paid ? 'SETTLED'
        : payment?.reviewReason || !payable || payment?.settledAt ? 'REVIEW'
        : purchaseUrl ? 'AWAITING_PAYMENT' : payment ? 'PROCESSING' : 'AVAILABLE',
      purchaseUrl, canPurchase, canConsume, entitlementUnavailable, remaining, quotaUnit, quotaAmount,
      priceFen: payment?.priceFen ?? offer?.price, expiresIn,
    };
  }

  async start(userId: string, id: string, action: 'purchase' | 'consume') {
    return this.startFor(this.userPayer(userId), id, action);
  }

  async guestStart(competitionId: string, token: string, id: string, action: 'purchase' | 'consume') {
    const { payer, subject } = await this.guestContext(competitionId, token);
    if (subject.kind === 'TEAM' && id !== `${TEAM_PREFIX}${subject.id}`) throw new NotFoundException('未找到报名项目');
    return this.startFor(payer, id, action);
  }

  private async startFor(payer: Payer, id: string, action: 'purchase' | 'consume') {
    if (!this.enabled) throw new NotFoundException('线上缴费暂未开放');
    const target = await this.target(this.db, payer, id);
    if (!target) throw new NotFoundException('未找到报名项目');
    if (!target.payable) throw new ConflictException('报名项目当前不可线上缴费');
    let existing = await this.findPayment(payer, id);
    if (existing && this.expiredPurchase(existing)) {
      await this.clearExpiredPurchase(existing);
      existing = await this.findPayment(payer, id);
    }
    if (existing && (existing.reviewReason || existing.settledAt || !this.sameTarget(existing, target))) {
      throw new ConflictException('请联系组委会核对本项缴费');
    }
    if (existing?.consumeAt || (action === 'purchase' && existing?.purchaseAt)) return { accepted: true };
    const offer = await this.offer(target);
    if (!offer) throw new ServiceUnavailableException('当前套餐不可用于此报名，请联系组委会');
    if (action === 'purchase' && !offer.canVerifyPurchase) throw new ServiceUnavailableException('当前暂无法核验线上订单');
    if (action === 'consume' && existing?.purchaseAt) throw new ConflictException('购买正在核验，本项目会自动核销');
    const { quotaUnit, quotaAmount } = offer.rule;
    if (quotaAmount) {
      const unit = quotaUnit ?? null;
      const access = await this.quotaAccess(payer.userId, unit, quotaAmount).catch(() => null);
      const remaining = quotaBalance(access, unit);
      if (remaining === null) throw new ServiceUnavailableException('暂时无法核验支付宝权益，请稍后再试');
      if (action === 'consume' && (remaining < quotaAmount || access?.access_granted !== true)) {
        throw new ConflictException('暂未确认有足够权益，请刷新后再试');
      }
      if (action === 'purchase' && remaining >= quotaAmount) {
        throw new ConflictException('当前无需购买或权益暂无法确认，请刷新后再试');
      }
    } else if (action === 'consume') {
      throw new ConflictException('当前套餐不支持权益抵扣');
    }

    await this.db.$transaction(async (tx) => {
      if (target.kind === 'TEAM') await tx.$queryRaw`SELECT id FROM Team WHERE id = ${target.teamId} FOR UPDATE`;
      else await lockPaymentRegistration(tx, id);
      const current = await this.target(tx, payer, id);
      if (!current?.payable || current.feeFen !== target.feeFen || current.groupId !== target.groupId ||
          current.eventId !== target.eventId) throw new ConflictException('报名费用已变动，请刷新');
      const saved = await tx.onlineRegistrationPayment.findUnique({ where: { registrationId: id } });
      if (saved && (!this.sameTarget(saved, current) || saved.reviewReason || saved.settledAt ||
          saved.skuId !== offer.option.sku_id || saved.quotaUnit !== (quotaUnit ?? null) ||
          saved.quotaAmount !== (quotaAmount ?? null))) throw new ConflictException('请联系组委会核对本项缴费');
      if (saved && (saved.consumeAt || action === 'purchase' && saved.purchaseAt)) return;
      if (!current.online) throw new ConflictException('本组已切换为手动缴费，请刷新');
      if (action === 'consume' && saved?.purchaseAt) {
        throw new ConflictException('购买正在核验，本项目会自动核销');
      }
      const now = new Date();
      const state = { [action === 'purchase' ? 'purchaseAt' : 'consumeAt']: now, nextCheckAt: now };
      if (saved) {
        await tx.onlineRegistrationPayment.update({ where: { id: saved.id }, data: state });
      } else {
        await tx.onlineRegistrationPayment.create({ data: {
          registrationId: id, userId: payer.userId, eventId: target.eventId, tournamentId: target.tournamentId,
          groupId: target.groupId, feeFen: target.feeFen, skuId: offer.option.sku_id,
          priceVersion: offer.option.price_version, priceFen: offer.price, quotaUnit, quotaAmount,
          callbackUrl: `https://ydysyumao.cn/competitions/${encodeURIComponent(target.tournamentId)}/payment?online=${encodeURIComponent(id)}${payer.callbackQuery ?? ''}`,
          ...state,
        } });
      }
    });
    void this.reconcile();
    return { accepted: true };
  }

  private findPayment(payer: Payer, registrationId: string) {
    return this.db.onlineRegistrationPayment.findFirst({ where: { registrationId, userId: payer.userId } });
  }

  /** 付款入口已过期、且没有任何付款迹象的尝试。 */
  private expiredPurchase(payment: OnlineRegistrationPayment) {
    return !payment.tradeNo && !payment.consumeAt && !payment.settledAt && !payment.reviewReason &&
      !!payment.purchaseAt && !!payment.purchaseExpiresAt && payment.purchaseExpiresAt.getTime() <= Date.now();
  }

  /**
   * 丢弃过期的购买入口。先向一人付确认原业务编号仍未付款，避免把已支付订单丢掉；
   * 确认未付后才删除本地记录，重新下单会生成新的业务编号。
   */
  private async clearExpiredPurchase(payment: OnlineRegistrationPayment) {
    const pay = await this.provider();
    let status: string;
    try {
      status = (await pay.transactionQuery({
        user_id: payment.userId, idempotency_key: `registration-purchase-${payment.id}`,
      })).status;
    } catch (error) {
      if (this.errorStatus(error) !== 404) throw new ServiceUnavailableException('暂时无法核验上一笔订单，请稍后再试');
      status = 'NONE';
    }
    if (status === 'PAID' || status === 'REFUNDED') {
      throw new ConflictException('上一笔订单已支付，正在核销，请稍后刷新');
    }
    if (status === 'UNKNOWN') {
      throw new ConflictException('上一笔订单还在确认中，请稍后刷新或联系组委会');
    }
    await this.db.onlineRegistrationPayment.deleteMany({
      where: { id: payment.id, settledAt: null, tradeNo: null, consumeAt: null, reviewReason: null },
    });
  }

  /** 后台核销重放时，用已保存的付款人重建归属条件；游客只能匹配到仍未绑定账号的报名。 */
  private paymentPayer(payment: OnlineRegistrationPayment): Payer {
    if (payment.userId.startsWith(TEAM_USER_PREFIX)) return { userId: payment.userId };
    if (!payment.userId.startsWith(GUEST_PREFIX)) {
      return { userId: payment.userId, competitionRegistration: { userId: payment.userId } };
    }
    return {
      userId: payment.userId,
      competitionRegistration: { userId: null, registrations: { some: { id: payment.registrationId } } },
    };
  }

  private async quotaAccess(userId: string, unit: string | null, amount: number) {
    const pay = await this.provider();
    return pay.access(userId, unit === 'COUNT' ? 1 : amount);
  }

  private sameTarget(payment: OnlineRegistrationPayment, target: Awaited<ReturnType<OpcpayService['target']>>) {
    return !!target?.payable && target.key === payment.registrationId && target.eventId === payment.eventId &&
      target.groupId === payment.groupId && target.tournamentId === payment.tournamentId && target.feeFen === payment.feeFen;
  }

  private async reconcile() {
    if (!this.hasKey || this.running) return;
    this.running = true;
    try {
      const now = new Date();
      const queued = await this.db.onlineRegistrationPayment.findMany({
        where: { nextCheckAt: { lte: now }, settledAt: null, reviewReason: null },
        orderBy: { nextCheckAt: 'asc' }, take: 8,
      });
      await Promise.all(queued.map(async (payment) => {
        const lease = new Date(Date.now() + LEASE_MS);
        const claimed = await this.db.onlineRegistrationPayment.updateMany({
          where: { id: payment.id, nextCheckAt: payment.nextCheckAt, settledAt: null, reviewReason: null },
          data: { nextCheckAt: lease },
        });
        if (!claimed.count) return;
        try {
          await this.reconcilePayment(payment);
        } catch (error) {
          // SDK exceptions carry upstream response payloads. Keep logs free of credentials and payloads.
          this.logger.warn(`Online payment ${payment.id} pending (${this.errorStatus(error) ?? 'transport or database'})`);
          const started = payment.consumeAt ?? payment.purchaseAt;
          if (started && !payment.consumeConfirmedAt && !payment.tradeNo) await this.checkAge(payment, started);
        } finally {
          await this.db.onlineRegistrationPayment.updateMany({
            where: { id: payment.id, nextCheckAt: lease, settledAt: null, reviewReason: null },
            data: { nextCheckAt: new Date(Date.now() + CHECK_MS) },
          });
        }
      }));
    } catch {
      this.logger.warn('Online payment reconciliation temporarily unavailable');
    } finally {
      this.running = false;
    }
  }

  private async reconcilePayment(payment: OnlineRegistrationPayment) {
    if (payment.consumeAt) return this.reconcileConsumption(payment);
    if (!payment.purchaseAt) return;
    const pay = await this.provider();
    const idempotencyKey = `registration-purchase-${payment.id}`;
    if (!payment.purchaseUrl) {
      let response: Purchase | undefined;
      const catalog = await this.catalog();
      try {
        if (catalog?.caps.purchase_request_query) {
          const original = await pay.purchaseQuery(payment.userId, idempotencyKey);
          if (original.user_id !== payment.userId || original.idempotency_key !== idempotencyKey) {
            return this.review(payment.id, '购买记录不匹配');
          }
          if (original.response.status === 'READY' || original.response.status === 'FAILED') {
            response = original.response as Purchase;
          }
        }
      } catch (error) {
        if (this.errorStatus(error) !== 404) throw error;
      }
      if (!response) {
        if (Date.now() - payment.purchaseAt.getTime() >= REVIEW_AFTER_MS) return this.checkAge(payment, payment.purchaseAt);
        const target = await this.target(this.db, this.paymentPayer(payment), payment.registrationId);
        if (!this.sameTarget(payment, target)) return this.review(payment.id, '报名状态或费用已变更');
        const offer = target && await this.offer(target);
        if (!offer || offer.option.sku_id !== payment.skuId || offer.option.price_version !== payment.priceVersion ||
            offer.price !== payment.priceFen) return this.review(payment.id, '套餐或价格需要核对');
        response = await pay.purchase({ userId: payment.userId, idempotencyKey, skuId: payment.skuId, callbackURL: payment.callbackUrl });
      }
      if (response.status === 'FAILED') return this.review(payment.id, '购买入口创建失败');
      if (response.status !== 'READY') return this.checkAge(payment, payment.purchaseAt);
      const option = response.charging_option;
      const url = this.purchaseLink(response);
      if (response.idempotency_key !== idempotencyKey || !url || !option || option.sku_id !== payment.skuId ||
          option.price_version !== payment.priceVersion || priceInFen(option) !== payment.priceFen ||
          (payment.quotaAmount
            ? option.billing_mode !== 'QUANTITY' || option.quota_unit !== payment.quotaUnit || (option.quota_amount ?? 0) < payment.quotaAmount
            : option.billing_mode !== 'ONE_TIME' && option.billing_mode !== 'ONE_TIME_DURATION')) {
        return this.review(payment.id, '购买入口套餐或金额不匹配');
      }
      await this.db.onlineRegistrationPayment.update({ where: { id: payment.id }, data: {
        purchaseUrl: url, purchaseExpiresAt: purchaseExpiry(response.expire_time),
      } });
      return;
    }

    const catalog = await this.catalog();
    if (!catalog?.caps.transaction_query) return this.checkAge(payment, payment.purchaseAt);
    const result = await pay.transactionQuery({ user_id: payment.userId, idempotency_key: idempotencyKey });
    if (!result.project_id || payment.projectId && result.project_id !== payment.projectId ||
        result.user_id !== payment.userId || result.idempotency_key !== idempotencyKey) {
      return this.review(payment.id, '交易与购买记录不匹配');
    }
    if (result.status === 'REFUNDED') return this.review(payment.id, '支付宝交易已退款');
    if (result.status !== 'PAID' || !result.trade_no || !result.checked_at || !result.status_source) {
      return this.checkAge(payment, payment.purchaseAt);
    }
    const checkedAt = new Date(result.checked_at);
    if (!Number.isFinite(checkedAt.getTime()) || checkedAt < payment.purchaseAt) return this.checkAge(payment, payment.purchaseAt);
    try {
      await this.db.onlineRegistrationPayment.update({
        where: { id: payment.id }, data: { projectId: result.project_id, checkedAt, tradeNo: result.trade_no },
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') return this.review(payment.id, '支付宝交易已关联其他报名');
      throw error;
    }
    if (payment.quotaAmount) {
      const access = await this.quotaAccess(payment.userId, payment.quotaUnit, payment.quotaAmount);
      const remaining = quotaBalance(access, payment.quotaUnit);
      if (remaining === null || remaining < payment.quotaAmount || !access.access_granted) return this.checkAge(payment, payment.purchaseAt);
      await this.db.$transaction(async (tx) => {
        if (payment.registrationId.startsWith(TEAM_PREFIX)) {
          await tx.$queryRaw`SELECT id FROM Team WHERE id = ${payment.registrationId.slice(TEAM_PREFIX.length)} FOR UPDATE`;
        } else {
          await lockPaymentRegistration(tx, payment.registrationId);
        }
        const target = await this.target(tx, this.paymentPayer(payment), payment.registrationId);
        const now = new Date();
        await tx.onlineRegistrationPayment.updateMany({
          where: { id: payment.id, consumeAt: null, settledAt: null, reviewReason: null },
          data: this.sameTarget(payment, target)
            ? { consumeAt: now, nextCheckAt: now }
            : { reviewReason: '已核验付款，报名状态或费用已变更', nextCheckAt: null },
        });
      });
      return;
    }
    const access = await pay.access(payment.userId);
    if (access.decision !== 'ALLOW' || !access.access_granted) return this.checkAge(payment, payment.purchaseAt);
    if (access.requires_consumption) return this.review(payment.id, '已核验付款，套餐需要另行核销');
    return this.settle(payment, ONLINE_CASH_NOTE, payment.priceFen);
  }

  private async reconcileConsumption(payment: OnlineRegistrationPayment) {
    if (payment.quotaUnit === 'COUNT' && payment.quotaAmount !== 1) {
      return this.review(payment.id, '次数套餐每项仅能核销 1 次，请人工核对');
    }
    const unit = payment.quotaUnit === 'COUNT' ? '次' : '积分';
    const note = `${ONLINE_QUOTA_NOTE} ${payment.quotaAmount}${unit}`;
    if (payment.consumeConfirmedAt) return this.settle(payment, note, 0);
    const pay = await this.provider();
    const idempotencyKey = `registration-consume-${payment.id}`;
    const reason = `报名权益抵扣 ${payment.registrationId}`;
    let result = await pay.consumption(payment.userId, idempotencyKey).catch((error) => {
      if (this.errorStatus(error) === 404) return null;
      throw error;
    });
    if (!result || result.status === 'UNKNOWN') {
      if (Date.now() - payment.consumeAt!.getTime() >= REVIEW_AFTER_MS) return this.checkAge(payment, payment.consumeAt!);
      const target = await this.target(this.db, this.paymentPayer(payment), payment.registrationId);
      if (!this.sameTarget(payment, target)) return this.review(payment.id, '已请求核销，报名状态或费用已变更');
      const catalog = await this.catalog();
      if (!catalog?.caps.consumption || catalog.product.quota_unit !== payment.quotaUnit || !payment.quotaAmount) {
        return this.checkAge(payment, payment.consumeAt!);
      }
      result = await pay.consume({ userId: payment.userId, idempotencyKey, amount: payment.quotaAmount, reason });
    }
    if (result.status === 'FAILED') return this.review(payment.id, '权益核销失败，请核对');
    if (result.status !== 'SUCCEEDED' || result.confirmed !== true) return this.checkAge(payment, payment.consumeAt!);
    if (result.idempotency_key !== idempotencyKey || result.consumed !== payment.quotaAmount ||
        result.quota_unit !== payment.quotaUnit) return this.review(payment.id, '核销回执的编号、数量或单位不匹配');
    await this.db.onlineRegistrationPayment.update({ where: { id: payment.id }, data: { consumeConfirmedAt: new Date() } });
    return this.settle(payment, note, 0);
  }

  private async settle(payment: OnlineRegistrationPayment, note: string, cashFen: number) {
    await this.db.$transaction(async (tx) => {
      const target = await this.target(tx, this.paymentPayer(payment), payment.registrationId);
      if (target?.kind === 'TEAM') await tx.$queryRaw`SELECT id FROM Team WHERE id = ${target.teamId} FOR UPDATE`;
      else await lockPaymentRegistration(tx, payment.registrationId);
      const current = await this.target(tx, this.paymentPayer(payment), payment.registrationId);
      if (!current || !this.sameTarget(payment, current)) {
        await tx.onlineRegistrationPayment.updateMany({
          where: { id: payment.id, settledAt: null }, data: { reviewReason: '已核验，但报名状态或费用已变更', nextCheckAt: null },
        });
        return;
      }
      const settledAt = new Date();
      const claimed = await tx.onlineRegistrationPayment.updateMany({
        where: { id: payment.id, settledAt: null, reviewReason: null }, data: { settledAt, nextCheckAt: null },
      });
      if (!claimed.count) return;
      if (current.kind === 'TEAM') {
        await tx.team.update({ where: { id: current.teamId }, data: {
          paymentStatus: PaymentStatus.PAID, paidAmount: cashFen, paidAt: settledAt,
          paymentConfirmedById: null, paymentNote: note,
        } });
      } else {
        await tx.registration.update({ where: { id: payment.registrationId }, data: {
          paymentStatus: PaymentStatus.PAID, paidAmount: cashFen, paidAt: settledAt,
          paymentConfirmedById: null, paymentNote: note,
        } });
      }
      await tx.paymentLog.create({ data: {
        tournamentId: current.tournamentId, entrantType: current.entrantType,
        registrationId: current.kind === 'REGISTRATION' ? payment.registrationId : null,
        teamId: current.kind === 'TEAM' ? current.teamId : null,
        targetName: current.displayName.slice(0, 191),
        itemName: current.itemName.slice(0, 120), fromStatus: PaymentStatus.UNPAID,
        toStatus: PaymentStatus.PAID, amount: cashFen, note, operatorName: '一人付',
      } });
    });
  }

  async notices(tournamentId: string) {
    if (!this.hasKey) return { active: false, receipts: [], reviews: [] };
    const [receipts, reviews] = await Promise.all([
      this.db.onlineRegistrationPayment.findMany({
        where: { tournamentId, settledAt: { not: null } },
        select: { id: true, registrationId: true, settledAt: true },
        orderBy: [{ settledAt: 'desc' }, { id: 'desc' }], take: 50,
      }),
      this.db.onlineRegistrationPayment.findMany({
        where: { tournamentId, reviewReason: { not: null } },
        select: { id: true, registrationId: true, reviewReason: true, tradeNo: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50,
      }),
    ]);
    return { active: true, receipts, reviews };
  }

  private async checkAge(payment: OnlineRegistrationPayment, started: Date) {
    if (Date.now() - started.getTime() < REVIEW_AFTER_MS) return;
    // 付款窗口已过期且没有任何付款迹象：停止轮询但保留可重试状态，选手任何时候回来
    // 都能重新生成二维码；不再转人工，否则过期订单会把选手永久卡住。
    if (payment.purchaseExpiresAt && payment.purchaseExpiresAt.getTime() <= Date.now() &&
        !payment.tradeNo && !payment.consumeAt) {
      await this.db.onlineRegistrationPayment.updateMany({
        where: { id: payment.id, settledAt: null, tradeNo: null, reviewReason: null },
        data: { nextCheckAt: null },
      });
      return;
    }
    await this.review(payment.id, '等待核验超时，请人工核对');
  }

  private review(id: string, reviewReason: string) {
    return this.db.onlineRegistrationPayment.updateMany({ where: { id, settledAt: null }, data: { reviewReason, nextCheckAt: null } });
  }

  /**
   * 付款入口链接。一人付的 purchase_url 现在直接返回 alipays:// 深链，扫码用的
   * purchase_qr_code 才是 https 地址；优先存可扫码的 https 链接，只有深链时也接受。
   */
  private purchaseLink(response: Pick<Purchase, 'purchase_url' | 'purchase_qr_code'>) {
    for (const candidate of [response.purchase_qr_code, response.purchase_url]) {
      if (!candidate) continue;
      try {
        const url = new URL(candidate);
        if (url.username || url.password) continue;
        if (url.protocol === 'https:' || url.protocol === 'alipays:') return url.href;
      } catch {
        // try the next candidate
      }
    }
    return null;
  }

  private errorStatus(error: unknown) {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? status : null;
  }
}
