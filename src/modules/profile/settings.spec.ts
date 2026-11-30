import type { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { DEFAULT_PREFERENCES, EXPORTS_PER_DAY, SettingsService } from './settings.service.js';

function setup() {
  const users = new UsersRepository();
  const emit = vi.fn();
  const svc = new SettingsService(users, { emit } as unknown as UserNotifier);
  svc.onModuleInit();
  let now = 1_000_000;
  svc.now = () => now;
  const u = users.create({ email: null, username: 'settings', passwordHash: null, isGuest: true });
  return { users, emit, svc, u, tick: (ms: number) => (now += ms) };
}

describe('SettingsService', () => {
  it('deep-merges partial updates, bumps updatedAt and pushes to other devices', () => {
    const { svc, u, emit } = setup();
    expect(svc.preferences(u.id)).toEqual(DEFAULT_PREFERENCES);
    const a = svc.updatePreferences(u.id, { audio: { music: false }, gameplay: { fourColorDeck: true }, updatedAt: 0 });
    expect(a.audio).toEqual({ ...DEFAULT_PREFERENCES.audio, music: false });
    expect(a.gameplay.fourColorDeck).toBe(true);
    expect(a.gameplay.confirmAllIn).toBe(true);
    expect(a.updatedAt).toBe(1_000_000);
    expect(emit).toHaveBeenCalledWith(u.id, 'preferences:updated', { preferences: a });
    // Same-millisecond writes still move forward.
    expect(svc.updatePreferences(u.id, { language: 'de' }).updatedAt).toBe(1_000_001);
  });

  it('rejects a write based on an older version with the current value', () => {
    const { svc, u, tick } = setup();
    const first = svc.updatePreferences(u.id, { language: 'fr', updatedAt: 0 });
    tick(10);
    svc.updatePreferences(u.id, { audio: { sfxVolume: 0.2 }, updatedAt: first.updatedAt });
    expect(() => svc.updatePreferences(u.id, { language: 'es', updatedAt: first.updatedAt })).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'STALE_PREFERENCES', current: expect.objectContaining({ language: 'fr' }) }) }),
    );
  });

  it('keeps exports 24 h, owner-only, 3 per day', () => {
    const { svc, u, users, tick } = setup();
    const other = users.create({ email: null, username: 'other', passwordHash: null, isGuest: true });
    const build = () => ({ exportedAt: 1 }) as never;
    const r = svc.createExport(u.id, build);
    expect(r).toMatchObject({ status: 'READY', downloadPath: `/v1/profile/export-requests/${r.requestId}` });
    expect(svc.exportFile(u.id, r.requestId)).toEqual({ exportedAt: 1 });
    expect(() => svc.exportFile(other.id, r.requestId)).toThrow('Export not found');
    for (let i = 1; i < EXPORTS_PER_DAY; i++) svc.createExport(u.id, build);
    expect(() => svc.createExport(u.id, build)).toThrow('At most 3 exports per day');
    tick(24 * 3600_000 + 1);
    expect(() => svc.exportFile(u.id, r.requestId)).toThrow('Export not found');
    expect(svc.createExport(u.id, build).status).toBe('READY');
  });
});
