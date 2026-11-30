import { LiveOpsService, weekendEvent } from './liveops.module.js';

describe('LiveOpsService', () => {
  it('runs Weekend Double XP from Saturday to Monday (UTC)', () => {
    const svc = new LiveOpsService();
    const sat = Date.UTC(2026, 11, 5, 10); // Saturday
    const mon = Date.UTC(2026, 10, 30, 10); // Monday
    expect(weekendEvent(mon).startsAt).toBe(Date.UTC(2026, 11, 5));
    expect(weekendEvent(mon).endsAt).toBe(Date.UTC(2026, 11, 7));
    expect(svc.xpMultiplier(sat)).toBe(2);
    expect(svc.xpMultiplier(mon)).toBe(1);
    expect(svc.upcoming(mon).some((e) => e.title === 'Weekend Double XP')).toBe(true);
  });

  it('exposes the configured time-boxed bonuses and supports overrides', () => {
    const svc = new LiveOpsService();
    expect(svc.royalFlushBonus(Date.UTC(2026, 11, 10))).toMatchObject({ chips: 25_000 });
    expect(svc.royalFlushBonus(Date.UTC(2027, 1, 10))).toBeNull();
    expect(svc.missionChipMultiplier(Date.UTC(2026, 11, 24))).toBe(1.5);
    svc.setEvents([]);
    expect(svc.active(Date.UTC(2026, 11, 5, 10))).toEqual([]);
  });
});
