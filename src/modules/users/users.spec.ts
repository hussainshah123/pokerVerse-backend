import { PLAYER_ID_PATTERN } from '../../contracts/accounts.contracts.js';
import { AvatarsService } from './avatars.service.js';
import { isCountryCode, COUNTRIES } from './countries.js';
import { containsProfanity, generatePlayerId, looksLikePlayerId, usernameProblem } from './username-policy.js';
import { UsersRepository } from './users.repository.js';

describe('username policy', () => {
  it('enforces length, charset, reserved words and profanity', () => {
    expect(usernameProblem('ok_name1')).toBeNull();
    expect(usernameProblem('ab')).toBe('INVALID');
    expect(usernameProblem('a'.repeat(25))).toBe('INVALID');
    expect(usernameProblem('has space')).toBe('INVALID');
    expect(usernameProblem('Admin')).toBe('RESERVED');
    expect(usernameProblem('PokerVerse_Staff')).toBe('RESERVED');
    expect(usernameProblem('Sh1t_head')).toBe('PROFANITY');
    expect(usernameProblem('FFFuuuck')).toBe('PROFANITY');
    expect(containsProfanity('grapes_and_peacocks')).toBe(false);
  });

  it('generates readable unique-looking Player IDs', () => {
    const ids = new Set(Array.from({ length: 500 }, generatePlayerId));
    expect(ids.size).toBeGreaterThan(495);
    for (const id of ids) {
      expect(id).toMatch(PLAYER_ID_PATTERN);
      expect(id).not.toMatch(/[ILOU]/);
    }
    expect(looksLikePlayerId('pv-7k3q9x')).toBe(true);
    expect(looksLikePlayerId('7d1c1c2e-uuid')).toBe(false);
  });
});

describe('UsersRepository', () => {
  it('assigns a Player ID, renames atomically and anonymizes on delete', () => {
    const repo = new UsersRepository();
    const a = repo.create({ email: 'A@Example.com', username: 'Alpha', passwordHash: 'h', isGuest: false });
    const b = repo.create({ email: null, username: 'Bravo', passwordHash: null, isGuest: true });
    expect(a.playerId).toMatch(PLAYER_ID_PATTERN);
    expect(repo.findByPlayerId(a.playerId.toLowerCase())?.id).toBe(a.id);
    expect(a).toMatchObject({ emailVerified: false, profileCompleted: false, country: null });

    expect(() => repo.rename(b.id, 'ALPHA', new Date())).toThrow('Username is taken');
    repo.rename(a.id, 'Alpha2', new Date());
    expect(repo.usernameTaken('alpha')).toBe(false);
    expect(repo.usernameTaken('ALPHA2')).toBe(true);

    expect(() => repo.linkEmail(b.id, 'a@example.com', 'h2')).toThrow();
    const linked = repo.linkEmail(b.id, 'b@example.com', 'h2');
    expect(linked).toMatchObject({ isGuest: false, email: 'b@example.com', emailVerified: false });
    expect(repo.markEmailVerified(b.id, 'other@example.com')).toBeNull();
    expect(repo.markEmailVerified(b.id, 'B@example.com')?.emailVerified).toBe(true);

    const deleted: string[] = [];
    repo.deletions.subscribe((id) => deleted.push(id));
    repo.linkIdentity(a.id, 'google', 'sub-1');
    repo.anonymize(a.id);
    expect(deleted).toEqual([a.id]);
    expect(repo.findById(a.id)).toBeNull();
    expect(repo.findByEmail('a@example.com')).toBeNull();
    expect(repo.findByIdentity('google', 'sub-1')).toBeNull();
    expect(repo.usernameTaken('Alpha2')).toBe(false);
    expect(repo.passwordHashOf(a.id)).toBeNull();
  });

  it('searches by case-insensitive username prefix', () => {
    const repo = new UsersRepository();
    for (const n of ['river_rat', 'River', 'rivet', 'other']) repo.create({ email: null, username: n, passwordHash: null, isGuest: true });
    expect(repo.searchByUsernamePrefix('RIV', 10).map((u) => u.username)).toEqual(['River', 'rivet', 'river_rat']);
  });
});

describe('AvatarsService', () => {
  it('unlocks by level and lets other modules plug VIP / item rules', () => {
    const repo = new UsersRepository();
    const u = repo.create({ email: null, username: 'lvl', passwordHash: null, isGuest: true });
    const avatars = new AvatarsService();
    expect(avatars.isAvatarUnlocked(u, 'ace')).toBe(true);
    expect(avatars.isAvatarUnlocked(u, 'wolf')).toBe(false);
    expect(avatars.isAvatarUnlocked({ ...u, level: 5 }, 'wolf')).toBe(true);
    expect(avatars.isAvatarUnlocked(u, 'crown')).toBe(false);
    expect(avatars.isAvatarUnlocked(u, 'nope')).toBe(false);
    avatars.registerUnlockRule('VIP', () => true);
    avatars.registerUnlockRule('ITEM', (_user, item) => item === 'avatar_phoenix');
    expect(avatars.isAvatarUnlocked(u, 'crown')).toBe(true);
    expect(avatars.isAvatarUnlocked(u, 'phoenix')).toBe(true);
    expect(avatars.isAvatarUnlocked(u, 'tiger')).toBe(false);
    expect(avatars.list(u).find((a) => a.id === 'phoenix')).toMatchObject({ requires: 'ITEM:avatar_phoenix', unlocked: true });
  });
});

describe('countries', () => {
  it('lists every ISO 3166-1 alpha-2 code once', () => {
    expect(COUNTRIES.length).toBe(249);
    expect(new Set(COUNTRIES.map((c) => c.code)).size).toBe(249);
    expect(isCountryCode('DE')).toBe(true);
    expect(isCountryCode('XX')).toBe(false);
    expect(COUNTRIES.find((c) => c.code === 'US')?.name).toBe('United States');
  });
});
