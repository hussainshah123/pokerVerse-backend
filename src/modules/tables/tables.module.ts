import { Body, Controller, Get, HttpCode, Module, Param, Post, Query, UseGuards } from '@nestjs/common';
import { TableTemplatesService } from './table-templates.service.js';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import type { LobbyResponse } from '../../contracts/game.contracts.js';
import type { AffordabilityResponse } from '../../contracts/progression.contracts.js';
import { WalletService } from '../wallet/wallet.service.js';
import { RewardsModule, RewardsService } from '../rewards/rewards.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { SocialModule } from '../social/social.module.js';
import { UsersModule } from '../users/users.module.js';
import { TablesIntegration } from './tables-integration.service.js';
import { GameGateway } from './game.gateway.js';
import { TablesService } from './tables.service.js';
import { InvitesService } from './invites.service.js';
import { PresenceService } from './presence.service.js';

const stakes = z.enum(['micro', 'low', 'mid', 'high']);
const seatsNum = z.union([z.literal(2), z.literal(6), z.literal(9)]);
const quickPlaySchema = z.strictObject({
  kind: z.enum(['CASH', 'PRACTICE']).default('PRACTICE'),
  stakes: stakes.optional(),
  seats: seatsNum.optional(),
});
const privateSchema = z.strictObject({
  name: z.string().trim().min(3).max(32),
  smallBlind: z.number().int().min(5).max(10_000),
  maxSeats: seatsNum,
  pin: z.string().regex(/^\d{4,8}$/, 'PIN must be 4–8 digits').optional(),
});
const listQuery = z.strictObject({
  stakes: stakes.optional(),
  seats: z.enum(['2', '6', '9']).transform((v) => Number(v) as 2 | 6 | 9).optional(),
});
const tableId = z.string().min(1).max(64);
const inviteCodeParam = z.string().regex(/^[A-Za-z0-9]{6}$/);

@Controller('tables')
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  @Get()
  list(@Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.tables.listPublic(q);
  }

  @Get(':id')
  get(@CurrentUser() user: User, @Param('id', { schema: tableId }) id: string) {
    return this.tables.summaryOf(this.tables.get(id), user.id);
  }

  @Post('quick-play')
  @UseGuards(ThrottlerGuard)
  quickPlay(@CurrentUser() user: User, @Body({ schema: quickPlaySchema }) body: z.infer<typeof quickPlaySchema>) {
    return this.tables.quickPlay(user, body.kind, { stakes: body.stakes, seats: body.seats });
  }

  @Post('private')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  createPrivate(@CurrentUser() user: User, @Body({ schema: privateSchema }) body: z.infer<typeof privateSchema>) {
    return this.tables.createPrivate(user, body);
  }

  /** Shareable 6-char code, valid 24 h. Deep link: pokerverse://join/<code>. */
  @Post(':id/invite-link')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  inviteLink(@CurrentUser() user: User, @Param('id', { schema: tableId }) id: string) {
    return this.tables.createInviteLink(user, id);
  }
}

@Controller('invite-links')
export class InviteLinksController {
  constructor(private readonly tables: TablesService) {}

  @Get(':code')
  @UseGuards(ThrottlerGuard)
  preview(@Param('code', { schema: inviteCodeParam }) code: string) {
    return this.tables.previewInviteLink(code);
  }

  /** Grants access to the table (skips its PIN); then emit table:join. */
  @Post(':code/accept')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  accept(@CurrentUser() user: User, @Param('code', { schema: inviteCodeParam }) code: string) {
    return this.tables.acceptInviteLink(user, code);
  }
}

@Controller('wallet')
export class AffordabilityController {
  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
    private readonly rewards: RewardsService,
  ) {}

  /** Powers the app's "get chips" prompt. */
  @Get('affordability')
  affordability(@CurrentUser() user: User): AffordabilityResponse {
    const balance = this.wallet.getBalance(user.id).balance;
    const cheapest = this.tables.cheapestBuyIn();
    const ok = balance >= cheapest;
    const suggestions: AffordabilityResponse['suggestions'] = [];
    if (!ok) {
      if (this.rewards.status(user).available) suggestions.push('DAILY_REWARD');
      suggestions.push('MISSIONS', 'PRACTICE', 'STORE');
    }
    return {
      balance,
      cheapestBuyIn: cheapest,
      canAffordCheapestTable: ok,
      shortfall: Math.max(0, cheapest - balance),
      chipDebt: this.wallet.chipDebt(user.id),
      suggestions,
    };
  }
}

@Controller()
export class LobbyController {
  constructor(
    private readonly tables: TablesService,
    private readonly rewards: RewardsService,
    private readonly presence: PresenceService,
    private readonly invites: InvitesService,
    private readonly wallet: WalletService,
  ) {}

  /** Same data as the lobby:update socket feed, for first paint / polling fallback. */
  @Get('players/online')
  online() {
    return { onlineCount: this.presence.onlineCount(), players: this.presence.players() };
  }

  @Get('invites')
  myInvites(@CurrentUser() user: User) {
    return { received: this.invites.pendingFor(user.id), sent: this.invites.sentBy(user.id) };
  }

  @Get('lobby')
  lobby(@CurrentUser() user: User): LobbyResponse {
    return {
      modes: [
        { id: 'QUICK_PLAY', title: 'Quick Play', subtitle: '6-max Texas Hold’em', enabled: true },
        { id: 'PRACTICE', title: 'Practice', subtitle: 'Play bots with practice chips', enabled: true },
        { id: 'PRIVATE', title: 'Private Table', subtitle: 'Invite your friends', enabled: true },
        { id: 'SIT_AND_GO', title: 'Sit & Go', subtitle: '6 players, top 2 win chips', enabled: true },
        { id: 'TOURNAMENT', title: 'Tournaments', subtitle: 'Scheduled events, up to 9 players', enabled: true },
      ],
      tables: this.tables.listPublic(),
      dailyReward: this.rewards.status(user),
      canAffordCheapestTable: this.wallet.getBalance(user.id).balance >= this.tables.cheapestBuyIn(),
    };
  }

  @Get('hands')
  hands(@CurrentUser() user: User) {
    return this.tables.handsOf(user.id);
  }

  /** Replay: public action log + your own cards + cards shown at showdown. Participants only. */
  @Get('hands/:handId/replay')
  replay(@CurrentUser() user: User, @Param('handId', { schema: tableId }) handId: string) {
    return this.tables.replayFor(handId, user.id);
  }
}

@Module({
  imports: [WalletModule, RewardsModule, SocialModule, RealtimeModule, UsersModule],
  controllers: [TablesController, InviteLinksController, AffordabilityController, LobbyController],
  providers: [TablesService, TableTemplatesService, PresenceService, InvitesService, GameGateway, TablesIntegration],
  exports: [TablesService, TableTemplatesService, PresenceService],
})
export class TablesModule {}
