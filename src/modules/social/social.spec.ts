import { Subject } from 'rxjs';
import { MessagesService } from '../messages/messages.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import type { UserNotifier } from '../realtime/user-notifier.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { PlayerDirectory } from './player-directory.service.js';
import { PrivacyService } from './privacy.service.js';
import { ReportsService } from './reports.service.js';
import { SocialGraph } from './social-graph.js';
import { MAX_FRIENDS, SocialService } from './social.service.js';

function setup() {
  const users = new UsersRepository();
  const online = new Set<string>();
  const presence = new Subject<{ userId: string; online: boolean }>();
  const emit = vi.fn();
  const handlers = new Map<string, (userId: string, payload: unknown) => unknown>();
  const notifier = {
    emit,
    presence,
    isOnline: (id: string) => online.has(id),
    disconnectUser: vi.fn(),
    handle: (e: string, h: (userId: string, payload: unknown) => unknown) => handlers.set(e, h),
  } as unknown as UserNotifier;
  const graph = new SocialGraph();
  const privacy = new PrivacyService(graph);
  const directory = new PlayerDirectory(users, privacy, notifier);
  const bus = new NotificationBus();
  const notified: { userId: string; type: string }[] = [];
  bus.requests.subscribe((r) => notified.push({ userId: r.userId, type: r.input.type }));
  const social = new SocialService(graph, privacy, directory, users, notifier, bus);
  social.onModuleInit();
  const reports = new ReportsService(directory);
  const messages = new MessagesService(users, directory, privacy, reports, notifier, bus);
  messages.onModuleInit();
  const mk = (name: string): User => users.create({ email: null, username: name, passwordHash: null, isGuest: true });
  const events = (to: string, type: string) => emit.mock.calls.filter((c) => c[0] === to && c[1] === type).map((c) => c[2]);
  return { users, online, presence, emit, events, graph, privacy, directory, social, reports, messages, handlers, mk, notified };
}

