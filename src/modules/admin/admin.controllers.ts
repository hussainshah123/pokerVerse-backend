import { Body, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { TABLE_SHAPES, TABLE_STYLE_PRESETS, TABLE_TRIMS } from '../../contracts/game.contracts.js';
import { WALLET_TX_TYPES } from '../wallet/wallet.service.js';
import { AdminCommunityService } from './admin-community.service.js';
import { AdminEconomyService, MAX_ADJUSTMENT, MAX_GRANT } from './admin-economy.service.js';
import { AdminGamesService } from './admin-games.service.js';
import { AdminMetricsService } from './admin-metrics.service.js';
import { AdminPlayersService } from './admin-players.service.js';
import { AdminSettingsService } from './admin-settings.service.js';
import { AdminController, CurrentAdmin, RequirePermission, type AdminPrincipal } from './core/admin-auth.guard.js';
import { pageQuery } from './core/pagination.js';

// ------------------------------------------------------------------ schemas --

const id = z.string().trim().min(1).max(64);
const uuid = z.uuid();
const reason = z.string().trim().min(3).max(500);
const playerReason = z.string().trim().min(5).max(500);
const ts = z.coerce.number().int().nonnegative();
const idemKey = z.string().regex(/^[A-Za-z0-9_.:-]{8,100}$/, '8–100 chars of A-Z a-z 0-9 _ . : -');
const category = z.enum(['CHEATING', 'COLLUSION', 'ABUSIVE_CHAT', 'BAD_NAME', 'SPAM', 'FRAUD', 'OTHER']);
const platform = z.enum(['ANDROID', 'IOS', 'WEB', 'UNKNOWN']);
const method = z.enum(['GUEST', 'EMAIL', 'GOOGLE', 'APPLE']);
const reasonBody = z.strictObject({ reason });
const daysQuery = (def: number, max: number) => z.strictObject({ days: z.coerce.number().int().min(1).max(max).default(def) });

const playersQuery = z.strictObject({
  ...pageQuery,
  q: z.string().trim().max(254).optional(),
  platform: platform.optional(),
  method: method.optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'BANNED', 'DELETED']).optional(),
  guest: z.stringbool().optional(),
  vip: z.stringbool().optional(),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
  sort: z.enum(['createdAt', 'lastSeenAt', 'balance']).optional(),
});
const suspendSchema = z.strictObject({ reason: playerReason, durationHours: z.number().int().min(1).max(90 * 24), category: category.optional() });
const banSchema = z.strictObject({ reason: playerReason, category: category.optional() });
const noteSchema = z.strictObject({ text: z.string().trim().min(1).max(2000) });

const tableKind = z.enum(['CASH', 'PRACTICE', 'PRIVATE', 'TOURNAMENT']);
const tablesQuery = z.strictObject({ ...pageQuery, kind: tableKind.optional(), status: z.string().max(16).optional(), q: z.string().trim().max(64).optional() });
const closeSchema = z.strictObject({ mode: z.enum(['AFTER_HAND', 'NOW']), reason });
const kickSchema = z.strictObject({ userId: id, reason });
const chips = z.number().int().positive().max(100_000_000);
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Colour must be #RRGGBB');
const templateFields = {
  name: z.string().trim().min(3).max(40),
  maxSeats: z.union([z.literal(2), z.literal(6), z.literal(9)]),
  smallBlind: chips,
  bigBlind: chips,
  minBuyIn: chips,
  maxBuyIn: chips,
  turnSeconds: z.number().int().min(5).max(120).nullable().optional(),
  seeded: z.boolean().optional(),
  enabled: z.boolean().optional(),
  design: z
    .strictObject({
      preset: z.enum(TABLE_STYLE_PRESETS).optional(),
      shape: z.enum(TABLE_SHAPES).optional(),
      feltColor: hexColor.optional(),
      railColor: hexColor.optional(),
      trim: z.enum(TABLE_TRIMS).optional(),
    })
    .nullable()
    .optional(),
  reason: reason.optional(),
};
const createTemplateSchema = z.strictObject(templateFields);
const updateTemplateSchema = z
  .strictObject({
    name: templateFields.name.optional(),
    maxSeats: templateFields.maxSeats.optional(),
    smallBlind: chips.optional(),
    bigBlind: chips.optional(),
    minBuyIn: chips.optional(),
    maxBuyIn: chips.optional(),
    turnSeconds: templateFields.turnSeconds,
    seeded: z.boolean().optional(),
    enabled: z.boolean().optional(),
    design: templateFields.design,
    reason: reason.optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'reason'), 'Nothing to update');

