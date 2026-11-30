import { Injectable } from '@nestjs/common';
import type { AvatarRequirement, AvatarView } from '../../contracts/accounts.contracts.js';
import type { User } from './users.repository.js';

export interface AvatarDefinition {
  id: string;
  name: string;
  requires: AvatarRequirement | null;
}

/** The first eight are the starter avatars `UsersRepository.create()` hands out. */
export const AVATAR_CATALOG: readonly AvatarDefinition[] = [
  { id: 'ace', name: 'Ace', requires: null },
  { id: 'king', name: 'King', requires: null },
  { id: 'queen', name: 'Queen', requires: null },
  { id: 'jack', name: 'Jack', requires: null },
  { id: 'joker', name: 'Joker', requires: null },
  { id: 'dealer', name: 'Dealer', requires: null },
  { id: 'shark', name: 'Shark', requires: null },
  { id: 'fox', name: 'Fox', requires: null },
  { id: 'owl', name: 'Night Owl', requires: 'LEVEL:3' },
  { id: 'wolf', name: 'Lone Wolf', requires: 'LEVEL:5' },
  { id: 'lion', name: 'Lion', requires: 'LEVEL:10' },
  { id: 'dragon', name: 'Dragon', requires: 'LEVEL:20' },
  { id: 'crown', name: 'Crown', requires: 'VIP' },
  { id: 'diamond', name: 'Diamond', requires: 'VIP' },
  { id: 'phoenix', name: 'Phoenix', requires: 'ITEM:avatar_phoenix' },
  { id: 'tiger', name: 'Tiger', requires: 'ITEM:avatar_tiger' },
];

export const STARTER_AVATARS = AVATAR_CATALOG.filter((a) => !a.requires).map((a) => a.id);

/** Decides one requirement kind. `arg` is the part after `:` (`'10'`, `'avatar_phoenix'`), or `''` for VIP. */
export type AvatarUnlockRule = (user: User, arg: string) => boolean;
export type AvatarRequirementKind = 'VIP' | 'LEVEL' | 'ITEM';

/**
 * Avatar catalog and unlock checks. Other modules extend it at startup:
 *
 * ```ts
 * avatars.registerUnlockRule('VIP', (user) => entitlements.isVip(user.id));
 * avatars.registerUnlockRule('ITEM', (user, itemId) => inventory.owns(user.id, itemId));
 * ```
 *
 * Until a rule is registered, VIP and ITEM avatars stay locked; LEVEL compares `user.level`.
 */
@Injectable()
export class AvatarsService {
  private readonly rules = new Map<AvatarRequirementKind, AvatarUnlockRule>([['LEVEL', (user, arg) => user.level >= Number(arg)]]);

  registerUnlockRule(kind: AvatarRequirementKind, rule: AvatarUnlockRule): void {
    this.rules.set(kind, rule);
  }

  find(avatarId: string): AvatarDefinition | undefined {
    return AVATAR_CATALOG.find((a) => a.id === avatarId);
  }

  isAvatarUnlocked(user: User, avatarId: string): boolean {
    const def = this.find(avatarId);
    if (!def) return false;
    if (!def.requires) return true;
    const [kind, ...rest] = def.requires.split(':');
    const rule = this.rules.get(kind as AvatarRequirementKind);
    try {
      return !!rule?.(user, rest.join(':'));
    } catch {
      return false;
    }
  }

  list(user: User): AvatarView[] {
    return AVATAR_CATALOG.map((a) => ({ id: a.id, name: a.name, requires: a.requires, unlocked: this.isAvatarUnlocked(user, a.id) }));
  }
}
