import { Body, Controller, Get, Headers, HttpCode, Logger, Module, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { timingSafeEqual } from 'node:crypto';
import { UsersModule } from '../users/users.module.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { PurchasesService } from './purchases.service.js';
import { RevenueCatClient } from './revenuecat.client.js';

@Controller()
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get('store/products')
  products() {
    return this.purchases.products();
  }

  @Get('subscriptions/me')
  vip(@CurrentUser() user: User) {
    return this.purchases.vipStatus(user.id);
  }

  @Get('subscriptions/me/details')
  vipDetails(@CurrentUser() user: User) {
    return this.purchases.subscriptionDetails(user.id);
  }

  @Get('purchases/history')
  history(@CurrentUser() user: User) {
    return { items: this.purchases.history(user.id) };
  }

  /** Call after every purchase and restore. Never trust the client's "success" alone. */
  @Post('purchases/sync')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  sync(@CurrentUser() user: User) {
    return this.purchases.sync(user.id);
  }
}

/**
 * RevenueCat → backend webhook. Configure in RevenueCat: Integrations →
 * Webhooks, URL `<backend>/v1/webhooks/revenuecat`, Authorization header =
 * REVENUECAT_WEBHOOK_AUTH. Each event just triggers a re-sync from the REST
 * API, so the payload itself is never trusted for amounts.
 */
@Public()
@Controller('webhooks')
export class RevenueCatWebhookController {
  private readonly log = new Logger(RevenueCatWebhookController.name);
  private readonly seen = new Set<string>();

  constructor(
    private readonly purchases: PurchasesService,
    private readonly users: UsersRepository,
  ) {}

  @Post('revenuecat')
  @HttpCode(200)
  async revenuecat(
    @Headers('authorization') auth: string | undefined,
    @Body() body: { event?: { id?: string; type?: string; app_user_id?: string; transaction_id?: string; original_transaction_id?: string } },
  ) {
    const expected = process.env.REVENUECAT_WEBHOOK_AUTH ?? '';
    const given = auth ?? '';
    const ok =
      expected.length > 0 &&
      given.length === expected.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) throw new UnauthorizedException();

    const ev = body?.event;
    if (!ev?.id || this.seen.has(ev.id)) return { ok: true };
    this.seen.add(ev.id);
    const userId = ev.app_user_id;
    if (!userId || !this.users.findById(userId)) {
      this.log.log(`RevenueCat ${ev.type} for unknown user (ignored)`);
      return { ok: true };
    }
    // Re-sync handles REFUND / CANCELLATION / EXPIRATION / product changes:
    // vanished chip purchases are reversed and VIP is recomputed (revoked when it ended).
    const r = await this.purchases.sync(userId);
    if (ev.type === 'REFUND') {
      for (const t of [ev.transaction_id, ev.original_transaction_id]) if (t) this.purchases.refundTransaction(userId, t);
    }
    this.log.log(`RevenueCat ${ev.type}: synced, granted ${r.granted.length}`);
    return { ok: true };
  }
}

@Module({
  imports: [WalletModule, UsersModule, RealtimeModule],
  controllers: [PurchasesController, RevenueCatWebhookController],
  providers: [PurchasesService, RevenueCatClient],
  exports: [PurchasesService],
})
export class PurchasesModule {}
