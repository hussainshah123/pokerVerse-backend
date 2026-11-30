import { BadRequestException, ForbiddenException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import {
  ExtraServerEvents,
  type CosmeticCategory,
  type CosmeticItemView,
  type CosmeticSource,
  type CosmeticsResponse,
} from '../../contracts/progression.contracts.js';
import { PurchasesService } from '../purchases/purchases.service.js';
import { AvatarsService } from '../users/avatars.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { CATEGORY_DEFAULTS, COSMETICS, COSMETIC_BY_ID, COSMETIC_CATEGORIES } from './cosmetics.catalog.js';

/**
 * Cosmetic inventory: what each player owns and has equipped.
 *
 * - Grants are idempotent per `cosmetic:<user>:<item>` and push `cosmetic:unlocked`.
 * - VIP-exclusive items stay owned but only count while VIP is active: the
 *   equipped choice is kept and the category shows its default meanwhile, so
 *   it comes back by itself when VIP returns.
 * - AVATAR items unlock the matching avatar of the accounts avatar catalog
 *   (its `ITEM:<itemId>` rule is registered here).
 *
 * In memory, like the rest of this build (target table: user_inventory).
 */
@Injectable()
export class CosmeticsService implements OnModuleInit {
  private readonly owned = new Map<string, Map<string, { source: CosmeticSource; ownedAt: number }>>();
  private readonly equipped = new Map<string, Partial<Record<CosmeticCategory, string>>>();
  /** user event sink (set by the progression layer, which knows the socket fan-out). */
  notify: (userId: string, type: string, payload: unknown) => void = () => undefined;

  constructor(
    private readonly purchases: PurchasesService,
    private readonly users: UsersRepository,
    private readonly avatars: AvatarsService,
  ) {}

  onModuleInit(): void {
    this.purchases.vipChanges.subscribe(({ userId, active }) => {
      if (active) this.grantVipItems(userId);
    });
    this.purchases.cosmeticEntitlements.subscribe((e) => {
      if (e.granted) this.grant(e.userId, e.itemId, 'STORE');
      else this.revoke(e.userId, e.itemId);
    });
    this.avatars.registerUnlockRule('ITEM', (user, itemId) => this.usable(user.id, itemId));
    this.avatars.registerUnlockRule('VIP', (user) => this.vip(user.id));
  }

  private vip(userId: string): boolean {
    return this.purchases.vipStatus(userId).active;
  }

  private grantVipItems(userId: string): void {
    for (const c of COSMETICS) if (c.vipExclusive) this.grant(userId, c.id, 'VIP');
  }

  /** Idempotent (`cosmetic:<user>:<item>`). Returns true when the item is new for this user. */
  grant(userId: string, itemId: string, source: CosmeticSource, now = Date.now()): boolean {
    const item = COSMETIC_BY_ID.get(itemId);
    if (!item) throw new Error(`Unknown cosmetic ${itemId}`);
    let inv = this.owned.get(userId);
    if (!inv) this.owned.set(userId, (inv = new Map()));
    if (inv.has(itemId)) return false;
    inv.set(itemId, { source, ownedAt: now });
    this.notify(userId, ExtraServerEvents.CosmeticUnlocked, { item, source });
    return true;
  }

  revoke(userId: string, itemId: string): void {
    this.owned.get(userId)?.delete(itemId);
    const eq = this.equipped.get(userId);
    if (eq) for (const c of COSMETIC_CATEGORIES) if (eq[c] === itemId) delete eq[c];
  }

  /** Owned (defaults always; VIP items once granted, i.e. VIP at least once). */
  owns(userId: string, itemId: string): boolean {
    const item = COSMETIC_BY_ID.get(itemId);
    if (!item) return false;
    if (item.source === 'DEFAULT') return true;
    if (item.vipExclusive && this.vip(userId)) return true;
    return !!this.owned.get(userId)?.has(itemId);
  }

  /** Owned and allowed right now (VIP rule). */
  usable(userId: string, itemId: string): boolean {
    const item = COSMETIC_BY_ID.get(itemId);
    return !!item && this.owns(userId, itemId) && (!item.vipExclusive || this.vip(userId));
  }

  equippedOf(userId: string): Record<CosmeticCategory, string | null> {
    const eq = this.equipped.get(userId) ?? {};
    const out = {} as Record<CosmeticCategory, string | null>;
    for (const c of COSMETIC_CATEGORIES) {
      const id = eq[c];
      out[c] = id && this.usable(userId, id) ? id : CATEGORY_DEFAULTS[c];
    }
    return out;
  }

  private itemView(userId: string, itemId: string, equipped: Record<CosmeticCategory, string | null>): CosmeticItemView {
    const item = COSMETIC_BY_ID.get(itemId)!;
    const owned = this.owns(userId, itemId);
    return {
      ...item,
      owned,
      equipped: equipped[item.category] === itemId,
      ownedAt: this.owned.get(userId)?.get(itemId)?.ownedAt ?? (owned ? 0 : null),
      locked: owned && item.vipExclusive && !this.vip(userId),
    };
  }

  view(userId: string, category?: CosmeticCategory): CosmeticsResponse {
    const eq = this.equippedOf(userId);
    return {
      items: COSMETICS.filter((c) => !category || c.category === category).map((c) => this.itemView(userId, c.id, eq)),
      equipped: eq,
    };
  }

  detail(userId: string, itemId: string): CosmeticItemView {
    if (!COSMETIC_BY_ID.has(itemId)) throw new NotFoundException('Unknown cosmetic');
    return this.itemView(userId, itemId, this.equippedOf(userId));
  }

  equip(userId: string, itemId: string | null, category?: CosmeticCategory): CosmeticsResponse {
    let eq = this.equipped.get(userId);
    if (!eq) this.equipped.set(userId, (eq = {}));
    if (itemId === null) {
      if (!category) throw new BadRequestException('category is required to reset to the default');
      delete eq[category];
      return this.view(userId);
    }
    const item = COSMETIC_BY_ID.get(itemId);
    if (!item) throw new NotFoundException('Unknown cosmetic');
    if (category && item.category !== category) throw new BadRequestException(`${itemId} is not a ${category} item`);
    if (!this.owns(userId, itemId)) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'NOT_OWNED', message: 'You do not own this item' });
    if (item.vipExclusive && !this.vip(userId)) {
      throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'VIP_REQUIRED', message: 'VIP-exclusive item: requires an active VIP subscription' });
    }
    eq[item.category] = itemId;
    // Avatar items become the profile avatar everyone sees.
    if (item.category === 'AVATAR' && item.avatarId) this.users.update(userId, { avatar: item.avatarId });
    return this.view(userId);
  }

  /** What other players see on this user's seat. */
  decoration(userId: string): { frame?: string; cardBack?: string; chipSkin?: string } {
    const eq = this.equippedOf(userId);
    return {
      ...(eq.AVATAR_FRAME ? { frame: eq.AVATAR_FRAME } : {}),
      ...(eq.CARD_BACK ? { cardBack: eq.CARD_BACK } : {}),
      ...(eq.CHIP_SKIN ? { chipSkin: eq.CHIP_SKIN } : {}),
    };
  }

  tableTheme(userId: string): string {
    return this.equippedOf(userId).TABLE_THEME ?? CATEGORY_DEFAULTS.TABLE_THEME!;
  }
}