const ledgerQuery = z.strictObject({
  ...pageQuery,
  type: z.enum(WALLET_TX_TYPES).optional(),
  group: z.enum(['PURCHASE', 'REWARD', 'TABLE', 'REFUND']).optional(),
  userId: id.optional(),
  from: ts.optional(),
  to: ts.optional(),
  minAbsAmount: z.coerce.number().int().positive().optional(),
});
const userLedgerQuery = ledgerQuery.omit({ userId: true });
const adjustSchema = z.strictObject({
  userId: id,
  amount: z.number().int().min(-MAX_ADJUSTMENT).max(MAX_ADJUSTMENT).refine((n) => n !== 0, 'amount must not be 0'),
  reason: playerReason,
  idempotencyKey: idemKey,
});
const grantSchema = z.strictObject({ userId: id, amount: z.number().int().min(1).max(MAX_GRANT), reason: playerReason, idempotencyKey: idemKey });

const purchasesQuery = z.strictObject({
  ...pageQuery,
  userId: id.optional(),
  productId: z.string().max(100).optional(),
  store: z.enum(['APP_STORE', 'PLAY_STORE', 'TEST_STORE', 'OTHER']).optional(),
  status: z.enum(['FULFILLED', 'REFUNDED']).optional(),
  from: ts.optional(),
  to: ts.optional(),
});
const subsQuery = z.strictObject({ ...pageQuery, state: z.enum(['ACTIVE', 'GRACE', 'EXPIRED']).optional() });
const plainPage = z.strictObject({ ...pageQuery });

const tournamentsQuery = z.strictObject({
  ...pageQuery,
  status: z.enum(['UPCOMING', 'REGISTRATION', 'LATE_REGISTRATION', 'RUNNING', 'FINAL_TABLE', 'COMPLETED', 'CANCELLED']).optional(),
  type: z.enum(['SIT_AND_GO', 'SCHEDULED']).optional(),
});
const createTournamentSchema = z
  .strictObject({
    name: z.string().trim().min(3).max(60),
    buyIn: z.number().int().min(0).max(10_000_000),
    startingStack: z.number().int().min(500).max(1_000_000),
    structure: z.enum(['TURBO', 'STANDARD', 'DEEP']),
    startsAt: z.number().int(),
    minPlayers: z.number().int().min(2).max(540),
    maxPlayers: z.number().int().min(2).max(540),
    guarantee: z.number().int().min(0).max(100_000_000).optional(),
    tableSize: z.union([z.literal(6), z.literal(9)]).optional(),
    lateRegLevels: z.number().int().min(0).max(10).optional(),
    reEntry: z.boolean().optional(),
    registrationOpensMinutes: z.number().int().min(5).max(1440).optional(),
    /** Push + inbox to every player (default true). */
    notifyPlayers: z.boolean().optional(),
    /** Custom notification text (default: an auto summary). */
    announcement: z.string().trim().min(3).max(200).optional(),
  })
  .refine((v) => v.minPlayers <= v.maxPlayers, { message: 'minPlayers must be ≤ maxPlayers', path: ['minPlayers'] })
  .refine((v) => v.startsAt >= Date.now() + 5 * 60_000 && v.startsAt <= Date.now() + 30 * 86_400_000, {
    message: 'startsAt must be 5 minutes to 30 days ahead',
    path: ['startsAt'],
  });

const clubsQuery = z.strictObject({ ...pageQuery, q: z.string().trim().max(64).optional() });
const ladderSchema = z.strictObject({ ladder: z.array(z.number().int().min(1).max(1_000_000)).min(3).max(14), reason });
const effects = z
  .strictObject({
    xpMultiplier: z.number().min(1).max(5).optional(),
    missionChipMultiplier: z.number().min(1).max(5).optional(),
    royalFlushBonusChips: z.number().int().min(0).max(1_000_000).optional(),
  })
  .refine((e) => Object.keys(e).length > 0, 'At least one effect');
