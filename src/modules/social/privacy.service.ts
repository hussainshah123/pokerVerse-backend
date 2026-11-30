import { Injectable } from '@nestjs/common';
import type { PrivacySettings, UpdatePrivacyRequest } from '../../contracts/accounts.contracts.js';
import { SocialGraph } from './social-graph.js';

export const DEFAULT_PRIVACY: Readonly<PrivacySettings> = {
  showOnlineStatus: true,
  allowFriendRequests: 'EVERYONE',
  allowInvites: 'EVERYONE',
  allowMessages: 'FRIENDS',
  showInLeaderboards: true,
};

/**
 * Per-player privacy controls and the checks built on them. Other modules
 * call `canInvite()` before delivering a play invite, `showsOnline()` before
 * listing someone as online, and `showsInLeaderboards()` before ranking them.
 */
@Injectable()
export class PrivacyService {
  private readonly settings = new Map<string, PrivacySettings>();

  constructor(private readonly graph: SocialGraph) {}

  get(userId: string): PrivacySettings {
    return { ...(this.settings.get(userId) ?? DEFAULT_PRIVACY) };
  }

  update(userId: string, patch: UpdatePrivacyRequest): PrivacySettings {
    const next = { ...this.get(userId), ...stripUndefined(patch) };
    this.settings.set(userId, next);
    return { ...next };
  }

  /** Either side blocked the other. */
  isBlocked(a: string, b: string): boolean {
    return this.graph.hasBlocked(a, b) || this.graph.hasBlocked(b, a);
  }

  /** May `fromUserId` send `toUserId` a table/event invite? */
  canInvite(fromUserId: string, toUserId: string): boolean {
    if (fromUserId === toUserId || this.isBlocked(fromUserId, toUserId)) return false;
    const mode = this.get(toUserId).allowInvites;
    if (mode === 'NOBODY') return false;
    if (mode === 'FRIENDS') return this.graph.areFriends(fromUserId, toUserId);
    return true;
  }

  /** May `fromUserId` send `toUserId` a direct message? (Blocks are checked separately, to answer BLOCKED.) */
  canMessage(fromUserId: string, toUserId: string): boolean {
    if (fromUserId === toUserId) return false;
    const mode = this.get(toUserId).allowMessages;
    if (mode === 'NOBODY') return false;
    if (mode === 'FRIENDS') return this.graph.areFriends(fromUserId, toUserId);
    return true;
  }

  canFriendRequest(fromUserId: string, toUserId: string): boolean {
    if (fromUserId === toUserId || this.isBlocked(fromUserId, toUserId)) return false;
    return this.get(toUserId).allowFriendRequests === 'EVERYONE';
  }

  /** Whether others may see this player's online/offline status. */
  showsOnline(userId: string): boolean {
    return this.get(userId).showOnlineStatus;
  }

  showsInLeaderboards(userId: string): boolean {
    return this.get(userId).showInLeaderboards;
  }

  forget(userId: string): void {
    this.settings.delete(userId);
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
