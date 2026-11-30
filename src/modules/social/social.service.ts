import { HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import {
  AccountServerEvents,
  type BlocksResponse,
  type FollowsResponse,
  type FriendRequestEventPayload,
  type FriendRequestView,
  type FriendsResponse,
  type FriendUpdateEventPayload,
  type FriendUpdateKind,
  type FriendView,
  type SendFriendRequestResponse,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { PlayerDirectory } from './player-directory.service.js';
import { PrivacyService } from './privacy.service.js';
import { SocialGraph, type FriendRequestRecord } from './social-graph.js';

export const MAX_FRIENDS = 200;
export const MAX_PENDING_OUTGOING = 50;
export const MAX_BLOCKS = 500;
export const MAX_FOLLOWING = 1_000;

const notAllowed = () => accountError(HttpStatus.FORBIDDEN, 'NOT_ALLOWED', 'This player is not accepting that from you');

/**
 * Friends, blocks and follows. Blocking is symmetric in effect: neither side
 * can friend-request, follow, invite or message the other. The error never
 * says which side blocked, or whether it was a block or a privacy setting.
 */
@Injectable()
export class SocialService implements OnModuleInit, OnModuleDestroy {
  private readonly subs: Subscription[] = [];

  constructor(
    private readonly graph: SocialGraph,
    private readonly privacy: PrivacyService,
    private readonly directory: PlayerDirectory,
    private readonly users: UsersRepository,
    private readonly notifier: UserNotifier,
    private readonly bus: NotificationBus,
  ) {}

  onModuleInit(): void {
    this.subs.push(
      this.notifier.presence.subscribe(({ userId, online }) => this.pushPresence(userId, online)),
      this.users.deletions.subscribe((userId) => this.forgetUser(userId)),
    );
  }

  onModuleDestroy(): void {
    for (const s of this.subs) s.unsubscribe();
  }

  friendSince(a: string, b: string): number | null {
    return this.graph.friendSince(a, b);
  }

  /** For the gateway: hide chat / refuse messages between these two. */
  isBlocked(a: string, b: string): boolean {
    return this.privacy.isBlocked(a, b);
  }

  // ------------------------------------------------------------ friends --

  friends(user: User): FriendsResponse {
    return {
      friends: this.friendViews(user.id),
      incoming: this.graph.incoming(user.id).map((r) => this.requestView(r)).filter((r) => r !== null),
      outgoing: this.graph.outgoing(user.id).map((r) => this.requestView(r)).filter((r) => r !== null),
      max: MAX_FRIENDS,
    };
  }

  friendViews(userId: string): FriendView[] {
    const out: FriendView[] = [];
    for (const f of this.graph.friendsOf(userId)) {
      const u = this.users.findById(f.userId);
      if (u) out.push({ ...this.directory.summary(u), since: f.since });
    }
    // Online first, then by name.
    return out.sort((a, b) => Number(b.online === true) - Number(a.online === true) || a.username.localeCompare(b.username));
  }

  sendRequest(user: User, target: string): SendFriendRequestResponse {
    const to = this.directory.require(target, user.id);
    if (this.graph.areFriends(user.id, to.id)) throw accountError(HttpStatus.CONFLICT, 'ALREADY_FRIENDS', 'You are already friends');
    if (!this.privacy.canFriendRequest(user.id, to.id)) throw notAllowed();
    const mine = this.graph.pendingBetween(user.id, to.id);
    if (mine) return { status: 'PENDING', request: this.requestView(mine), friend: null }; // retried send
    const theirs = this.graph.pendingBetween(to.id, user.id);
    if (theirs) return { status: 'ACCEPTED', request: null, friend: this.accept(user, theirs.id) };
    this.assertRoom(user.id, to.id);
    if (this.graph.outgoing(user.id).length >= MAX_PENDING_OUTGOING) {
      throw accountError(HttpStatus.CONFLICT, 'TOO_MANY_PENDING_REQUESTS', 'Too many pending friend requests');
    }
    const r = this.graph.addRequest(user.id, to.id);
    const view = this.requestView(r)!;
    this.notifier.emit<FriendRequestEventPayload>(to.id, AccountServerEvents.FriendRequest, { request: view });
    this.bus.notify(to.id, {
      type: 'FRIEND_REQUEST',
      category: 'FRIENDS',
      title: 'New friend request',
      body: `${user.username} wants to be your friend`,
      data: { requestId: r.id, userId: user.id },
    });
    return { status: 'PENDING', request: view, friend: null };
  }

  accept(user: User, requestId: string): FriendView {
    const r = this.graph.request(requestId);
    if (!r || r.toId !== user.id) throw requestNotFound();
    const from = this.users.findById(r.fromId);
    if (!from || this.privacy.isBlocked(user.id, r.fromId)) {
      this.graph.removeRequest(r.id);
      throw requestNotFound();
    }
    this.assertRoom(user.id, from.id);
    this.graph.removeRequest(r.id);
    const reverse = this.graph.pendingBetween(user.id, from.id);
    if (reverse) this.graph.removeRequest(reverse.id);
    const since = Date.now();
    this.graph.addFriends(user.id, from.id, since);
    const friendForMe: FriendView = { ...this.directory.summary(from), since };
    const friendForThem: FriendView = { ...this.directory.summary(user), since };
    this.update(from.id, 'ACCEPTED', user.id, friendForThem, r.id);
    this.update(user.id, 'ACCEPTED', from.id, friendForMe, r.id); // the acceptor's other devices
    this.bus.notify(from.id, {
      type: 'FRIEND_ACCEPTED',
      category: 'FRIENDS',
      title: 'Friend request accepted',
      body: `${user.username} is now your friend`,
      data: { userId: user.id },
    });
    return friendForMe;
  }

  decline(user: User, requestId: string): void {
    const r = this.graph.request(requestId);
    if (!r || r.toId !== user.id) throw requestNotFound();
    this.graph.removeRequest(r.id);
    this.update(r.fromId, 'DECLINED', user.id, null, r.id);
  }

  cancel(user: User, requestId: string): void {
    const r = this.graph.request(requestId);
    if (!r || r.fromId !== user.id) throw requestNotFound();
    this.graph.removeRequest(r.id);
    this.update(r.toId, 'CANCELLED', user.id, null, r.id);
  }

  removeFriend(user: User, target: string): void {
    const other = this.directory.find(target)?.id ?? target;
    if (!this.graph.removeFriends(user.id, other)) throw accountError(HttpStatus.NOT_FOUND, 'NOT_FRIENDS', 'Not in your friends list');
    this.update(other, 'REMOVED', user.id, null, null);
    this.update(user.id, 'REMOVED', other, null, null);
  }

  // ------------------------------------------------------------- blocks --

  block(user: User, target: string): void {
    const t = this.directory.require(target, user.id);
    if (this.graph.hasBlocked(user.id, t.id)) return; // idempotent
    if (this.graph.blockedBy(user.id).length >= MAX_BLOCKS) throw accountError(HttpStatus.CONFLICT, 'BLOCK_LIMIT', 'Block list is full');
    this.graph.block(user.id, t.id);
    if (this.graph.removeFriends(user.id, t.id)) {
      this.update(t.id, 'REMOVED', user.id, null, null);
      this.update(user.id, 'REMOVED', t.id, null, null);
    }
    for (const r of [this.graph.pendingBetween(user.id, t.id), this.graph.pendingBetween(t.id, user.id)]) if (r) this.graph.removeRequest(r.id);
    this.graph.unfollow(user.id, t.id);
    this.graph.unfollow(t.id, user.id);
  }

  unblock(user: User, target: string): void {
    const id = this.directory.find(target)?.id ?? target;
    this.graph.unblock(user.id, id);
  }

  blocks(user: User): BlocksResponse {
    return { blocked: this.directory.summaries(this.graph.blockedBy(user.id)) };
  }

  // ------------------------------------------------------------ follows --

  follow(user: User, target: string): void {
    const t = this.directory.require(target, user.id);
    if (this.privacy.isBlocked(user.id, t.id)) throw notAllowed();
    if (this.graph.isFollowing(user.id, t.id)) return;
    if (this.graph.followingOf(user.id).length >= MAX_FOLLOWING) throw notAllowed();
    this.graph.follow(user.id, t.id);
  }

  unfollow(user: User, target: string): void {
    const id = this.directory.find(target)?.id ?? target;
    this.graph.unfollow(user.id, id);
  }

  follows(user: User): FollowsResponse {
    const following = this.directory.summaries(this.graph.followingOf(user.id));
    const followers = this.directory.summaries(this.graph.followersOf(user.id));
    return { following, followers, followingCount: following.length, followersCount: followers.length };
  }

  counts(userId: string): { friends: number; followers: number; following: number; pendingIncoming: number } {
    return {
      friends: this.graph.friendCount(userId),
      followers: this.graph.followersOf(userId).length,
      following: this.graph.followingOf(userId).length,
      pendingIncoming: this.graph.incoming(userId).length,
    };
  }

  /** Viewer -> player relationship, for public profiles. */
  relationship(viewerId: string, playerId: string) {
    const self = viewerId === playerId;
    return {
      self,
      friend: this.graph.areFriends(viewerId, playerId),
      request: this.graph.pendingBetween(viewerId, playerId)
        ? ('OUTGOING' as const)
        : this.graph.pendingBetween(playerId, viewerId)
          ? ('INCOMING' as const)
          : ('NONE' as const),
      following: this.graph.isFollowing(viewerId, playerId),
      followsYou: this.graph.isFollowing(playerId, viewerId),
      blocked: this.graph.hasBlocked(viewerId, playerId),
      canInvite: !self && this.privacy.canInvite(viewerId, playerId),
      canFriendRequest: !self && !this.graph.areFriends(viewerId, playerId) && this.privacy.canFriendRequest(viewerId, playerId),
    };
  }

  // ----------------------------------------------------------- internals --

  private assertRoom(a: string, b: string): void {
    if (this.graph.friendCount(a) >= MAX_FRIENDS) throw accountError(HttpStatus.CONFLICT, 'FRIEND_LIMIT', `You already have ${MAX_FRIENDS} friends`);
    if (this.graph.friendCount(b) >= MAX_FRIENDS) throw accountError(HttpStatus.CONFLICT, 'FRIEND_LIMIT', "That player's friend list is full");
  }

  private requestView(r: FriendRequestRecord): FriendRequestView | null {
    const from = this.users.findById(r.fromId);
    const to = this.users.findById(r.toId);
    if (!from || !to) return null;
    return { requestId: r.id, from: this.directory.summary(from), to: this.directory.summary(to), createdAt: r.createdAt };
  }

  private update(to: string, kind: FriendUpdateKind, userId: string, friend: FriendView | null, requestId: string | null): void {
    this.notifier.emit<FriendUpdateEventPayload>(to, AccountServerEvents.FriendUpdate, { kind, userId, friend, requestId });
  }

  private pushPresence(userId: string, online: boolean): void {
    if (!this.privacy.showsOnline(userId)) return;
    const friends = this.graph.friendsOf(userId);
    if (!friends.length) return;
    const user = this.users.findById(userId);
    if (!user) return;
    const summary = { ...this.directory.summary(user), online };
    for (const f of friends) this.update(f.userId, online ? 'ONLINE' : 'OFFLINE', userId, { ...summary, since: f.since }, null);
  }

  private forgetUser(userId: string): void {
    const former = this.graph.removeUser(userId);
    this.privacy.forget(userId);
    for (const f of former) this.update(f, 'REMOVED', userId, null, null);
  }
}

function requestNotFound() {
  return accountError(HttpStatus.NOT_FOUND, 'REQUEST_NOT_FOUND', 'Friend request not found');
}