const createEventSchema = z
  .strictObject({
    title: z.string().trim().min(3).max(80),
    description: z.string().trim().min(3).max(500),
    startsAt: z.number().int().nonnegative(),
    endsAt: z.number().int().nonnegative(),
    effects,
    reason: reason.optional(),
  })
  .refine((e) => e.endsAt > e.startsAt && e.endsAt - e.startsAt <= 60 * 86_400_000, { message: 'endsAt must be after startsAt, at most 60 days later', path: ['endsAt'] });

const newsFields = {
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(1).max(4_000),
  category: z.enum(['NEWS', 'EVENT', 'UPDATE', 'MAINTENANCE']),
  imageKey: z.string().max(120).nullable().optional(),
  pinned: z.boolean().optional(),
  publishedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
};
const createNewsSchema = z.strictObject(newsFields);
const updateNewsSchema = createNewsSchema.partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
const deepLink = z.string().max(300).regex(/^(pokerverse:\/\/|https:\/\/)\S+$/, 'pokerverse:// or https:// link');
const bannerFields = {
  title: z.string().trim().min(3).max(80),
  subtitle: z.string().trim().max(160).nullable().optional(),
  imageKey: z.string().trim().min(1).max(200),
  deepLink: deepLink.nullable().optional(),
  startsAt: z.number().int().nonnegative().optional(),
  endsAt: z.number().int().nonnegative().nullable().optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  active: z.boolean().optional(),
};
const createBannerSchema = z.strictObject(bannerFields);
const updateBannerSchema = createBannerSchema.partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
const broadcastSchema = z.strictObject({
  title: z.string().trim().min(3).max(80),
  body: z.string().trim().min(3).max(300),
  segment: z.strictObject({ platform: z.enum(['ANDROID', 'IOS']).optional(), vip: z.boolean().optional() }).optional(),
  deepLink: deepLink.optional(),
  reason,
});

const ticketStatus = z.enum(['OPEN', 'ANSWERED', 'CLOSED']);
const ticketsQuery = z.strictObject({
  ...pageQuery,
  status: ticketStatus.optional(),
  category: z.enum(['ACCOUNT', 'PURCHASES', 'GAMEPLAY', 'ABUSE', 'TECHNICAL', 'OTHER']).optional(),
  assignee: z.string().max(64).optional(),
  q: z.string().trim().max(120).optional(),
});
const replySchema = z.strictObject({ text: z.string().trim().min(1).max(4000), status: ticketStatus.optional() });
const statusSchema = z.strictObject({ status: ticketStatus });
const assignSchema = z.strictObject({ adminId: uuid.nullable() });

const platformSettings = z.strictObject({
  minSupportedVersion: z.string().trim().max(32).optional(),
  latestVersion: z.string().trim().max(32).optional(),
  storeUrl: z.string().trim().max(500).optional(),
});
const settingsSchema = z
  .strictObject({
    reason,
    platforms: z.strictObject({ android: platformSettings.optional(), ios: platformSettings.optional() }).optional(),
    maintenance: z.strictObject({ active: z.boolean(), message: z.string().trim().min(1).max(300).optional(), until: z.number().int().nonnegative().nullable().optional() }).optional(),
    featureFlags: z.record(z.string().max(64), z.boolean().nullable()).optional(),
  })
  .refine((v) => v.platforms || v.maintenance || v.featureFlags, 'Nothing to update');
const rollbackSchema = z.strictObject({ version: z.number().int().min(0), reason });

type Res = { status(code: number): unknown };

// -------------------------------------------------------------- 1 dashboard --

@AdminController('dashboard')
@RequirePermission('dashboard.read')
export class AdminDashboardController {
  constructor(private readonly metrics: AdminMetricsService) {}

  @Get()
  get() {
    return this.metrics.dashboard();
  }
}

// ---------------------------------------------------------------- 2 players --

@AdminController('players')
@RequirePermission('players.read')
export class AdminPlayersController {
  constructor(private readonly players: AdminPlayersService) {}

  @Get()
  search(@CurrentAdmin() admin: AdminPrincipal, @Query({ schema: playersQuery }) q: z.infer<typeof playersQuery>) {
    return this.players.search(admin, q);
  }

