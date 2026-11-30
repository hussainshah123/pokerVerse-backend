import { BadRequestException, Controller, Get, Module, Req, UseGuards } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AdsService } from './ads.service.js';

@Controller('ads')
export class AdsController {
  constructor(private readonly ads: AdsService) {}

  @Get('status')
  status(@CurrentUser() user: User) {
    return this.ads.status(user.id);
  }

  /**
   * AdMob server-side verification callback. Configure in AdMob: ad unit →
   * Server-side verification → `<backend>/v1/ads/admob/ssv`; the app sets the
   * SSV user id (or custom data) to the PokerVerse user id.
   */
  @Public()
  @Get('admob/ssv')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async ssv(@Req() req: { originalUrl?: string; url: string }) {
    const url = req.originalUrl ?? req.url;
    const q = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    const r = await this.ads.handleCallback(q);
    if (!r.ok) throw new BadRequestException(r.error);
    return { ok: true, credited: r.credited, ...(r.reason ? { reason: r.reason } : {}) };
  }
}

@Module({
  imports: [WalletModule, UsersModule],
  controllers: [AdsController],
  providers: [AdsService],
  exports: [AdsService],
})
export class AdsModule {}
