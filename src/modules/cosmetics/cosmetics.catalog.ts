import type { CosmeticCategory, CosmeticItem } from '../../contracts/progression.contracts.js';

type Def = Omit<CosmeticItem, 'previewKey'> & { previewKey?: string };

const item = (d: Def): CosmeticItem => ({ ...d, previewKey: d.previewKey ?? `cosmetics/${d.category.toLowerCase()}/${d.id}` });
const theme = (felt: string, rail: string, emblem: string) => ({ felt, rail, emblem });

/**
 * Every cosmetic. Purely visual: nothing changes odds, dealing or gameplay (spec §13.7).
 * AVATAR items unlock avatars of the accounts avatar catalog (`ITEM:<id>` rule).
 */
export const COSMETICS: CosmeticItem[] = [
  // avatars (unlock accounts-catalog avatars)
  item({ id: 'avatar_phoenix', category: 'AVATAR', name: 'Phoenix', description: 'Rise from the ashes of a bad beat.', rarity: 'EPIC', source: 'ACHIEVEMENT', unlockRequirement: 'Play on 7 different days (Dedicated achievement).', requirement: { kind: 'ACHIEVEMENT', value: 'PLAY_7_DAYS' }, vipExclusive: false, avatarId: 'phoenix' }),
  item({ id: 'avatar_tiger', category: 'AVATAR', name: 'Tiger', description: 'Fierce and patient.', rarity: 'LEGENDARY', source: 'SEASON', unlockRequirement: 'Reach tier 30 of the season premium track, or buy it in the store.', requirement: { kind: 'SEASON', value: 'PREMIUM:30' }, vipExclusive: false, avatarId: 'tiger' }),
  // frames
  item({ id: 'frame_bronze', category: 'AVATAR_FRAME', name: 'Bronze Frame', description: 'A first step up.', rarity: 'COMMON', source: 'LEVEL', unlockRequirement: 'Reach level 5.', requirement: { kind: 'LEVEL', value: 5 }, vipExclusive: false }),
  item({ id: 'frame_silver', category: 'AVATAR_FRAME', name: 'Silver Frame', description: 'Polished play.', rarity: 'RARE', source: 'LEVEL', unlockRequirement: 'Reach level 10.', requirement: { kind: 'LEVEL', value: 10 }, vipExclusive: false }),
  item({ id: 'frame_gold', category: 'AVATAR_FRAME', name: 'Gold Frame', description: 'Shines at every table.', rarity: 'EPIC', source: 'LEVEL', unlockRequirement: 'Reach level 20.', requirement: { kind: 'LEVEL', value: 20 }, vipExclusive: false }),
  item({ id: 'frame_diamond', category: 'AVATAR_FRAME', name: 'Diamond Frame', description: 'For the truly dedicated.', rarity: 'LEGENDARY', source: 'LEVEL', unlockRequirement: 'Reach level 30.', requirement: { kind: 'LEVEL', value: 30 }, vipExclusive: false }),
  item({ id: 'frame_royal', category: 'AVATAR_FRAME', name: 'Royal Frame', description: 'Proof of a Royal Flush.', rarity: 'LEGENDARY', source: 'ACHIEVEMENT', unlockRequirement: 'Win a showdown with a Royal Flush.', requirement: { kind: 'ACHIEVEMENT', value: 'WIN_ROYAL_FLUSH' }, vipExclusive: false }),
  item({ id: 'frame_season_neon', category: 'AVATAR_FRAME', name: 'Neon Season Frame', description: 'Season pass finisher.', rarity: 'EPIC', source: 'SEASON', unlockRequirement: 'Reach tier 30 of the season free track.', requirement: { kind: 'SEASON', value: 'FREE:30' }, vipExclusive: false }),
  item({ id: 'frame_weekend', category: 'AVATAR_FRAME', name: 'Weekend Warrior', description: 'Earned during a live event.', rarity: 'RARE', source: 'EVENT', unlockRequirement: 'Granted by a live event.', requirement: { kind: 'EVENT', value: null }, vipExclusive: false }),
  item({ id: 'frame_vip', category: 'AVATAR_FRAME', name: 'VIP Frame', description: 'Members only.', rarity: 'EPIC', source: 'VIP', unlockRequirement: 'Active VIP subscription.', requirement: { kind: 'VIP', value: null }, vipExclusive: true }),
  // table themes (felt + rail + emblem)
  item({ id: 'felt_emerald', category: 'TABLE_THEME', name: 'Emerald', description: 'The classic green felt.', rarity: 'COMMON', source: 'DEFAULT', unlockRequirement: 'Everyone has it.', requirement: { kind: 'DEFAULT', value: null }, vipExclusive: false, theme: theme('#0F5C3A', 'walnut', 'spade') }),
  item({ id: 'felt_sapphire', category: 'TABLE_THEME', name: 'Sapphire', description: 'Deep blue calm.', rarity: 'RARE', source: 'MISSION', unlockRequirement: 'Complete the weekly "Monster Hand" mission.', requirement: { kind: 'MISSION', value: 'WIN_FLUSH_PLUS_W' }, vipExclusive: false, theme: theme('#123A6B', 'chrome', 'diamond') }),
  item({ id: 'felt_royal', category: 'TABLE_THEME', name: 'Royal Purple', description: 'Velvet and gold.', rarity: 'EPIC', source: 'STORE', unlockRequirement: 'Buy the Royal table theme in the store.', requirement: { kind: 'STORE', value: 'theme_royal_felt' }, vipExclusive: false, theme: theme('#4B1F6F', 'gold', 'crown') }),
  item({ id: 'felt_season_neon', category: 'TABLE_THEME', name: 'Neon Season', description: 'Glowing city lights.', rarity: 'EPIC', source: 'SEASON', unlockRequirement: 'Reach tier 5 of the season premium track.', requirement: { kind: 'SEASON', value: 'PREMIUM:5' }, vipExclusive: false, theme: theme('#14141F', 'neon', 'lightning') }),
  // card backs
  item({ id: 'cardback_classic', category: 'CARD_BACK', name: 'Classic', description: 'Timeless red and white.', rarity: 'COMMON', source: 'DEFAULT', unlockRequirement: 'Everyone has it.', requirement: { kind: 'DEFAULT', value: null }, vipExclusive: false }),
  item({ id: 'cardback_midnight', category: 'CARD_BACK', name: 'Midnight', description: 'Dark and sleek.', rarity: 'RARE', source: 'LEVEL', unlockRequirement: 'Reach level 15.', requirement: { kind: 'LEVEL', value: 15 }, vipExclusive: false }),
  item({ id: 'cardback_flames', category: 'CARD_BACK', name: 'Flames', description: 'For 1,000-hand grinders.', rarity: 'EPIC', source: 'ACHIEVEMENT', unlockRequirement: 'Play 1,000 hands (Grinder achievement).', requirement: { kind: 'ACHIEVEMENT', value: 'HANDS_1000' }, vipExclusive: false }),
  item({ id: 'cardback_season_neon', category: 'CARD_BACK', name: 'Neon Season', description: 'Season pass exclusive.', rarity: 'EPIC', source: 'SEASON', unlockRequirement: 'Reach tier 15 of the season premium track.', requirement: { kind: 'SEASON', value: 'PREMIUM:15' }, vipExclusive: false }),
  item({ id: 'cardback_vip_black', category: 'CARD_BACK', name: 'VIP Black', description: 'Members only.', rarity: 'EPIC', source: 'VIP', unlockRequirement: 'Active VIP subscription.', requirement: { kind: 'VIP', value: null }, vipExclusive: true }),
  // chip skins
  item({ id: 'chip_classic', category: 'CHIP_SKIN', name: 'Classic', description: 'Standard casino chips.', rarity: 'COMMON', source: 'DEFAULT', unlockRequirement: 'Everyone has it.', requirement: { kind: 'DEFAULT', value: null }, vipExclusive: false }),
  item({ id: 'chip_gold', category: 'CHIP_SKIN', name: 'Gold', description: 'Heavy gold chips.', rarity: 'RARE', source: 'LEVEL', unlockRequirement: 'Reach level 25.', requirement: { kind: 'LEVEL', value: 25 }, vipExclusive: false }),
  item({ id: 'chip_emerald', category: 'CHIP_SKIN', name: 'Emerald', description: 'Green gem inlay.', rarity: 'RARE', source: 'MISSION', unlockRequirement: 'Complete the weekly "Shove Master" mission.', requirement: { kind: 'MISSION', value: 'ALL_IN_WINS_W' }, vipExclusive: false }),
  item({ id: 'chip_royal_purple', category: 'CHIP_SKIN', name: 'Royal Purple', description: 'Matches the Royal theme.', rarity: 'EPIC', source: 'SEASON', unlockRequirement: 'Reach tier 20 of the season free track.', requirement: { kind: 'SEASON', value: 'FREE:20' }, vipExclusive: false }),
  item({ id: 'chip_neon', category: 'CHIP_SKIN', name: 'Neon', description: 'They glow.', rarity: 'EPIC', source: 'EVENT', unlockRequirement: 'Granted by a live event.', requirement: { kind: 'EVENT', value: null }, vipExclusive: false }),
  item({ id: 'chip_obsidian', category: 'CHIP_SKIN', name: 'Obsidian', description: 'Volcanic glass.', rarity: 'EPIC', source: 'ACHIEVEMENT', unlockRequirement: 'Win 100 pots (Pot Collector achievement).', requirement: { kind: 'ACHIEVEMENT', value: 'POTS_100' }, vipExclusive: false }),
  item({ id: 'chip_diamond', category: 'CHIP_SKIN', name: 'Diamond', description: 'Sparkles with every bet.', rarity: 'LEGENDARY', source: 'LEVEL', unlockRequirement: 'Reach level 50.', requirement: { kind: 'LEVEL', value: 50 }, vipExclusive: false }),
  item({ id: 'chip_vip_crown', category: 'CHIP_SKIN', name: 'VIP Crown', description: 'Members only.', rarity: 'EPIC', source: 'VIP', unlockRequirement: 'Active VIP subscription.', requirement: { kind: 'VIP', value: null }, vipExclusive: true }),
  // emote packs
  item({ id: 'emotes_basic', category: 'EMOTE_PACK', name: 'Basic Emotes', description: 'GG, Nice hand, and friends.', rarity: 'COMMON', source: 'DEFAULT', unlockRequirement: 'Everyone has it.', requirement: { kind: 'DEFAULT', value: null }, vipExclusive: false }),
  item({ id: 'emotes_party', category: 'EMOTE_PACK', name: 'Party Pack', description: 'Fire, Shock and Rose reactions.', rarity: 'RARE', source: 'MISSION', unlockRequirement: 'Complete the weekly "High Roller" mission.', requirement: { kind: 'MISSION', value: 'PLAY_CASH_HANDS_W' }, vipExclusive: false }),
  item({ id: 'emotes_season', category: 'EMOTE_PACK', name: 'Season Pack', description: 'Bluff and Lucky reactions.', rarity: 'EPIC', source: 'SEASON', unlockRequirement: 'Reach tier 10 of the season free track.', requirement: { kind: 'SEASON', value: 'FREE:10' }, vipExclusive: false }),
  item({ id: 'emotes_vip', category: 'EMOTE_PACK', name: 'VIP Pack', description: 'The All-In reaction.', rarity: 'EPIC', source: 'VIP', unlockRequirement: 'Active VIP subscription.', requirement: { kind: 'VIP', value: null }, vipExclusive: true }),
];

export const COSMETIC_BY_ID = new Map(COSMETICS.map((c) => [c.id, c]));
export const COSMETIC_CATEGORIES: CosmeticCategory[] = ['AVATAR', 'AVATAR_FRAME', 'TABLE_THEME', 'CARD_BACK', 'CHIP_SKIN', 'EMOTE_PACK'];
/** What a category shows when nothing (usable) is equipped. */
export const CATEGORY_DEFAULTS: Record<CosmeticCategory, string | null> = {
  AVATAR: null,
  AVATAR_FRAME: null,
  TABLE_THEME: 'felt_emerald',
  CARD_BACK: 'cardback_classic',
  CHIP_SKIN: 'chip_classic',
  EMOTE_PACK: 'emotes_basic',
};
