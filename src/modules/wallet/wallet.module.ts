import { Controller, Get, Module, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import type { User } from '../users/users.repository.js';
import { WalletService } from './wallet.service.js';

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(64).optional(),
  type: z.enum(['PURCHASE', 'REWARD', 'TABLE', 'REFUND', 'ALL']).default('ALL'),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().nonnegative().optional(),
});

@Controller('wallet')
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get()
  get(@CurrentUser() user: User) {
    return this.wallet.getBalance(user.id);
  }

  @Get('transactions')
  transactions(@CurrentUser() user: User, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.wallet.listTransactions(user.id, q.limit, q.cursor, { group: q.type, from: q.from, to: q.to });
  }

  @Get('summary')
  summary(@CurrentUser() user: User) {
    return this.wallet.summary(user.id);
  }
}

@Module({
  controllers: [WalletController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletModule {}