  @Get(':userId')
  detail(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string) {
    return this.players.detail(admin, userId);
  }

  @Post(':userId/suspend')
  @HttpCode(200)
  @RequirePermission('players.suspend')
  suspend(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: suspendSchema }) b: z.infer<typeof suspendSchema>) {
    return this.players.suspend(admin, userId, b);
  }

  @Post(':userId/ban')
  @HttpCode(200)
  @RequirePermission('players.suspend')
  ban(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: banSchema }) b: z.infer<typeof banSchema>) {
    return this.players.suspend(admin, userId, { ...b, durationHours: null });
  }

  @Post(':userId/unsuspend')
  @HttpCode(200)
  @RequirePermission('players.suspend')
  unsuspend(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    return this.players.unsuspend(admin, userId, b.reason);
  }

  @Post(':userId/logout')
  @HttpCode(200)
  @RequirePermission('players.support')
  logout(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    return this.players.logout(admin, userId, b.reason);
  }

  @Post(':userId/reset-username')
  @HttpCode(200)
  @RequirePermission('players.support')
  resetUsername(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    return this.players.resetUsername(admin, userId, b.reason);
  }

  @Post(':userId/notes')
  @RequirePermission('players.support')
  note(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string, @Body({ schema: noteSchema }) b: z.infer<typeof noteSchema>) {
    return this.players.addNote(admin, userId, b.text);
  }
}

// ---------------------------------------------------- 3 live tables, 4 templates --

@AdminController('tables')
@RequirePermission('tables.read')
export class AdminTablesController {
  constructor(private readonly games: AdminGamesService) {}

  @Get()
  list(@Query({ schema: tablesQuery }) q: z.infer<typeof tablesQuery>) {
    return this.games.listTables(q);
  }

  @Get(':tableId')
  detail(@Param('tableId', { schema: id }) tableId: string) {
    return this.games.tableDetail(tableId);
  }

  @Post(':tableId/close')
  @HttpCode(200)
  @RequirePermission('tables.manage')
  close(@CurrentAdmin() admin: AdminPrincipal, @Param('tableId', { schema: id }) tableId: string, @Body({ schema: closeSchema }) b: z.infer<typeof closeSchema>) {
    return this.games.closeTable(admin, tableId, b.mode, b.reason);
  }

  @Post(':tableId/kick')
  @HttpCode(200)
  @RequirePermission('tables.manage')
  kick(@CurrentAdmin() admin: AdminPrincipal, @Param('tableId', { schema: id }) tableId: string, @Body({ schema: kickSchema }) b: z.infer<typeof kickSchema>) {
    return this.games.kick(admin, tableId, b.userId, b.reason);
  }
}

@AdminController('table-templates')
@RequirePermission('tables.read')
export class AdminTableTemplatesController {
  constructor(private readonly games: AdminGamesService) {}

  @Get()
  list() {
    return this.games.templatesList();
  }

  @Post()
  @RequirePermission('tables.manage')
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createTemplateSchema }) b: z.infer<typeof createTemplateSchema>) {
    return this.games.createTemplate(admin, b);
  }

  @Patch(':templateId')
  @RequirePermission('tables.manage')
  update(@CurrentAdmin() admin: AdminPrincipal, @Param('templateId', { schema: uuid }) templateId: string, @Body({ schema: updateTemplateSchema }) b: z.infer<typeof updateTemplateSchema>) {
    return this.games.updateTemplate(admin, templateId, b);
  }

  @Post(':templateId/open')
  @RequirePermission('tables.manage')
  open(@CurrentAdmin() admin: AdminPrincipal, @Param('templateId', { schema: uuid }) templateId: string) {
    return this.games.openFromTemplate(admin, templateId);
  }
}

// ----------------------------------------------------------------- 5 wallet --

@AdminController('wallet')
@RequirePermission('wallet.read')
export class AdminWalletController {
  constructor(private readonly economy: AdminEconomyService) {}

  @Get('ledger')
  ledger(@Query({ schema: ledgerQuery }) q: z.infer<typeof ledgerQuery>) {
    return this.economy.ledger(q);
  }

  @Get('reconciliation')
  reconciliation() {
    return this.economy.reconciliation();
  }

  @Get('debts')
  debts() {
    return this.economy.debts();
  }

