import { Controller, Get } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { TablesService } from '../tables/tables.service.js';
import { WalletService } from '../wallet/wallet.service.js';

@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly tables: TablesService,
    private readonly wallet: WalletService,
  ) {}

  /** Liveness. */
  @Get()
  health() {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
  }

  /** Readiness + wallet ledger consistency. */
  @Get('ready')
  ready() {
    const mismatches = this.wallet.reconcile().length;
    return { status: mismatches ? 'degraded' : 'ok', storage: 'memory', walletMismatches: mismatches, ...this.tables.stats() };
  }
}
