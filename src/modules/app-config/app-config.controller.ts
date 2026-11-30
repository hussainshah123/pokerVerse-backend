import { Controller, Get, Query } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { z } from 'zod';
import { AppConfigService } from './app-config.service.js';
import { AllowDuringMaintenance } from './maintenance.guard.js';

const configQuery = z.object({
  platform: z.enum(['android', 'ios']),
  version: z.string().trim().max(64).optional(),
});

@Public()
@AllowDuringMaintenance()
@Controller('app')
export class AppConfigController {
  constructor(private readonly appConfig: AppConfigService) {}

  @Get('config')
  config(@Query({ schema: configQuery }) q: z.infer<typeof configQuery>) {
    return this.appConfig.config(q.platform, q.version);
  }
}