  @Get('users/:userId')
  wallet(@Param('userId', { schema: id }) userId: string) {
    return this.economy.walletOf(userId);
  }

  @Get('users/:userId/transactions')
  transactions(@Param('userId', { schema: id }) userId: string, @Query({ schema: userLedgerQuery }) q: z.infer<typeof userLedgerQuery>) {
    this.economy.walletOf(userId); // 404 for an unknown player
    return this.economy.ledger({ ...q, userId });
  }

  /** 201 for a new row, 200 when the idempotency key replays the first one. */
  @Post('adjustments')
  @RequirePermission('wallet.adjust')
  adjust(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: adjustSchema }) b: z.infer<typeof adjustSchema>, @Res({ passthrough: true }) res: Res) {
    const r = this.economy.adjust(admin, b);
    res.status(r.duplicate ? 200 : 201);
    return r;
  }
}

// ---------------------------------------------------------------- 6 billing --

@AdminController('billing')
@RequirePermission('billing.read')
export class AdminBillingController {
  constructor(private readonly economy: AdminEconomyService) {}

  @Get('purchases')
  purchases(@Query({ schema: purchasesQuery }) q: z.infer<typeof purchasesQuery>) {
    return this.economy.purchasesList(q);
  }

  @Get('refunds')
  refunds(@Query({ schema: plainPage }) q: z.infer<typeof plainPage>) {
    return this.economy.refunds(q);
  }

  @Get('subscriptions')
  subscriptions(@Query({ schema: subsQuery }) q: z.infer<typeof subsQuery>) {
    return this.economy.subscriptions(q);
  }

  @Get('products')
  products() {
    return this.economy.products();
  }

  @Post('users/:userId/sync')
  @HttpCode(200)
  @RequirePermission('billing.sync')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  sync(@CurrentAdmin() admin: AdminPrincipal, @Param('userId', { schema: id }) userId: string) {
    return this.economy.sync(admin, userId);
  }
}

// ------------------------------------------------------------ 7 tournaments --

@AdminController('tournaments')
@RequirePermission('tournaments.read')
export class AdminTournamentsController {
  constructor(private readonly games: AdminGamesService) {}

  @Get()
  list(@Query({ schema: tournamentsQuery }) q: z.infer<typeof tournamentsQuery>) {
    return this.games.listTournaments(q);
  }

  @Get('presets')
  presets() {
    return this.games.presets();
  }

  @Get(':tournamentId')
  detail(@Param('tournamentId', { schema: id }) tournamentId: string) {
    return this.games.tournamentDetail(tournamentId);
  }

  @Post()
  @RequirePermission('tournaments.manage')
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createTournamentSchema }) b: z.infer<typeof createTournamentSchema>) {
    return this.games.createTournament(admin, b);
  }

  @Post(':tournamentId/cancel')
  @HttpCode(200)
  @RequirePermission('tournaments.manage')
  cancel(@CurrentAdmin() admin: AdminPrincipal, @Param('tournamentId', { schema: id }) tournamentId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    return this.games.cancelTournament(admin, tournamentId, b.reason);
  }
}

// ------------------------------------------------------------------ 8 clubs --

@AdminController('clubs')
@RequirePermission('clubs.read')
export class AdminClubsController {
  constructor(private readonly community: AdminCommunityService) {}

  @Get()
  list(@Query({ schema: clubsQuery }) q: z.infer<typeof clubsQuery>) {
    return this.community.listClubs(q);
  }

  @Get(':clubId')
  detail(@Param('clubId', { schema: id }) clubId: string) {
    return this.community.clubDetail(clubId);
  }

  @Post(':clubId/delete')
  @HttpCode(204)
  @RequirePermission('clubs.moderate')
  remove(@CurrentAdmin() admin: AdminPrincipal, @Param('clubId', { schema: id }) clubId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    this.community.deleteClub(admin, clubId, b.reason);
  }

  @Post(':clubId/members/:userId/remove')
  @HttpCode(204)
  @RequirePermission('clubs.moderate')
  removeMember(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('clubId', { schema: id }) clubId: string,
    @Param('userId', { schema: id }) userId: string,
    @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>,
  ) {
    this.community.removeMember(admin, clubId, userId, b.reason);
  }

