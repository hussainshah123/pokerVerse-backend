import { Controller, Get, Injectable, Module, UseGuards, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Public } from '@nestjs/authentication';
import type { Observable } from 'rxjs';
import { AdminKeyGuard } from '../ops/admin-key.guard.js';
import { TablesModule } from '../tables/tables.module.js';
import { FraudService } from './fraud.service.js';

/** Records `x-device-id` (hashed) for signed-in HTTP calls: multi-account signal. */
@Injectable()
export class DeviceIdInterceptor implements NestInterceptor {
  constructor(private readonly fraud: FraudService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() === 'http') {
      const req = ctx.switchToHttp().getRequest<{ headers: Record<string, unknown>; user?: { id?: string } }>();
      const device = req.headers['x-device-id'];
      const userId = req.user?.id;
      if (typeof device === 'string' && device.length >= 8 && device.length <= 128 && typeof userId === 'string') this.fraud.recordDevice(userId, device);
    }
    return next.handle();
  }
}

@Public()
@UseGuards(AdminKeyGuard)
@Controller('admin/fraud')
export class FraudAdminController {
  constructor(private readonly fraud: FraudService) {}

  @Get('cases')
  cases() {
    return { items: this.fraud.list() };
  }
}

@Module({
  imports: [TablesModule],
  controllers: [FraudAdminController],
  providers: [FraudService, { provide: APP_INTERCEPTOR, useClass: DeviceIdInterceptor }],
  exports: [FraudService],
})
export class FraudModule {}
