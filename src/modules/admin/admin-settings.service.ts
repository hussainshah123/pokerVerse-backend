import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { RuntimeSettingsView, SettingsVersion, UpdateSettingsRequest } from '../../contracts/admin.contracts.js';
import { AppConfigService, type Maintenance, type Platform, type RuntimeOverrides } from '../app-config/app-config.service.js';
import { compareVersions, isValidVersion } from '../app-config/semver.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { auditActor, type AdminPrincipal } from './core/admin-auth.guard.js';

interface StoredVersion extends SettingsVersion {
  overrides: RuntimeOverrides;
  maintenanceOverride: Maintenance | null;
}

const FLAG_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Runtime app config (spec §16.2): versions, store URLs, maintenance and
 * feature flags override env until restart. Every change is validated,
 * versioned, audited and can be rolled back (version 0 = env).
 */
@Injectable()
export class AdminSettingsService {
  private readonly history: StoredVersion[] = [];
  private meta: { updatedAt: number | null; updatedBy: string | null } = { updatedAt: null, updatedBy: null };
  now: () => number = Date.now;

  constructor(
    private readonly appConfig: AppConfigService,
    private readonly audit: AdminAuditService,
  ) {}

  private snapshot(): SettingsVersion['settings'] {
    return {
      platforms: { android: this.appConfig.platform('android'), ios: this.appConfig.platform('ios') },
      maintenance: this.appConfig.maintenance(this.now()),
      featureFlags: this.appConfig.featureFlags(),
    };
  }

  private version(): number {
    return this.history.length ? this.history[this.history.length - 1].version : 0;
  }

  view(): RuntimeSettingsView {
    const o = this.appConfig.runtimeOverrides();
    const runtime = Object.keys(o.platforms).length > 0 || Object.keys(o.featureFlags).length > 0 || this.appConfig.maintenanceOverride() !== null;
    return { version: this.version(), source: runtime ? 'RUNTIME' : 'ENV', ...this.snapshot(), ...this.meta };
  }

  historyList(): { items: SettingsVersion[] } {
    return { items: this.history.slice().reverse().map(({ overrides: _o, maintenanceOverride: _m, ...v }) => v) };
  }

  update(admin: AdminPrincipal, req: UpdateSettingsRequest): RuntimeSettingsView {
    const before = this.snapshot();
    const overrides = this.appConfig.runtimeOverrides();
    for (const p of ['android', 'ios'] as Platform[]) {
      const patch = req.platforms?.[p];
      if (!patch) continue;
      const merged = { ...overrides.platforms[p], ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
      const effective = { ...this.appConfig.platform(p), ...merged };
      for (const k of ['minSupportedVersion', 'latestVersion'] as const) {
        if (merged[k] !== undefined && !isValidVersion(merged[k])) throw new BadRequestException(`${p}.${k} must be a version like 1.2.3`);
      }
      if (compareVersions(effective.latestVersion, effective.minSupportedVersion) < 0) throw new BadRequestException(`${p}.latestVersion must be ≥ minSupportedVersion`);
      if (merged.storeUrl !== undefined && !/^https:\/\/[^\s]{3,500}$/.test(merged.storeUrl)) throw new BadRequestException(`${p}.storeUrl must be an https URL`);
      overrides.platforms[p] = merged;
    }
    for (const [k, v] of Object.entries(req.featureFlags ?? {})) {
      if (!FLAG_KEY.test(k)) throw new BadRequestException(`Invalid feature flag name: ${k}`);
      if (v === null) delete overrides.featureFlags[k];
      else overrides.featureFlags[k] = v;
    }
    this.appConfig.setRuntimeOverrides(overrides);
    if (req.maintenance) {
      const cur = this.appConfig.maintenance(this.now());
      this.appConfig.setMaintenance({
        active: req.maintenance.active,
        message: req.maintenance.message ?? cur.message,
        until: req.maintenance.until === undefined ? null : req.maintenance.until,
      });
    }
    return this.commit(admin, 'SETTINGS_UPDATE', req.reason, before);
  }

  rollback(admin: AdminPrincipal, version: number, reason: string): RuntimeSettingsView {
    const before = this.snapshot();
    if (version === 0) {
      this.appConfig.setRuntimeOverrides(null);
      this.appConfig.setMaintenance(null);
    } else {
      const target = this.history.find((h) => h.version === version);
      if (!target) throw new NotFoundException('Settings version not found');
      this.appConfig.setRuntimeOverrides(target.overrides);
      this.appConfig.setMaintenance(target.maintenanceOverride);
    }
    return this.commit(admin, 'SETTINGS_ROLLBACK', reason, before, { toVersion: version });
  }

  private commit(admin: AdminPrincipal, action: string, reason: string, before: SettingsVersion['settings'], extra: Record<string, unknown> = {}): RuntimeSettingsView {
    const at = this.now();
    const settings = this.snapshot();
    this.history.push({
      version: this.version() + 1,
      at,
      by: admin.email,
      reason,
      settings,
      overrides: this.appConfig.runtimeOverrides(),
      maintenanceOverride: this.appConfig.maintenanceOverride(),
    });
    if (this.history.length > 200) this.history.shift();
    this.meta = { updatedAt: at, updatedBy: admin.email };
    this.audit.record(auditActor(admin), {
      action,
      targetType: 'SETTINGS',
      targetId: String(this.version()),
      reason,
      before: before as unknown as Record<string, unknown>,
      after: { ...(settings as unknown as Record<string, unknown>), ...extra },
    });
    return this.view();
  }
}
