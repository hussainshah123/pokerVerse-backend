import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { BannerView, PublicBanner, UpsertBannerRequest } from '../../contracts/admin.contracts.js';

type StoredBanner = Omit<BannerView, 'live'>;

/**
 * Lobby banners (featured events / announcements): image key + deep link +
 * active window, managed from the admin console, shown by GET /v1/banners.
 * In memory (target table `banners`).
 */
@Injectable()
export class BannersService {
  private readonly items = new Map<string, StoredBanner>();
  clock: () => number = () => Date.now();

  private live(b: StoredBanner, now: number): boolean {
    return b.active && b.startsAt <= now && (b.endsAt === null || b.endsAt > now);
  }

  private view(b: StoredBanner, now = this.clock()): BannerView {
    return { ...b, live: this.live(b, now) };
  }

  list(): BannerView[] {
    const now = this.clock();
    return [...this.items.values()].sort((a, b) => b.priority - a.priority || b.createdAt - a.createdAt).map((b) => this.view(b, now));
  }

  /** What players see: live banners, highest priority first. */
  active(): PublicBanner[] {
    const now = this.clock();
    return [...this.items.values()]
      .filter((b) => this.live(b, now))
      .sort((a, b) => b.priority - a.priority || b.createdAt - a.createdAt)
      .map((b) => ({ bannerId: b.bannerId, title: b.title, subtitle: b.subtitle, imageKey: b.imageKey, deepLink: b.deepLink, endsAt: b.endsAt }));
  }

  get(id: string): BannerView {
    const b = this.items.get(id);
    if (!b) throw new NotFoundException('Banner not found');
    return this.view(b);
  }

  create(input: UpsertBannerRequest): BannerView {
    const now = this.clock();
    const b: StoredBanner = {
      bannerId: randomUUID(),
      title: input.title,
      subtitle: input.subtitle ?? null,
      imageKey: input.imageKey,
      deepLink: input.deepLink ?? null,
      startsAt: input.startsAt ?? now,
      endsAt: input.endsAt ?? null,
      priority: input.priority ?? 0,
      active: input.active ?? true,
      createdAt: now,
    };
    this.items.set(b.bannerId, b);
    return this.view(b, now);
  }

  update(id: string, patch: Partial<UpsertBannerRequest>): { before: BannerView; after: BannerView } {
    const b = this.items.get(id);
    if (!b) throw new NotFoundException('Banner not found');
    const before = this.view(b);
    Object.assign(b, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    return { before, after: this.view(b) };
  }

  remove(id: string): BannerView {
    const b = this.items.get(id);
    if (!b) throw new NotFoundException('Banner not found');
    this.items.delete(id);
    return this.view(b);
  }
}
