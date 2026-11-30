import { Subject } from 'rxjs';
import { NotificationBus } from '../realtime/notification-bus.js';
import type { UserNotifier } from '../realtime/user-notifier.service.js';
import { PlayerDirectory } from '../social/player-directory.service.js';
import { PrivacyService } from '../social/privacy.service.js';
import { SocialGraph } from '../social/social-graph.js';
import type { HandRecord, TablesService } from '../tables/tables.service.js';
import { UsersRepository, type User } from '../users/users.repository.js';
import { ClubChatService } from './club-chat.service.js';
import { clubLevel, ClubsService } from './clubs.service.js';
import { HandStatsService } from './hand-stats.service.js';

function setup() {
  const users = new UsersRepository();
  const online = new Set<string>();
  const emit = vi.fn();
  const notifier = { emit, isOnline: (id: string) => online.has(id), presence: new Subject(), handle: vi.fn() } as unknown as UserNotifier;
  const privacy = new PrivacyService(new SocialGraph());
  const directory = new PlayerDirectory(users, privacy, notifier);
  const history = new Map<string, HandRecord[]>();
  const tables = { handsOf: (id: string) => history.get(id) ?? [], find: () => undefined } as unknown as TablesService;
  const stats = new HandStatsService(tables);
  const bus = new NotificationBus();
  const notified: { userId: string; type: string }[] = [];
  bus.requests.subscribe((r) => notified.push({ userId: r.userId, type: r.input.type }));
  const clubs = new ClubsService(users, directory, privacy, stats, bus);
  clubs.onModuleInit();
  const chat = new ClubChatService(clubs, users, notifier, bus);
  chat.onModuleInit();
  const mk = (name: string): User => users.create({ email: null, username: name, passwordHash: null, isGuest: true });
  let hand = 0;
  /** A finished cash hand; newest first like TablesService.handsOf. */
  const play = (at: number, deltas: [User, number][], tableName = 'Emerald Lounge') => {
    const rec = {
      handId: `h${hand + 1}`,
      tableId: 't1',
      tableName,
      finishedAt: at,
      result: {
        handId: `h${++hand}`,
        handNumber: hand,
        board: [],
        showdown: [],
        wentToShowdown: false,
        awards: [{ potIndex: 0, amount: Math.max(...deltas.map(([, d]) => d)) * 2, winners: deltas.filter(([, d]) => d > 0).map(([u, d]) => ({ seat: 0, userId: u.id, amount: d })), handName: null }],
        deltas: deltas.map(([u, d], seat) => ({ seat, userId: u.id, delta: d })),
      },
    } as HandRecord;
    for (const [u] of deltas) history.set(u.id, [rec, ...(history.get(u.id) ?? [])]);
  };
  return { users, online, emit, privacy, clubs, chat, stats, mk, play, notified };
}

const create = (s: ReturnType<typeof setup>, owner: User, visibility: 'PUBLIC' | 'PRIVATE' = 'PUBLIC', name = 'River Rats') =>
  s.clubs.create(owner, { name, tag: 'rr', icon: 'spade', visibility, description: 'Friendly club' });

