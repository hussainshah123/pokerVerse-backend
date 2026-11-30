import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AppConfigController } from './app-config.controller.js';
import { AppConfigService } from './app-config.service.js';
import { MaintenanceGuard } from './maintenance.guard.js';

/**
 * Imported after AuthenticationModule, so the global MaintenanceGuard runs
 * after authentication (a bad token is still a 401).
 */
@Module({
  controllers: [AppConfigController],
  providers: [AppConfigService, MaintenanceGuard, { provide: APP_GUARD, useExisting: MaintenanceGuard }],
  exports: [AppConfigService],
})
export class AppConfigModule {}
