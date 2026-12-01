import { Body, Controller, Get, HttpCode, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { LiveOpsModule } from '../liveops/liveops.module.js';
import { AdminCoreModule } from '../admin/core/admin-core.module.js';
import { AdminAuditService } from '../admin/core/admin-audit.service.js';
import { AdminController, auditActor, CurrentAdmin, RequirePermission, type AdminPrincipal } from '../admin/core/admin-auth.guard.js';
import { ProgressionModule } from '../progression/progression.module.js';
import { PurchasesModule } from '../purchases/purchases.module.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { TablesModule } from '../tables/tables.module.js';
import { TablesService } from '../tables/tables.service.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { LobbyService } from './lobby.service.js';
import { BannersService } from './banners.service.js';
import { NewsService } from './news.service.js';

const newsId = z.string().uuid();
const listQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().uuid().optional() });
const category = z.enum(['NEWS', 'EVENT', 'UPDATE', 'MAINTENANCE']);
const createSchema = z.strictObject({
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(1).max(4_000),
  category,
  imageKey: z.string().max(120).nullable().optional(),
  pinned: z.boolean().optional(),
  publishedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
});
const updateSchema = createSchema.partial();

@Controller('lobby')
export class LobbyHomeController {
  constructor(private readonly lobby: LobbyService) {}

  @Get('home')
  home(@CurrentUser() user: User) {
    return this.lobby.home(user);
  }
}

@Controller('tables')
export class TableDetailsController {
  constructor(
    private readonly lobby: LobbyService,
    private readonly tables: TablesService,
  ) {}

  @Get(':id/details')
  details(@CurrentUser() user: User, @Param('id', { schema: z.string().min(1).max(64) }) id: string) {
    return this.lobby.details(user, this.tables.get(id));
  }
}

@Controller('news')
export class NewsController {
  constructor(private readonly news: NewsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.news.list(user.id, q.limit, q.cursor);
  }

  @Get(':id')
  get(@CurrentUser() user: User, @Param('id', { schema: newsId }) id: string) {
    return this.news.get(user.id, id);
  }

  @Post(':id/read')
  @HttpCode(200)
  read(@CurrentUser() user: User, @Param('id', { schema: newsId }) id: string) {
    return this.news.markRead(user.id, id);
  }
}

/** GET /v1/banners: live lobby banners (featured events, announcements). */
@Controller('banners')
export class BannersController {
  constructor(private readonly banners: BannersService) {}

  @Get()
  list() {
    return { items: this.banners.active() };
  }
}

/** Legacy news admin (kept for existing tools); the console uses /v1/admin/content/news. */
@AdminController('news')
@RequirePermission('content.manage')
export class NewsAdminController {
  constructor(
    private readonly news: NewsService,
    private readonly audit: AdminAuditService,
  ) {}

  @Post()
  create(@CurrentAdmin() admin: AdminPrincipal, @Body({ schema: createSchema }) body: z.infer<typeof createSchema>) {
    const n = this.news.create(body);
    this.audit.record(auditActor(admin), { action: 'NEWS_CREATE', targetType: 'NEWS', targetId: n.id, after: { title: n.title, category: n.category } });
    return n;
  }

  @Patch(':id')
  update(@CurrentAdmin() admin: AdminPrincipal, @Param('id', { schema: newsId }) id: string, @Body({ schema: updateSchema }) body: z.infer<typeof updateSchema>) {
    const n = this.news.update(id, body);
    this.audit.record(auditActor(admin), { action: 'NEWS_UPDATE', targetType: 'NEWS', targetId: id, after: body });
    return n;
  }
}

@Module({
  imports: [TablesModule, WalletModule, PurchasesModule, ProgressionModule, RewardsModule, LiveOpsModule, UsersModule, AdminCoreModule],
  controllers: [LobbyHomeController, TableDetailsController, NewsController, NewsAdminController, BannersController],
  providers: [LobbyService, NewsService, BannersService],
  exports: [NewsService, BannersService],
})
export class LobbyModule {}
