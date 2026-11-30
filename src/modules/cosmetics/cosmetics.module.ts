import { Body, Controller, Get, HttpCode, Module, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { UserThrottlerGuard } from '../ops/user-throttler.guard.js';
import { PurchasesModule } from '../purchases/purchases.module.js';
import { UsersModule } from '../users/users.module.js';
import type { User } from '../users/users.repository.js';
import { CosmeticsService } from './cosmetics.service.js';

const category = z.enum(['AVATAR', 'AVATAR_FRAME', 'TABLE_THEME', 'CARD_BACK', 'CHIP_SKIN', 'EMOTE_PACK']);
const itemId = z.string().regex(/^[a-z0-9_]{1,64}$/);
const equipSchema = z.strictObject({ itemId: itemId.nullable(), category: category.optional() });
const listQuery = z.strictObject({ category: category.optional() });

@Controller('cosmetics')
export class CosmeticsController {
  constructor(private readonly cosmetics: CosmeticsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.cosmetics.view(user.id, q.category);
  }

  @Post('equip')
  @HttpCode(200)
  @UseGuards(UserThrottlerGuard)
  equip(@CurrentUser() user: User, @Body({ schema: equipSchema }) body: z.infer<typeof equipSchema>) {
    return this.cosmetics.equip(user.id, body.itemId, body.category);
  }

  @Get(':id')
  detail(@CurrentUser() user: User, @Param('id', { schema: itemId }) id: string) {
    return this.cosmetics.detail(user.id, id);
  }
}

@Module({
  imports: [PurchasesModule, UsersModule],
  controllers: [CosmeticsController],
  providers: [CosmeticsService],
  exports: [CosmeticsService],
})
export class CosmeticsModule {}
