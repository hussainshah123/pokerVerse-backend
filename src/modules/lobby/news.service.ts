import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ExtraServerEvents, type NewsCategory, type NewsItem, type NewsListResponse, type NewsUpsertRequest } from '../../contracts/progression.contracts.js';
import { PresenceService } from '../tables/presence.service.js';
import { TablesService } from '../tables/tables.service.js';

type StoredNews = Omit<NewsItem, 'read'>;

const DAY = 24 * 60 * 60 * 1000;

function seed(now: number): StoredNews[] {
  const item = (title: string, body: string, category: NewsCategory, pinned: boolean, ageDays: number, imageKey: string | null): StoredNews => ({
    id: randomUUID(),
    title,
    body,
    category,
    imageKey,
    pinned,
    publishedAt: now - ageDays * DAY,
    expiresAt: null,
  });
  return [
    item('Welcome to PokerVerse!', 'Grab your **daily reward**, try a *Practice* table against bots, then take a seat at Quick Play. Chips are virtual and have no cash value — just fun.', 'NEWS', true, 3, 'news/welcome'),
    item('New: Sit & Go and Tournaments', 'Six-player **Sit & Go** tables start the moment they fill up, and scheduled tournaments run every hour — including a free **Hourly Freeroll**. Find them in the lobby.', 'UPDATE', false, 2, 'news/tournaments'),
    item('Weekend Double XP', 'Every hand earns **double XP** from Saturday 00:00 to Monday 00:00 UTC. Level up faster and unlock new frames and card backs.', 'EVENT', false, 1, 'news/double-xp'),
    item('Fair play, always', 'Cards are shuffled on our servers with a cryptographically secure generator, and nobody — not even VIPs — gets better cards. Spot something odd? Use **Report** on any player profile.', 'NEWS', false, 0, 'news/fair-play'),
  ];
}

/** Announcements with per-user read state. In memory (target table: announcements / announcement_reads). */
@Injectable()
export class NewsService {
  private readonly items: StoredNews[];
  private readonly reads = new Map<string, Set<string>>();
  clock: () => number = () => Date.now();

  constructor(
    private readonly tables: TablesService,
    private readonly presence: PresenceService,
  ) {
    this.items = seed(Date.now());
  }

  private visible(now = this.clock()): StoredNews[] {
    return this.items
      .filter((n) => n.publishedAt <= now && (n.expiresAt === null || n.expiresAt > now))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.publishedAt - a.publishedAt);
  }

  private withRead(userId: string, n: StoredNews): NewsItem {
    return { ...n, read: !!this.reads.get(userId)?.has(n.id) };
  }

  unreadCount(userId: string): number {
    const r = this.reads.get(userId);
    return this.visible().filter((n) => !r?.has(n.id)).length;
  }

  list(userId: string, limit = 20, cursor?: string): NewsListResponse {
    const all = this.visible();
    let start = 0;
    if (cursor) {
      const i = all.findIndex((n) => n.id === cursor);
      start = i === -1 ? all.length : i + 1;
    }
    const page = all.slice(start, start + limit);
    return {
      items: page.map((n) => this.withRead(userId, n)),
      nextCursor: start + limit < all.length ? page[page.length - 1].id : null,
      unreadCount: this.unreadCount(userId),
    };
  }

  get(userId: string, id: string): NewsItem {
    const n = this.visible().find((x) => x.id === id);
    if (!n) throw new NotFoundException('Announcement not found');
    return this.withRead(userId, n);
  }

  markRead(userId: string, id: string): { unreadCount: number } {
    this.get(userId, id);
    let r = this.reads.get(userId);
    if (!r) this.reads.set(userId, (r = new Set()));
    r.add(id);
    return { unreadCount: this.unreadCount(userId) };
  }

  create(input: NewsUpsertRequest): StoredNews {
    const now = this.clock();
    const n: StoredNews = {
      id: randomUUID(),
      title: input.title,
      body: input.body,
      category: input.category,
      imageKey: input.imageKey ?? null,
      pinned: input.pinned ?? false,
      publishedAt: input.publishedAt ?? now,
      expiresAt: input.expiresAt ?? null,
    };
    this.items.push(n);
    if (n.publishedAt <= now) this.announce(n);
    return n;
  }

  update(id: string, patch: Partial<NewsUpsertRequest>): StoredNews {
    const n = this.items.find((x) => x.id === id);
    if (!n) throw new NotFoundException('Announcement not found');
    Object.assign(n, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    return n;
  }

  /** Admin: everything, scheduled and expired included, newest first. */
  listAll(): StoredNews[] {
    return this.items.slice().sort((a, b) => b.publishedAt - a.publishedAt);
  }

  find(id: string): StoredNews | null {
    return this.items.find((x) => x.id === id) ?? null;
  }

  remove(id: string): StoredNews {
    const i = this.items.findIndex((x) => x.id === id);
    if (i === -1) throw new NotFoundException('Announcement not found');
    const [n] = this.items.splice(i, 1);
    for (const r of this.reads.values()) r.delete(id);
    return n;
  }

  /** news:new to everyone online. */
  private announce(n: StoredNews): void {
    for (const userId of this.presence.onlineUserIds()) this.tables.notifyUser(userId, ExtraServerEvents.NewsNew, { item: { ...n, read: false } });
  }
}