describe('ClubsService', () => {
  it('creates unique clubs, one per player, idempotent on requestId', () => {
    const s = setup();
    const [a, b] = [s.mk('owner1'), s.mk('owner2')];
    const club = s.clubs.create(a, { name: 'River Rats', tag: 'rr', icon: 'spade', visibility: 'PUBLIC', requestId: 'r1' });
    expect(club).toMatchObject({ tag: 'RR', myRole: 'OWNER', memberCount: 1 });
    expect(s.clubs.create(a, { name: 'Other', tag: 'zz', icon: 'spade', visibility: 'PUBLIC', requestId: 'r1' }).clubId).toBe(club.clubId);
    expect(() => s.clubs.create(a, { name: 'Other', tag: 'zz', icon: 'spade', visibility: 'PUBLIC' })).toThrow('Leave your current club');
    expect(() => s.clubs.create(b, { name: 'river rats', tag: 'xx', icon: 'spade', visibility: 'PUBLIC' })).toThrow('name is taken');
    expect(() => s.clubs.create(b, { name: 'Sharks', tag: 'RR', icon: 'spade', visibility: 'PUBLIC' })).toThrow('tag is taken');
    expect(s.clubs.search('river', 10)).toHaveLength(1);
  });

  it('joins public clubs at once and private ones through approval; caps at 50 members', () => {
    const s = setup();
    const owner = s.mk('owner');
    const pub = create(s, owner);
    const p = s.mk('joiner');
    expect(s.clubs.join(p, pub.clubId)).toEqual({ status: 'JOINED' });
    expect(s.clubs.badgeOf(p.id)).toMatchObject({ clubId: pub.clubId, role: 'MEMBER' });

    const owner2 = s.mk('owner2');
    const priv = s.clubs.create(owner2, { name: 'Secret', tag: 'sec', icon: 'crown', visibility: 'PRIVATE' });
    const q = s.mk('applicant');
    expect(s.clubs.join(q, priv.clubId)).toEqual({ status: 'PENDING' });
    expect(s.clubs.detail(q, priv.clubId)).toMatchObject({ myRole: null, myRequestPending: true, pendingRequests: null });
    expect(s.clubs.requests(owner2, priv.clubId)).toHaveLength(1);
    expect(s.notified).toContainEqual({ userId: owner2.id, type: 'CLUB_JOIN_REQUEST' });
    s.clubs.approve(owner2, priv.clubId, q.id);
    expect(s.notified).toContainEqual({ userId: q.id, type: 'CLUB_JOIN_APPROVED' });
    expect(s.clubs.badgeOf(q.id)?.clubId).toBe(priv.clubId);

    for (let i = 0; i < 48; i++) s.clubs.join(s.mk(`filler${i}`), pub.clubId);
    expect(s.clubs.detail(owner, pub.clubId).memberCount).toBe(50);
    expect(() => s.clubs.join(s.mk('latecomer'), pub.clubId)).toThrow('Club is full');
  });

  it('enforces the permission matrix', () => {
    const s = setup();
    const [owner, admin, mod, member, other] = ['own', 'adm', 'mod', 'mem', 'oth'].map((n) => s.mk(`${n}_user`));
    const club = create(s, owner);
    const id = club.clubId;
    for (const u of [admin, mod, member, other]) s.clubs.join(u, id);
    s.clubs.setRole(owner, id, admin.id, 'ADMIN');
    s.clubs.setRole(admin, id, mod.id, 'MODERATOR');

    // ADMIN: edit, kick MEMBER/MODERATOR, cannot promote to ADMIN, cannot touch OWNER, cannot delete club.
    expect(s.clubs.update(admin, id, { description: 'New rules' }).description).toBe('New rules');
    expect(() => s.clubs.setRole(admin, id, member.id, 'ADMIN')).toThrow('role does not allow');
    expect(() => s.clubs.kick(admin, id, owner.id)).toThrow('role does not allow');
    expect(() => s.clubs.deleteClub(admin, id)).toThrow('role does not allow');
    // MODERATOR: cannot kick, approve, edit or pin; can delete messages and mute members.
    expect(() => s.clubs.kick(mod, id, member.id)).toThrow('role does not allow');
    expect(() => s.clubs.update(mod, id, { icon: 'star' })).toThrow('role does not allow');
    expect(() => s.clubs.requests(mod, id)).toThrow('role does not allow');
    const msg = s.chat.post(member, id, 'c1', 'hello club');
    expect(() => s.chat.pin(mod, id, msg.messageId)).toThrow('role does not allow');
    expect(s.chat.mute(mod, id, member.id, 10).mutedUntil).toBeGreaterThan(Date.now());
    expect(() => s.chat.post(member, id, 'c2', 'let me talk')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'MUTED' }) }));
    expect(() => s.chat.mute(mod, id, admin.id, 10)).toThrow('role does not allow');
    s.chat.deleteMessage(mod, id, msg.messageId);
    // MEMBER: chat only.
    expect(() => s.chat.mute(other, id, member.id, 5)).toThrow('role does not allow');
    expect(() => s.clubs.kick(other, id, member.id)).toThrow('role does not allow');
    s.chat.post(other, id, 'o1', 'hi all');

    s.clubs.kick(admin, id, mod.id);
    expect(s.clubs.roleOf(id, mod.id)).toBeNull();
    // OWNER: transfer, then the old owner is ADMIN; the new owner can delete the club.
    s.clubs.setRole(owner, id, admin.id, 'OWNER');
    expect(s.clubs.roleOf(id, owner.id)).toBe('ADMIN');
    s.clubs.deleteClub(admin, id);
    expect(s.clubs.badgeOf(member.id)).toBeNull();
    expect(() => s.clubs.detail(owner, id)).toThrow('Club not found');
  });

  it('hands ownership on when the owner leaves, and dissolves an empty club', () => {
    const s = setup();
    const [o, a, m] = [s.mk('owner'), s.mk('admin'), s.mk('member')];
    const id = create(s, o).clubId;
    s.clubs.join(m, id);
    s.clubs.join(a, id);
    s.clubs.setRole(o, id, a.id, 'ADMIN');
    s.clubs.leave(o, id);
    expect(s.clubs.roleOf(id, a.id)).toBe('OWNER');
    s.clubs.leave(a, id);
    s.clubs.leave(m, id);
    expect(s.clubs.search(undefined, 10)).toEqual([]);
  });

  it('club chat: members only, idempotent, filtered, system lines, pin, pushes to online members', () => {
    const s = setup();
    const [o, m, outsider] = [s.mk('owner'), s.mk('member'), s.mk('outsider')];
    const id = create(s, o).clubId;
    s.online.add(o.id);
    s.clubs.join(m, id);
    expect(() => s.chat.post(outsider, id, 'x', 'hi')).toThrow('not in this club');
    const sent = s.chat.post(m, id, 'c1', 'gg shit hand');
    expect(sent.text).toBe('gg **** hand');
    expect(s.chat.post(m, id, 'c1', 'again').messageId).toBe(sent.messageId);
    s.chat.post(m, id, 'c2', 'nice one @OWNER and @nobody');
    expect(s.notified.filter((n) => n.type === 'CLUB_MENTION')).toEqual([{ userId: o.id, type: 'CLUB_MENTION' }]);
    s.chat.pin(o, id, sent.messageId);
    s.clubs.setRole(o, id, m.id, 'MODERATOR');
    const h = s.chat.history(o, id, undefined, 50);
    expect(h.messages.map((x) => x.system?.event ?? x.kind)).toEqual(['JOINED', 'TEXT', 'TEXT', 'ROLE_CHANGED']);
    expect(h.pinned?.messageId).toBe(sent.messageId);
    const pushed = s.emit.mock.calls.filter((c) => c[0] === o.id).map((c) => c[1]);
    expect(pushed).toEqual(expect.arrayContaining(['club:message', 'club:pinned']));
    expect(s.emit.mock.calls.some((c) => c[0] === m.id)).toBe(false); // offline members get nothing pushed
  });

  it('members listing, stats, leaderboards and club level', () => {
    const s = setup();
    const [o, a, b] = [s.mk('owner'), s.mk('alpha'), s.mk('bravo')];
    const id = create(s, o).clubId;
    s.clubs.join(a, id);
    s.clubs.join(b, id);
    const now = Date.now();
    s.play(now - 1_000, [[a, 500], [b, -500]]);
    s.play(now - 2_000, [[a, -100], [b, 100]]);
    s.play(now - 3_000, [[a, 50], [o, -50]], 'Practice Table'); // practice: ignored
    s.play(now - 10 * 24 * 3600_000, [[b, 900], [o, -900]]); // older than a week
    s.online.add(b.id);

    const lb = s.clubs.leaderboard(id);
    expect(lb.entries.map((e) => [e.player.username, e.score, e.handsWon])).toEqual([
      ['alpha', 400, 1],
      ['bravo', 0, 1],
      ['owner', 0, 0],
    ]);
    s.privacy.update(a.id, { showInLeaderboards: false });
    expect(s.clubs.leaderboard(id).entries.map((e) => e.player.username)).not.toContain('alpha');

    expect(s.clubs.members(id, 'online')[0].username).toBe('bravo');
    expect(s.clubs.members(id, 'role')[0].role).toBe('OWNER');
    expect(s.clubs.members(id, 'role', 'alp').map((m) => m.username)).toEqual(['alpha']);

    const st = s.clubs.clubStats(id);
    expect(st.members).toEqual({ total: 3, online: 1 });
    expect(st.weekly).toEqual({ handsPlayed: 4, chipsWon: 600, activeMembers: 2 });
    expect(st.allTime.handsPlayed).toBe(6);
    expect(st.level).toEqual(clubLevel(40));
    expect(st.trend).toHaveLength(7);
    expect(st.trend[6].handsPlayed).toBeGreaterThanOrEqual(2);
    expect(st.globalRank).toBe(1);
    expect(clubLevel(0)).toEqual({ level: 1, xp: 0, levelStartXp: 0, nextLevelXp: 100 });
    expect(clubLevel(450).level).toBe(3);

    expect(s.stats.recentOpponents(a.id).map((x) => [x.userId, x.handsTogether, x.netVsThem])).toEqual([[b.id, 2, 400]]);
    expect(s.stats.profileStats(a.id)).toEqual({ handsPlayed: 2, handsWon: 1, biggestPot: 1000 });
  });
});
