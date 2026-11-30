import { emptySub, makeVip, makeWorld, type World } from '../progression/test-world.fixture.js';
import { COSMETICS } from './cosmetics.catalog.js';

describe('CosmeticsService', () => {
  let w: World;
  beforeEach(() => (w = makeWorld()));

  it('has the six categories incl. 8 chip skins, each with unlock text and a preview key', () => {
    expect(new Set(COSMETICS.map((c) => c.category))).toEqual(new Set(['AVATAR', 'AVATAR_FRAME', 'TABLE_THEME', 'CARD_BACK', 'CHIP_SKIN', 'EMOTE_PACK']));
    expect(COSMETICS.filter((c) => c.category === 'CHIP_SKIN')).toHaveLength(8);
    for (const c of COSMETICS) {
      expect(c.unlockRequirement.length).toBeGreaterThan(0);
      expect(c.previewKey).toContain(c.id);
    }
    expect(COSMETICS.filter((c) => c.category === 'TABLE_THEME').every((c) => c.theme)).toBe(true);
  });

  it('defaults are owned and equipped; grants are idempotent and announced', () => {
    const a = w.user('alice');
    const v = w.cosmetics.view(a.id);
    expect(v.equipped).toMatchObject({ CARD_BACK: 'cardback_classic', TABLE_THEME: 'felt_emerald', CHIP_SKIN: 'chip_classic', AVATAR_FRAME: null });
    expect(w.cosmetics.grant(a.id, 'frame_gold', 'LEVEL')).toBe(true);
    expect(w.cosmetics.grant(a.id, 'frame_gold', 'LEVEL')).toBe(false);
    expect(w.notes.filter((n) => n.type === 'cosmetic:unlocked')).toHaveLength(1);
    expect(w.cosmetics.view(a.id, 'AVATAR_FRAME').items.every((i) => i.category === 'AVATAR_FRAME')).toBe(true);
    expect(w.cosmetics.detail(a.id, 'frame_gold')).toMatchObject({ owned: true, equipped: false, unlockRequirement: 'Reach level 20.' });
  });

  it('validates equip: ownership, category, reset to default', () => {
    const a = w.user('alice');
    expect(() => w.cosmetics.equip(a.id, 'frame_gold')).toThrow('do not own');
    expect(() => w.cosmetics.equip(a.id, 'nope')).toThrow('Unknown');
    w.cosmetics.grant(a.id, 'chip_gold', 'LEVEL');
    expect(() => w.cosmetics.equip(a.id, 'chip_gold', 'CARD_BACK')).toThrow('not a CARD_BACK');
    expect(w.cosmetics.equip(a.id, 'chip_gold').equipped.CHIP_SKIN).toBe('chip_gold');
    expect(w.cosmetics.equip(a.id, null, 'CHIP_SKIN').equipped.CHIP_SKIN).toBe('chip_classic');
  });

  it('VIP-exclusive items stay owned, fall back to the default while VIP is off, and come back', () => {
    const a = w.user('alice');
    expect(() => w.cosmetics.equip(a.id, 'cardback_vip_black')).toThrow();
    makeVip(w, a.id);
    w.cosmetics.equip(a.id, 'cardback_vip_black');
    expect(w.cosmetics.decoration(a.id).cardBack).toBe('cardback_vip_black');
    w.purchases.apply(a.id, emptySub()); // VIP ends
    expect(w.cosmetics.decoration(a.id).cardBack).toBe('cardback_classic');
    expect(w.cosmetics.detail(a.id, 'cardback_vip_black')).toMatchObject({ owned: true, locked: true });
    makeVip(w, a.id);
    expect(w.cosmetics.decoration(a.id).cardBack).toBe('cardback_vip_black');
  });

  it('AVATAR items unlock the accounts-catalog avatar and set it when equipped', () => {
    const a = w.user('alice');
    expect(w.avatars.isAvatarUnlocked(a, 'phoenix')).toBe(false);
    w.cosmetics.grant(a.id, 'avatar_phoenix', 'ACHIEVEMENT');
    expect(w.avatars.isAvatarUnlocked(a, 'phoenix')).toBe(true);
    w.cosmetics.equip(a.id, 'avatar_phoenix');
    expect(w.users.findById(a.id)!.avatar).toBe('phoenix');
  });

  it('store non-consumables grant and revoke with the RevenueCat state', () => {
    const a = w.user('alice');
    process.env.ALLOW_SANDBOX_PURCHASES = 'true';
    const tx = { id: 'theme1', purchase_date: '2026-11-01T00:00:00Z', store: 'app_store', is_sandbox: false };
    w.purchases.apply(a.id, { ...emptySub(), non_subscriptions: { theme_royal_felt: [tx] } });
    expect(w.cosmetics.owns(a.id, 'felt_royal')).toBe(true);
    w.purchases.apply(a.id, emptySub());
    expect(w.cosmetics.owns(a.id, 'felt_royal')).toBe(false);
  });
});
