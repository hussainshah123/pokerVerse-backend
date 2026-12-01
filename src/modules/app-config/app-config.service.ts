import { Injectable } from '@nestjs/common';
import type { AppConfigResponse } from '../../contracts/accounts.contracts.js';
import { compareVersions, isValidVersion } from './semver.js';

export type Platform = 'android' | 'ios';

export interface Maintenance {
  active: boolean;
  message: string;
  until: number | null;
}

export interface PlatformConfig {
  minSupportedVersion: string;
  latestVersion: string;
  storeUrl: string;
}

const DEFAULT_VERSION = '0.0.1';
const DEFAULT_MESSAGE = 'PokerVerse is getting an upgrade. We will be back shortly!';
const DEFAULT_STORE: Record<Platform, string> = {
  android: 'https://play.google.com/store/apps/details?id=com.pokerverse.app',
  ios: 'https://apps.apple.com/app/pokerverse',
};

type Env = Record<string, string | undefined>;

function version(value: string | undefined): string {
  return value && isValidVersion(value) ? value.trim() : DEFAULT_VERSION;
}

/** `MAINTENANCE_UNTIL`: epoch milliseconds or an ISO date. */
function parseUntil(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const n = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  return Number.isFinite(n) ? n : null;
}

/** Maintenance as configured by env: on when MAINTENANCE_MODE=true and MAINTENANCE_UNTIL (if set) is still ahead. */
export function maintenanceFromEnv(env: Env = process.env, now = Date.now()): Maintenance {
  const until = parseUntil(env.MAINTENANCE_UNTIL);
  const active = env.MAINTENANCE_MODE?.trim().toLowerCase() === 'true' && (until === null || until > now);
  return { active, message: env.MAINTENANCE_MESSAGE?.trim() || DEFAULT_MESSAGE, until };
}

export function platformFromEnv(platform: Platform, env: Env = process.env): PlatformConfig {
  const P = platform.toUpperCase();
  const min = version(env[`APP_MIN_VERSION_${P}`]);
  const latest = version(env[`APP_LATEST_VERSION_${P}`]);
  return {
    minSupportedVersion: min,
    // Never advertise a latest version below the minimum.
    latestVersion: compareVersions(latest, min) < 0 ? min : latest,
    storeUrl: env[`APP_STORE_URL_${P}`]?.trim() || DEFAULT_STORE[platform],
  };
}

/** `FEATURE_FLAGS=clubs=true,tournaments=false` on top of the defaults. */
export function featureFlagsFromEnv(env: Env = process.env): Record<string, boolean> {
  const flags: Record<string, boolean> = {
    friends: true,
    clubs: true,
    emailVerification: true,
    googleSignIn: !!env.GOOGLE_CLIENT_IDS?.trim(),
    appleSignIn: !!env.APPLE_BUNDLE_ID?.trim(),
  };
  for (const pair of (env.FEATURE_FLAGS ?? '').split(',')) {
    const [k, v] = pair.split('=').map((s) => s?.trim());
    if (k && /^[A-Za-z0-9_.-]{1,64}$/.test(k) && (v === 'true' || v === 'false')) flags[k] = v === 'true';
  }
  return flags;
}

/** Runtime override (an admin switch, tests); `null` = use env. Process-wide, like the env itself. */
let override: Maintenance | null = null;

/**
 * Current maintenance state. Plain function so code outside DI can call it,
 * e.g. the socket gateway before seating someone:
 * `if (isMaintenanceActive()) return { ok: false, error: 'MAINTENANCE' };`
 */
export function currentMaintenance(now = Date.now()): Maintenance {
  if (override) return { ...override, active: override.active && (override.until === null || override.until > now) };
  return maintenanceFromEnv(process.env, now);
}

export function isMaintenanceActive(now = Date.now()): boolean {
  return currentMaintenance(now).active;
}

/** Admin runtime overrides of versions, store URLs and flags (until restart); `null` fields = env. */
export interface RuntimeOverrides {
  platforms: Partial<Record<Platform, Partial<PlatformConfig>>>;
  featureFlags: Record<string, boolean>;
}

let runtime: RuntimeOverrides = { platforms: {}, featureFlags: {} };

export function effectivePlatform(platform: Platform): PlatformConfig {
  const base = platformFromEnv(platform);
  const o = runtime.platforms[platform] ?? {};
  const merged = { ...base, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } as PlatformConfig;
  if (compareVersions(merged.latestVersion, merged.minSupportedVersion) < 0) merged.latestVersion = merged.minSupportedVersion;
  return merged;
}

export function effectiveFeatureFlags(): Record<string, boolean> {
  return { ...featureFlagsFromEnv(), ...runtime.featureFlags };
}

/** App version gate, maintenance window and feature flags (spec §16 remote configuration). */
@Injectable()
export class AppConfigService {
  config(platform: Platform, clientVersion?: string, now = Date.now()): AppConfigResponse {
    const p = effectivePlatform(platform);
    const known = clientVersion && isValidVersion(clientVersion) ? clientVersion : null;
    return {
      platform,
      ...p,
      updateRequired: known ? compareVersions(known, p.minSupportedVersion) < 0 : false,
      updateRecommended: known ? compareVersions(known, p.latestVersion) < 0 : false,
      maintenance: currentMaintenance(now),
      featureFlags: effectiveFeatureFlags(),
      serverTime: now,
    };
  }

  maintenance(now = Date.now()): Maintenance {
    return currentMaintenance(now);
  }

  /** Switch maintenance at runtime (`null` returns to the env value). */
  setMaintenance(value: Maintenance | null): void {
    override = value ? { ...value } : null;
  }

  /** The raw maintenance override, `null` when env applies. */
  maintenanceOverride(): Maintenance | null {
    return override ? { ...override } : null;
  }

  runtimeOverrides(): RuntimeOverrides {
    return { platforms: structuredClone(runtime.platforms), featureFlags: { ...runtime.featureFlags } };
  }

  /** Replace the runtime overrides (admin settings); `null` = env only. */
  setRuntimeOverrides(value: RuntimeOverrides | null): void {
    runtime = value ? { platforms: structuredClone(value.platforms), featureFlags: { ...value.featureFlags } } : { platforms: {}, featureFlags: {} };
  }

  platform(platform: Platform): PlatformConfig {
    return effectivePlatform(platform);
  }

  featureFlags(): Record<string, boolean> {
    return effectiveFeatureFlags();
  }
}