  @Post(':clubId/pin/clear')
  @HttpCode(204)
  @RequirePermission('clubs.moderate')
  clearPin(@CurrentAdmin() admin: AdminPrincipal, @Param('clubId', { schema: id }) clubId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    this.community.clearPin(admin, clubId, b.reason);
  }

  @Post(':clubId/messages/:messageId/delete')
  @HttpCode(204)
  @RequirePermission('clubs.moderate')
  deleteMessage(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('clubId', { schema: id }) clubId: string,
    @Param('messageId', { schema: id }) messageId: string,
    @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>,
  ) {
    this.community.deleteMessage(admin, clubId, messageId, b.reason);
  }
}

// ------------------------------------------------------------ 9 rewards/events --

@AdminController('rewards')
@RequirePermission('rewards.read')
export class AdminRewardsController {
  constructor(
    private readonly community: AdminCommunityService,
    private readonly economy: AdminEconomyService,
  ) {}

  @Get('daily')
  ladder() {
    return this.community.ladder();
  }

  @Put('daily')
  @RequirePermission('rewards.manage')
  setLadder(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: ladderSchema }) b: z.infer<typeof ladderSchema>) {
    return this.community.setLadder(admin, b.ladder, b.reason);
  }

  @Get('missions')
  missions() {
    return this.community.missions();
  }

  /** 201 for a new grant, 200 on an idempotent replay. */
  @Post('grant')
  @RequirePermission('rewards.grant')
  grant(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: grantSchema }) b: z.infer<typeof grantSchema>, @Res({ passthrough: true }) res: Res) {
    const r = this.economy.grant(admin, b);
    res.status(r.duplicate ? 200 : 201);
    return r;
  }
}

@AdminController('events')
@RequirePermission('rewards.read')
export class AdminEventsController {
  constructor(private readonly community: AdminCommunityService) {}

  @Get()
  list() {
    return this.community.events();
  }

  @Post()
  @RequirePermission('rewards.manage')
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createEventSchema }) b: z.infer<typeof createEventSchema>) {
    return this.community.createEvent(admin, b);
  }

  @Post(':eventId/end')
  @HttpCode(200)
  @RequirePermission('rewards.manage')
  end(@CurrentAdmin() admin: AdminPrincipal, @Param('eventId', { schema: z.string().min(1).max(120) }) eventId: string, @Body({ schema: reasonBody }) b: z.infer<typeof reasonBody>) {
    return this.community.endEvent(admin, eventId, b.reason);
  }
}

// --------------------------------------------------------------- 10 content --

@AdminController('content')
@RequirePermission('content.read')
export class AdminContentController {
  constructor(private readonly community: AdminCommunityService) {}

  @Get('news')
  news() {
    return this.community.newsList();
  }

  @Post('news')
  @RequirePermission('content.manage')
  createNews(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createNewsSchema }) b: z.infer<typeof createNewsSchema>) {
    return this.community.createNews(admin, b);
  }

  @Patch('news/:newsId')
  @RequirePermission('content.manage')
  updateNews(@CurrentAdmin() admin: AdminPrincipal, @Param('newsId', { schema: uuid }) newsId: string, @Body({ schema: updateNewsSchema }) b: z.infer<typeof updateNewsSchema>) {
    return this.community.updateNews(admin, newsId, b);
  }

  @Delete('news/:newsId')
  @HttpCode(204)
  @RequirePermission('content.manage')
  deleteNews(@CurrentAdmin() admin: AdminPrincipal, @Param('newsId', { schema: uuid }) newsId: string) {
    this.community.deleteNews(admin, newsId);
  }

  @Get('banners')
  banners() {
    return this.community.bannerList();
  }

  @Post('banners')
  @RequirePermission('content.manage')
  createBanner(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createBannerSchema }) b: z.infer<typeof createBannerSchema>) {
    return this.community.createBanner(admin, b);
  }

  @Patch('banners/:bannerId')
  @RequirePermission('content.manage')
  updateBanner(@CurrentAdmin() admin: AdminPrincipal, @Param('bannerId', { schema: uuid }) bannerId: string, @Body({ schema: updateBannerSchema }) b: z.infer<typeof updateBannerSchema>) {
    return this.community.updateBanner(admin, bannerId, b);
  }

  @Delete('banners/:bannerId')
  @HttpCode(204)
  @RequirePermission('content.manage')
  deleteBanner(@CurrentAdmin() admin: AdminPrincipal, @Param('bannerId', { schema: uuid }) bannerId: string) {
    this.community.deleteBanner(admin, bannerId);
  }

  @Get('broadcasts')
  broadcasts() {
    return this.community.broadcastList();
  }

  @Post('broadcasts')
  @RequirePermission('notifications.broadcast')
  broadcast(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: broadcastSchema }) b: z.infer<typeof broadcastSchema>) {
    return this.community.broadcast(admin, b);
  }
}