describe('SocialService', () => {
  it('sends, accepts and removes friends with live events and notifications', () => {
    const { social, mk, events, notified } = setup();
    const s_notified = (id: string) => notified.filter((n) => n.userId === id).map((n) => n.type);
    const a = mk('alice');
    const b = mk('bobby');
    const sent = social.sendRequest(a, b.playerId);
    expect(sent.status).toBe('PENDING');
    expect(events(b.id, 'friend:request')).toHaveLength(1);
    expect(social.sendRequest(a, b.id).request?.requestId).toBe(sent.request!.requestId); // retried

    expect(social.friends(b).incoming).toHaveLength(1);
    const friend = social.accept(b, sent.request!.requestId);
    expect(friend.userId).toBe(a.id);
    expect(events(a.id, 'friend:update')[0]).toMatchObject({ kind: 'ACCEPTED', userId: b.id });
    expect(() => social.sendRequest(a, b.id)).toThrow('already friends');

    expect(s_notified(b.id)).toContain('FRIEND_REQUEST');
    expect(s_notified(a.id)).toContain('FRIEND_ACCEPTED');
    social.removeFriend(a, b.id);
    expect(events(b.id, 'friend:update').at(-1)).toMatchObject({ kind: 'REMOVED', userId: a.id });
    expect(() => social.removeFriend(a, b.id)).toThrow('Not in your friends list');
  });

  it('auto-accepts crossing requests; decline and cancel notify the other side', () => {
    const { social, mk, events } = setup();
    const [a, b, c] = [mk('alice'), mk('bobby'), mk('carol')];
    social.sendRequest(a, b.id);
    expect(social.sendRequest(b, a.id).status).toBe('ACCEPTED');
    const r1 = social.sendRequest(a, c.id).request!;
    social.decline(c, r1.requestId);
    expect(events(a.id, 'friend:update').at(-1)).toMatchObject({ kind: 'DECLINED', requestId: r1.requestId });
    const r2 = social.sendRequest(a, c.id).request!;
    expect(() => social.cancel(c, r2.requestId)).toThrow('Friend request not found');
    social.cancel(a, r2.requestId);
    expect(events(c.id, 'friend:update').at(-1)).toMatchObject({ kind: 'CANCELLED' });
  });

  it('caps friends at 200', () => {
    const { social, graph, mk } = setup();
    const a = mk('alice');
    for (let i = 0; i < MAX_FRIENDS; i++) graph.addFriends(a.id, `fake-${i}`);
    expect(() => social.sendRequest(a, mk('bobby').id)).toThrow(`You already have ${MAX_FRIENDS} friends`);
  });

  it('blocking removes the friendship and stops requests, follows, invites and messages both ways', () => {
    const { social, privacy, messages, mk } = setup();
    const [a, b] = [mk('alice'), mk('bobby')];
    social.sendRequest(a, b.id);
    social.accept(b, social.friends(b).incoming[0].requestId);
    social.follow(a, b.id);
    social.block(b, a.id);
    social.block(b, a.id); // idempotent
    expect(social.friends(a).friends).toEqual([]);
    expect(social.follows(a).followingCount).toBe(0);
    expect(social.isBlocked(a.id, b.id)).toBe(true);
    expect(social.isBlocked(b.id, a.id)).toBe(true);
    expect(() => social.sendRequest(a, b.id)).toThrow('not accepting');
    expect(() => social.follow(a, b.id)).toThrow('not accepting');
    expect(privacy.canInvite(a.id, b.id)).toBe(false);
    expect(() => messages.send(a, b.id, 'm1', 'hi')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'BLOCKED' }) }));
    expect(social.blocks(b).blocked.map((p) => p.userId)).toEqual([a.id]);
    social.unblock(b, a.id);
    expect(privacy.canInvite(a.id, b.id)).toBe(true);
  });

  it('follows are one-directional with counts', () => {
    const { social, mk } = setup();
    const [a, b] = [mk('alice'), mk('bobby')];
    social.follow(a, b.id);
    social.follow(a, b.id);
    expect(social.counts(b.id)).toMatchObject({ followers: 1, following: 0 });
    expect(social.relationship(b.id, a.id)).toMatchObject({ followsYou: true, following: false });
    expect(() => social.follow(a, a.id)).toThrow('yourself');
    social.unfollow(a, b.id);
    expect(social.counts(b.id).followers).toBe(0);
  });

  it('privacy controls: friend requests, invites, online status and presence pushes', () => {
    const { social, privacy, directory, online, presence, mk, events } = setup();
    const [a, b] = [mk('alice'), mk('bobby')];
    privacy.update(b.id, { allowFriendRequests: 'NOBODY', allowInvites: 'FRIENDS' });
    expect(() => social.sendRequest(a, b.id)).toThrow('not accepting');
    expect(privacy.canInvite(a.id, b.id)).toBe(false);
    privacy.update(b.id, { allowFriendRequests: 'EVERYONE' });
    social.accept(b, social.sendRequest(a, b.id).request!.requestId);
    expect(privacy.canInvite(a.id, b.id)).toBe(true);

    online.add(b.id);
    presence.next({ userId: b.id, online: true });
    expect(events(a.id, 'friend:update').at(-1)).toMatchObject({ kind: 'ONLINE', userId: b.id, friend: { online: true } });
    expect(directory.summary(b).online).toBe(true);
    privacy.update(b.id, { showOnlineStatus: false });
    expect(directory.summary(b).online).toBeNull();
    expect(privacy.showsOnline(b.id)).toBe(false);
    const before = events(a.id, 'friend:update').length;
    presence.next({ userId: b.id, online: false });
    expect(events(a.id, 'friend:update')).toHaveLength(before); // hidden: no push
  });

  it('drops everything when an account is deleted', () => {
    const { social, users, mk, events } = setup();
    const [a, b] = [mk('alice'), mk('bobby')];
    social.accept(b, social.sendRequest(a, b.id).request!.requestId);
    social.follow(b, a.id);
    users.anonymize(a.id);
    expect(social.friends(b).friends).toEqual([]);
    expect(social.counts(a.id)).toMatchObject({ friends: 0, followers: 0, following: 0 });
    expect(events(b.id, 'friend:update').at(-1)).toMatchObject({ kind: 'REMOVED', userId: a.id });
  });
});

describe('ReportsService', () => {
  it('stores reports, dedupes retries and rate-limits per reporter', () => {
    const { reports, mk } = setup();
    const a = mk('alice');
    const targets = Array.from({ length: 11 }, (_, i) => mk(`target${i}`));
    const r1 = reports.create(a, { targetUserId: targets[0].playerId, reason: 'CHEATING', details: 'chip dumping' });
    expect(reports.create(a, { targetUserId: targets[0].id, reason: 'CHEATING' }).reportId).toBe(r1.reportId);
    for (let i = 1; i < 10; i++) reports.create(a, { targetUserId: targets[i].id, reason: 'BAD_NAME' });
    expect(() => reports.create(a, { targetUserId: targets[10].id, reason: 'OTHER' })).toThrow('Too many reports');
    expect(reports.list({ targetUserId: targets[0].id })[0]).toMatchObject({ reporterId: a.id, reason: 'CHEATING', details: 'chip dumping', status: 'OPEN' });
    expect(() => reports.create(a, { targetUserId: a.id, reason: 'OTHER' })).toThrow('yourself');
  });
});

