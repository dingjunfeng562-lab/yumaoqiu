import { Controller, Get, Header, HttpException, HttpStatus, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PaymentLookupQueryDto } from './dto/payment.dto';
import { PaymentsService } from './payments.service';
import { OpcpayService } from './opcpay.service';

type LookupRequest = { ip?: string; headers: Record<string, string | string[] | undefined>; user?: { id?: string } };

const LOOKUP_WINDOW_MS = 10 * 60 * 1000;
const LOOKUP_LIMIT = 30;

// 选手端接口：不经过 RolesGuard（它会按管理员赛事归属校验 :competitionId）。
@Controller('payments')
export class PaymentsController {
  private lookups = new Map<string, { count: number; resetAt: number }>();

  constructor(private paymentsService: PaymentsService, private onlinePayments: OpcpayService) {}

  /** 公开缴费查询：姓名 + 联系方式。按 IP 限流，防止批量试探。 */
  @Get('lookup')
  lookup(@Query() query: PaymentLookupQueryDto, @Req() req: LookupRequest) {
    this.throttle(this.clientIp(req));
    return this.paymentsService.lookup(query.name, query.contact);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  myPayments(@Req() req: LookupRequest) {
    return this.paymentsService.myPayments(req.user?.id ?? '');
  }

  @Get('guest/:competitionId/:token')
  guestPayment(@Param('competitionId') competitionId: string, @Param('token') token: string) {
    return this.paymentsService.guestPayment(competitionId, token);
  }

  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  @Get('online/options/:competitionId')
  onlineOptions(@Param('competitionId') competitionId: string, @Req() req: { user: { id: string } }) {
    return this.onlinePayments.options(req.user.id, competitionId);
  }

  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  @Get('online/:registrationId')
  onlinePayment(@Param('registrationId') id: string, @Req() req: { user: { id: string } }) {
    return this.onlinePayments.view(req.user.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('online/:registrationId/purchase')
  onlinePurchase(@Param('registrationId') id: string, @Req() req: { user: { id: string } }) {
    return this.onlinePayments.start(req.user.id, id, 'purchase');
  }

  @UseGuards(JwtAuthGuard)
  @Post('online/:registrationId/consume')
  onlineConsume(@Param('registrationId') id: string, @Req() req: { user: { id: string } }) {
    return this.onlinePayments.start(req.user.id, id, 'consume');
  }

  // 游客没有登录态，凭报名编号（guestToken）读取/创建本人报名的缴费；服务端用报名记录
  // 派生稳定的商户 user_id，客户端不能指定用户、价格或扣减量。
  @Get('guest/:competitionId/:token/online/options')
  @Header('Cache-Control', 'private, no-store')
  guestOnlineOptions(@Param('competitionId') competitionId: string, @Param('token') token: string) {
    return this.onlinePayments.guestOptions(competitionId, token);
  }

  @Get('guest/:competitionId/:token/online/:registrationId')
  @Header('Cache-Control', 'private, no-store')
  guestOnlinePayment(
    @Param('competitionId') competitionId: string,
    @Param('token') token: string,
    @Param('registrationId') id: string,
  ) {
    return this.onlinePayments.guestView(competitionId, token, id);
  }

  @Post('guest/:competitionId/:token/online/:registrationId/purchase')
  guestOnlinePurchase(
    @Param('competitionId') competitionId: string,
    @Param('token') token: string,
    @Param('registrationId') id: string,
  ) {
    return this.onlinePayments.guestStart(competitionId, token, id, 'purchase');
  }

  @Post('guest/:competitionId/:token/online/:registrationId/consume')
  guestOnlineConsume(
    @Param('competitionId') competitionId: string,
    @Param('token') token: string,
    @Param('registrationId') id: string,
  ) {
    return this.onlinePayments.guestStart(competitionId, token, id, 'consume');
  }

  private clientIp(req: LookupRequest) {
    // nginx 用 $proxy_add_x_forwarded_for 追加真实来源，最后一段由 nginx 写入，不能被客户端伪造。
    const forwarded = req.headers['x-forwarded-for'];
    const chain = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '').split(',').map((ip) => ip.trim()).filter(Boolean);
    return chain[chain.length - 1] ?? req.ip ?? 'unknown';
  }

  private throttle(ip: string) {
    const now = Date.now();
    if (this.lookups.size > 5000) {
      for (const [key, value] of this.lookups) if (value.resetAt <= now) this.lookups.delete(key);
    }
    const entry = this.lookups.get(ip);
    if (!entry || entry.resetAt <= now) {
      this.lookups.set(ip, { count: 1, resetAt: now + LOOKUP_WINDOW_MS });
      return;
    }
    entry.count += 1;
    if (entry.count > LOOKUP_LIMIT) {
      throw new HttpException('查询过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}
