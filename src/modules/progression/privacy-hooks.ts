import { Injectable } from '@nestjs/common';

/**
 * Privacy switches owned by the accounts/social module. Defaults: visible.
 * The accounts module swaps the functions at startup, e.g.
 * `privacyHooks.setShowInLeaderboards((id) => settings.get(id).leaderboards)`.
 * A throwing hook counts as "hidden" (fail closed).
 */
@Injectable()
export class PrivacyHooks {
  private leaderboards: (userId: string) => boolean = () => true;
  private stats: ((userId: string) => boolean) | null = null;

  setShowInLeaderboards(fn: (userId: string) => boolean): void {
    this.leaderboards = fn;
  }

  /** Public stats visibility; falls back to the leaderboard switch when unset. */
  setShowStats(fn: (userId: string) => boolean): void {
    this.stats = fn;
  }

  showInLeaderboards(userId: string): boolean {
    try {
      return this.leaderboards(userId);
    } catch {
      return false;
    }
  }

  showStats(userId: string): boolean {
    try {
      return (this.stats ?? this.leaderboards)(userId);
    } catch {
      return false;
    }
  }
}
