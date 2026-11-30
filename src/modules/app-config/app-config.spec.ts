import { AppConfigService, featureFlagsFromEnv, isMaintenanceActive, maintenanceFromEnv, platformFromEnv } from './app-config.service.js';
import { compareVersions, isValidVersion } from './semver.js';

describe('compareVersions', () => {
  it.each([
    ['1.2.3', '1.2.3', 0],
    ['1.2.3', '1.2.4', -1],
    ['1.10.0', '1.9.9', 1],
    ['2.0.0', '10.0.0', -1],
    ['1.2', '1.2.0', 0],
    ['v1.2.3', '1.2.3', 0],
    ['1.0.0-beta', '1.0.0', -1],
    ['1.0.0-alpha.2', '1.0.0-alpha.10', -1],
    ['1.0.0-alpha', '1.0.0-alpha.1', -1],
    ['1.0.0-1', '1.0.0-alpha', -1],
    ['1.0.0+build.5', '1.0.0', 0],
  ] as const)('%s vs %s = %i', (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected);
    expect(compareVersions(b, a)).toBe(-expected || 0);
  });

  it('rejects garbage', () => {
    expect(isValidVersion('1.x')).toBe(false);
    expect(isValidVersion('')).toBe(false);
    expect(() => compareVersions('abc', '1.0.0')).toThrow(TypeError);
  });
});

describe('app config from env', () => {
  it('defaults to 0.0.1 and no maintenance', () => {
    expect(platformFromEnv('ios', {})).toMatchObject({ minSupportedVersion: '0.0.1', latestVersion: '0.0.1' });
    expect(maintenanceFromEnv({})).toMatchObject({ active: false, until: null });
  });

  it('reads per-platform versions, keeps latest >= min, and parses maintenance windows', () => {
    const env = { APP_MIN_VERSION_ANDROID: '1.2.0', APP_LATEST_VERSION_ANDROID: '1.1.0', APP_STORE_URL_ANDROID: 'https://x' };
    expect(platformFromEnv('android', env)).toEqual({ minSupportedVersion: '1.2.0', latestVersion: '1.2.0', storeUrl: 'https://x' });
    expect(maintenanceFromEnv({ MAINTENANCE_MODE: 'true', MAINTENANCE_MESSAGE: 'brb' }, 1_000)).toEqual({ active: true, message: 'brb', until: null });
    expect(maintenanceFromEnv({ MAINTENANCE_MODE: 'true', MAINTENANCE_UNTIL: '500' }, 1_000).active).toBe(false);
    expect(maintenanceFromEnv({ MAINTENANCE_MODE: 'true', MAINTENANCE_UNTIL: '2030-01-01T00:00:00Z' }, 1_000).until).toBe(Date.parse('2030-01-01T00:00:00Z'));
    expect(featureFlagsFromEnv({ FEATURE_FLAGS: 'tournaments=true, clubs=false, bad key=true', GOOGLE_CLIENT_IDS: 'x' })).toMatchObject({
      tournaments: true,
      clubs: false,
      googleSignIn: true,
      appleSignIn: false,
    });
  });

  it('flags required and recommended updates, and switches maintenance at runtime', () => {
    const svc = new AppConfigService();
    process.env.APP_MIN_VERSION_IOS = '1.0.0';
    process.env.APP_LATEST_VERSION_IOS = '1.3.0';
    try {
      expect(svc.config('ios', '0.9.9')).toMatchObject({ updateRequired: true, updateRecommended: true });
      expect(svc.config('ios', '1.2.0')).toMatchObject({ updateRequired: false, updateRecommended: true });
      expect(svc.config('ios', '1.3.0')).toMatchObject({ updateRequired: false, updateRecommended: false });
      expect(svc.config('ios', 'garbage')).toMatchObject({ updateRequired: false, updateRecommended: false });
      svc.setMaintenance({ active: true, message: 'm', until: null });
      expect(isMaintenanceActive()).toBe(true);
      svc.setMaintenance(null);
      expect(isMaintenanceActive()).toBe(false);
    } finally {
      delete process.env.APP_MIN_VERSION_IOS;
      delete process.env.APP_LATEST_VERSION_IOS;
    }
  });
});
