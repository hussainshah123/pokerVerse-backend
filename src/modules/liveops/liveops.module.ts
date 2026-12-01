import { Controller, Get, Injectable, Module } from '@nestjs/common';
import type { ActiveEventsResponse, LiveEvent } from '../../contracts/progression.contracts.js';

const DAY = 24 * 60 * 60 * 1000;
const UPCOMING_WINDOW_MS = 14 * DAY;

/**
 * Fixed, time-boxed events (edit here, or `setEvents` from an admin tool).
 * Rewards are virtual chips/cosmetics only.
 */
export const STATIC_EVENTS: LiveEvent[] = [
  {
    id: 'royal-flush-bonus-2026-12',
    title: 'Royal Flush Bonus',
    description: 'Win a pot with a Royal Flush at a cash or private table for 25,000 bonus chips.',
    startsAt: Date.UTC(2026, 11, 1),
    endsAt: Date.UTC(2027, 0, 1),
    effects: { royalFlushBonusChips: 25_000 },
  },
  {
    id: 'holiday-missions-2026',
    title: 'Holiday Mission Boost',
    description: 'Mission chip rewards x1.5.',
    startsAt: Date.UTC(2026, 11, 20),
    endsAt: Date.UTC(2027, 0, 3),
    effects: { missionChipMultiplier: 1.5 },
  },
];

/** Recurring "Weekend Double XP": Saturday 00:00 UTC to Monday 00:00 UTC. */
export function weekendEvent(anyTimeInWeek: number): LiveEvent {
  const d = new Date(anyTimeInWeek);
  const dayIdx = (d.getUTCDay() + 6) % 7; // Monday = 0
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - dayIdx * DAY;
  const start = monday + 5 * DAY;
  const key = new Date(start).toISOString().slice(0, 10);
  return {
    id: `weekend-double-xp-${key}`,
    title: 'Weekend Double XP',
    description: 'Every hand earns double XP all weekend.',
    startsAt: start,
    endsAt: start + 2 * DAY,
    effects: { xpMultiplier: 2 },
  };
}

@Injectable()
export class LiveOpsService {
  private override: LiveEvent[] | null = null;
  /** Events created from the admin console (added to the schedule). */
  private readonly adminEvents: LiveEvent[] = [];
  /** Built-in event id → forced end time (admin "end now"). */
  private readonly endedEarly = new Map<string, number>();
  clock: () => number = () => Date.now();

  addEvent(e: LiveEvent): LiveEvent {
    this.adminEvents.push({ ...e, effects: { ...e.effects } });
    return e;
  }

  isAdminEvent(id: string): boolean {
    return this.adminEvents.some((e) => e.id === id);
  }

  /** Ends an event now (admin events are shortened, built-in ones overridden). Returns the updated event or null. */
  endEvent(id: string, now = this.clock()): LiveEvent | null {
    const own = this.adminEvents.find((e) => e.id === id);
    if (own) {
      own.endsAt = Math.max(own.startsAt, Math.min(own.endsAt, now));
      return { ...own };
    }
    const builtIn = this.all(now).find((e) => e.id === id);
    if (!builtIn) return null;
    this.endedEarly.set(id, Math.max(builtIn.startsAt, Math.min(builtIn.endsAt, now)));
    return this.all(now).find((e) => e.id === id) ?? null;
  }

  /** Replace the whole schedule (tests, admin). `null` restores the default. */
  setEvents(events: LiveEvent[] | null): void {
    this.override = events;
  }

  all(now = this.clock()): LiveEvent[] {
    if (this.override) return this.override;
    const base = [...STATIC_EVENTS, weekendEvent(now), weekendEvent(now + 7 * DAY)].map((e) =>
      this.endedEarly.has(e.id) ? { ...e, endsAt: this.endedEarly.get(e.id)! } : e,
    );
    return [...base, ...this.adminEvents.map((e) => ({ ...e }))];
  }

  active(now = this.clock()): LiveEvent[] {
    return this.all(now).filter((e) => e.startsAt <= now && now < e.endsAt);
  }

  upcoming(now = this.clock()): LiveEvent[] {
    return this.all(now)
      .filter((e) => e.startsAt > now && e.startsAt - now <= UPCOMING_WINDOW_MS)
      .sort((a, b) => a.startsAt - b.startsAt);
  }

  /** Highest active XP multiplier (multipliers don't stack). */
  xpMultiplier(now = this.clock()): number {
    return Math.max(1, ...this.active(now).map((e) => e.effects.xpMultiplier ?? 1));
  }

  missionChipMultiplier(now = this.clock()): number {
    return Math.max(1, ...this.active(now).map((e) => e.effects.missionChipMultiplier ?? 1));
  }

  royalFlushBonus(now = this.clock()): { eventId: string; chips: number } | null {
    const e = this.active(now).find((x) => (x.effects.royalFlushBonusChips ?? 0) > 0);
    return e ? { eventId: e.id, chips: e.effects.royalFlushBonusChips! } : null;
  }
}

@Controller('events')
export class LiveOpsController {
  constructor(private readonly liveops: LiveOpsService) {}

  @Get('active')
  active(): ActiveEventsResponse {
    return { active: this.liveops.active(), upcoming: this.liveops.upcoming() };
  }
}

@Module({
  controllers: [LiveOpsController],
  providers: [LiveOpsService],
  exports: [LiveOpsService],
})
export class LiveOpsModule {}