describe('MessagesService (direct messages)', () => {
  function friends(s: ReturnType<typeof setup>, x: User, y: User) {
    s.social.accept(y, s.social.sendRequest(x, y.id).request!.requestId);
  }

  it('sends idempotently, filters text, pages history and tracks unread/read', () => {
    const s = setup();
    const [a, b] = [s.mk('alice'), s.mk('bobby')];
    expect(() => s.messages.send(a, b.id, 'c0', 'hi')).toThrow('not accepting messages'); // default FRIENDS
    friends(s, a, b);
    const m1 = s.messages.send(a, b.id, 'c1', 'hello you shit');
    expect(m1.text).toBe('hello you ****');
    expect(s.messages.send(a, b.id, 'c1', 'different').messageId).toBe(m1.messageId);
    expect(s.events(b.id, 'dm:message')).toHaveLength(1);
    expect(s.notified.filter((n) => n.type === 'DM_RECEIVED').map((n) => n.userId)).toEqual([b.id]);
    for (let i = 2; i <= 5; i++) s.messages.send(i % 2 ? a : b, i % 2 ? b.id : a.id, `c${i}`, `msg ${i}`);

    // b replied at seq 4, which counts as having read up to there: only seq 5 is unread.
    expect(s.messages.unreadTotal(b.id)).toBe(1);
    const page = s.messages.history(b, a.id, undefined, 2);
    expect(page.messages.map((m) => m.seq)).toEqual([4, 5]);
    expect(s.messages.history(b, a.id, page.nextBefore!, 10).messages.map((m) => m.seq)).toEqual([1, 2, 3]);

    const convo = s.messages.list(b).conversations[0];
    expect(convo).toMatchObject({ unread: 1, player: { userId: a.id }, lastMessage: { seq: 5 } });
    expect(s.messages.markRead(b, a.id, 5)).toEqual({ upTo: 5, unreadTotal: 0 });
    expect(s.events(a.id, 'dm:read').at(-1)).toEqual({ userId: b.id, upTo: 5 });
  });

  it('soft-deletes own messages, reports received ones with the text, rate-limits and respects NOBODY', () => {
    const s = setup();
    const [a, b] = [s.mk('alice'), s.mk('bobby')];
    friends(s, a, b);
    const m = s.messages.send(a, b.id, 'x1', 'rude words here');
    expect(() => s.messages.delete(b, a.id, m.messageId)).toThrow('Message not found');
    const receipt = s.messages.report(b, a.id, m.messageId, { reason: 'ABUSIVE_CHAT' });
    expect(s.reports.list()[0]).toMatchObject({ reportId: receipt.reportId, messageId: m.messageId, messageText: 'rude words here', targetUserId: a.id });
    s.messages.delete(a, b.id, m.messageId);
    expect(s.messages.history(b, a.id, undefined, 10).messages[0]).toMatchObject({ deleted: true, text: '' });
    expect(s.events(b.id, 'dm:deleted')).toHaveLength(1);

    for (let i = 0; i < 19; i++) s.messages.send(a, b.id, `r${i}`, 'spam');
    expect(() => s.messages.send(a, b.id, 'r-over', 'spam')).toThrow('too fast');

    s.privacy.update(a.id, { allowMessages: 'NOBODY' });
    expect(() => s.messages.send(b, a.id, 'n1', 'hey')).toThrow('not accepting messages');
  });

  it('relays typing over the socket, throttled and only when allowed', () => {
    const s = setup();
    const [a, b, c] = [s.mk('alice'), s.mk('bobby'), s.mk('carol')];
    friends(s, a, b);
    const typing = s.handlers.get('dm:typing')!;
    expect(typing(a.id, { toUserId: b.id })).toEqual({ ok: true });
    typing(a.id, { toUserId: b.id });
    expect(s.events(b.id, 'dm:typing')).toEqual([{ userId: a.id }]);
    expect(typing(a.id, { toUserId: c.id })).toEqual({ ok: false, error: 'NOT_ALLOWED' });
    expect(typing(a.id, { nope: 1 })).toMatchObject({ ok: false });
  });
});