// --------------------------------------------------------------- 12 support --

@AdminController('support')
@RequirePermission('support.read')
export class AdminSupportController {
  constructor(private readonly community: AdminCommunityService) {}

  @Get('tickets')
  tickets(@Query({ schema: ticketsQuery }) q: z.infer<typeof ticketsQuery>) {
    return this.community.tickets(q);
  }

  @Get('tickets/:ticketId')
  ticket(@Param('ticketId', { schema: uuid }) ticketId: string) {
    return this.community.ticket(ticketId);
  }

  @Post('tickets/:ticketId/reply')
  @HttpCode(200)
  @RequirePermission('support.reply')
  reply(@CurrentAdmin() admin: AdminPrincipal, @Param('ticketId', { schema: uuid }) ticketId: string, @Body({ schema: replySchema }) b: z.infer<typeof replySchema>) {
    return this.community.reply(admin, ticketId, b.text, b.status);
  }

  @Post('tickets/:ticketId/status')
  @HttpCode(200)
  @RequirePermission('support.reply')
  status(@CurrentAdmin() admin: AdminPrincipal, @Param('ticketId', { schema: uuid }) ticketId: string, @Body({ schema: statusSchema }) b: z.infer<typeof statusSchema>) {
    return this.community.setTicketStatus(admin, ticketId, b.status);
  }

  @Post('tickets/:ticketId/assign')
  @HttpCode(200)
  @RequirePermission('support.reply')
  assign(@CurrentAdmin() admin: AdminPrincipal, @Param('ticketId', { schema: uuid }) ticketId: string, @Body({ schema: assignSchema }) b: z.infer<typeof assignSchema>) {
    return this.community.assign(admin, ticketId, b.adminId);
  }

  @Get('bugs')
  bugs(@Query({ schema: plainPage }) q: z.infer<typeof plainPage>) {
    return this.community.bugs(q);
  }
}

// ------------------------------------------------------------- 13 analytics --

const retentionQuery = daysQuery(30, 90);
const seriesQuery = daysQuery(14, 90);

@AdminController('analytics')
@RequirePermission('analytics.read')
export class AdminAnalyticsController {
  constructor(private readonly metrics: AdminMetricsService) {}

  @Get('retention')
  retention(@Query({ schema: retentionQuery }) q: z.infer<typeof retentionQuery>) {
    return this.metrics.retention(q.days);
  }

  @Get('engagement')
  engagement(@Query({ schema: seriesQuery }) q: z.infer<typeof seriesQuery>) {
    return this.metrics.engagement(q.days);
  }

  @Get('revenue')
  revenue(@Query({ schema: seriesQuery }) q: z.infer<typeof seriesQuery>) {
    return this.metrics.revenue(q.days);
  }

  @Get('funnel')
  funnel() {
    return this.metrics.funnel();
  }

  @Get('platforms')
  platforms() {
    return this.metrics.platforms();
  }
}

// -------------------------------------------------------------- 14 settings --

@AdminController('settings')
@RequirePermission('settings.read')
export class AdminSettingsController {
  constructor(private readonly settings: AdminSettingsService) {}

  @Get()
  get() {
    return this.settings.view();
  }

  @Patch()
  @RequirePermission('settings.manage')
  update(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: settingsSchema }) b: z.infer<typeof settingsSchema>) {
    return this.settings.update(admin, b);
  }

  @Get('history')
  history() {
    return this.settings.historyList();
  }

  @Post('rollback')
  @HttpCode(200)
  @RequirePermission('settings.manage')
  rollback(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: rollbackSchema }) b: z.infer<typeof rollbackSchema>) {
    return this.settings.rollback(admin, b.version, b.reason);
  }
}

