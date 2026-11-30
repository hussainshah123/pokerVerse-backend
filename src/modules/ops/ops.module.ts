import { Controller, Get, Header, Headers, Injectable, Module, UnauthorizedException, type OnModuleDestroy } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { timingSafeEqual } from 'node:crypto';
import { PresenceService } from '../tables/presence.service.js';
import { TablesModule } from '../tables/tables.module.js';
import { TablesService } from '../tables/tables.service.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { WalletService } from '../wallet/wallet.service.js';

@Injectable()
export class MetricsService implements OnModuleDestroy {
  private readonly loop: ReturnType<typeof monitorEventLoopDelay> = monitorEventLoopDelay({ resolution: 20 });

  constructor(
    private readonly tables: TablesService,
    private readonly presence: PresenceService,
    private readonly wallet: WalletService,
  ) {
    this.loop.enable();
  }

  onModuleDestroy(): void {
    this.loop.disable();
  }

  /** Prometheus text exposition format 0.0.4. */
  render(): string {
    const mem = process.memoryUsage();
    const lines: string[] = [];
    const metric = (name: string, type: 'gauge' | 'counter', help: string, samples: [Record<string, string> | null, number][]) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, v] of samples) {
        const l = labels ? `{${Object.entries(labels).map(([k, x]) => `${k}="${x}"`).join(',')}}` : '';
        lines.push(`${name}${l} ${Number.isFinite(v) ? v : 0}`);
      }
    };
    metric('process_uptime_seconds', 'gauge', 'Process uptime.', [[null, Math.round(process.uptime())]]);
    metric('process_resident_memory_bytes', 'gauge', 'Resident set size.', [[null, mem.rss]]);
    metric('nodejs_heap_used_bytes', 'gauge', 'V8 heap used.', [[null, mem.heapUsed]]);
    metric('nodejs_eventloop_lag_seconds', 'gauge', 'Event loop delay (p99 over the scrape window).', [[null, this.loop.percentile(99) / 1e9]]);
    metric('nodejs_eventloop_lag_mean_seconds', 'gauge', 'Mean event loop delay.', [[null, this.loop.mean / 1e9]]);
    this.loop.reset();
    metric('pokerverse_active_sockets', 'gauge', 'Authenticated /game sockets.', [[null, this.presence.socketCount()]]);
    metric('pokerverse_online_users', 'gauge', 'Users with at least one socket.', [[null, this.presence.onlineCount()]]);
    metric('pokerverse_tables', 'gauge', 'Open tables by kind.', Object.entries(this.tables.countsByKind()).map(([kind, n]) => [{ kind }, n]));
    metric('pokerverse_active_tables', 'gauge', 'Tables with at least one human.', [[null, this.tables.stats().activeTables]]);
    metric('pokerverse_hands_per_minute', 'gauge', 'Hands finished in the last 60 s.', [[null, this.tables.handsPerMinute()]]);
    metric('pokerverse_hands_total', 'counter', 'Hands finished since start.', [[null, this.tables.handsTotal]]);
    metric('pokerverse_wallet_reconciliation_mismatches', 'gauge', 'Wallets whose ledger replay differs from the balance.', [[null, this.wallet.reconcile().length]]);
    return lines.join('\n') + '\n';
  }
}

/**
 * GET /metrics (outside /v1). Public, but when METRICS_TOKEN is set the
 * scraper must send `Authorization: Bearer <METRICS_TOKEN>`.
 */
@Public()
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  get(@Headers('authorization') auth: string | undefined): string {
    const token = process.env.METRICS_TOKEN;
    if (token) {
      const expected = `Bearer ${token}`;
      const given = auth ?? '';
      if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) throw new UnauthorizedException();
    }
    return this.metrics.render();
  }
}

@Module({
  imports: [TablesModule, WalletModule],
  controllers: [MetricsController],
  providers: [MetricsService],
})
export class OpsModule {}
