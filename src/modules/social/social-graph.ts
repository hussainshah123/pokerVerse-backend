import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export interface FriendRequestRecord {
  id: string;
  fromId: string;
  toId: string;
  createdAt: number;
}

/**
 * In-memory friends / requests / blocks / follows. Mirrors `friend_requests`,
 * `friendships`, `user_blocks` and `follows` (spec §10). Pure data: the rules
 * live in SocialService.
 */
@Injectable()
export class SocialGraph {
  /** userId -> friendId -> since */
  private readonly friends = new Map<string, Map<string, number>>();
  private readonly requests = new Map<string, FriendRequestRecord>();
  /** `${from}>${to}` -> request id */
  private readonly requestByPair = new Map<string, string>();
  /** blocker -> blocked */
  private readonly blocks = new Map<string, Set<string>>();
  /** follower -> followees, and the reverse */
  private readonly following = new Map<string, Set<string>>();
  private readonly followers = new Map<string, Set<string>>();

  // ------------------------------------------------------------ friends --

  areFriends(a: string, b: string): boolean {
    return this.friends.get(a)?.has(b) ?? false;
  }

  /** When they became friends, or `null`. */
  friendSince(a: string, b: string): number | null {
    return this.friends.get(a)?.get(b) ?? null;
  }

  friendsOf(userId: string): { userId: string; since: number }[] {
    return [...(this.friends.get(userId) ?? [])].map(([id, since]) => ({ userId: id, since }));
  }

  friendCount(userId: string): number {
    return this.friends.get(userId)?.size ?? 0;
  }

  addFriends(a: string, b: string, at = Date.now()): void {
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      let m = this.friends.get(x);
      if (!m) this.friends.set(x, (m = new Map()));
      if (!m.has(y)) m.set(y, at);
    }
  }

  removeFriends(a: string, b: string): boolean {
    const had = this.areFriends(a, b);
    this.friends.get(a)?.delete(b);
    this.friends.get(b)?.delete(a);
    return had;
  }

  // ----------------------------------------------------------- requests --

  request(id: string): FriendRequestRecord | undefined {
    return this.requests.get(id);
  }

  pendingBetween(from: string, to: string): FriendRequestRecord | undefined {
    const id = this.requestByPair.get(`${from}>${to}`);
    return id ? this.requests.get(id) : undefined;
  }

  addRequest(fromId: string, toId: string, at = Date.now()): FriendRequestRecord {
    const r: FriendRequestRecord = { id: randomUUID(), fromId, toId, createdAt: at };
    this.requests.set(r.id, r);
    this.requestByPair.set(`${fromId}>${toId}`, r.id);
    return r;
  }

  removeRequest(id: string): FriendRequestRecord | undefined {
    const r = this.requests.get(id);
    if (!r) return undefined;
    this.requests.delete(id);
    this.requestByPair.delete(`${r.fromId}>${r.toId}`);
    return r;
  }

  incoming(userId: string): FriendRequestRecord[] {
    return [...this.requests.values()].filter((r) => r.toId === userId).sort((a, b) => b.createdAt - a.createdAt);
  }

  outgoing(userId: string): FriendRequestRecord[] {
    return [...this.requests.values()].filter((r) => r.fromId === userId).sort((a, b) => b.createdAt - a.createdAt);
  }

  // ------------------------------------------------------------- blocks --

  /** `blocker` has blocked `blocked`. */
  hasBlocked(blocker: string, blocked: string): boolean {
    return this.blocks.get(blocker)?.has(blocked) ?? false;
  }

  blockedBy(userId: string): string[] {
    return [...(this.blocks.get(userId) ?? [])];
  }

  block(blocker: string, blocked: string): void {
    let s = this.blocks.get(blocker);
    if (!s) this.blocks.set(blocker, (s = new Set()));
    s.add(blocked);
  }

  unblock(blocker: string, blocked: string): void {
    this.blocks.get(blocker)?.delete(blocked);
  }

  // ------------------------------------------------------------ follows --

  isFollowing(follower: string, followee: string): boolean {
    return this.following.get(follower)?.has(followee) ?? false;
  }

  follow(follower: string, followee: string): void {
    let a = this.following.get(follower);
    if (!a) this.following.set(follower, (a = new Set()));
    a.add(followee);
    let b = this.followers.get(followee);
    if (!b) this.followers.set(followee, (b = new Set()));
    b.add(follower);
  }

  unfollow(follower: string, followee: string): void {
    this.following.get(follower)?.delete(followee);
    this.followers.get(followee)?.delete(follower);
  }

  followingOf(userId: string): string[] {
    return [...(this.following.get(userId) ?? [])];
  }

  followersOf(userId: string): string[] {
    return [...(this.followers.get(userId) ?? [])];
  }

  // ------------------------------------------------------------ cleanup --

  /** Drops every edge touching the user (account deletion). Returns the former friends. */
  removeUser(userId: string): string[] {
    const former = this.friendsOf(userId).map((f) => f.userId);
    for (const f of former) this.removeFriends(userId, f);
    this.friends.delete(userId);
    for (const r of this.requests.values()) if (r.fromId === userId || r.toId === userId) this.removeRequest(r.id);
    this.blocks.delete(userId);
    for (const s of this.blocks.values()) s.delete(userId);
    for (const f of this.followingOf(userId)) this.unfollow(userId, f);
    for (const f of this.followersOf(userId)) this.unfollow(f, userId);
    this.following.delete(userId);
    this.followers.delete(userId);
    return former;
  }
}
