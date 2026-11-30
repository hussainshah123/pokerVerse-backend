import { Injectable } from '@nestjs/common';
import { TablesService, type HandRecord } from '../tables/tables.service.js';

export interface RecentOpponent {
  userId: string;
  lastPlayedAt: number;
  tableName: string;
  handsTogether: number;
  netVsThem: number;
}

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Player numbers derived read-only from `TablesService.handsOf()` (the last 50
 * hands per player, in memory). Practice hands (bots, practice chips) are
 * left out. Replace with the progression side's stats store when it exists.
 */
@Injectable()
export class HandStatsService {
  constructor(private readonly tables: TablesService) {}

  profileStats(userId: string): { handsPlayed: number; handsWon: number; biggestPot: number } {
    let handsWon = 0;
    let biggestPot = 0;
    const hands = this.realHands(userId);
    for (const h of hands) {
      if ((h.result.deltas.find((d) => d.userId === userId)?.delta ?? 0) > 0) handsWon++;
      for (const a of h.result.awards) if (a.winners.some((w) => w.userId === userId)) biggestPot = Math.max(biggestPot, a.amount);
    }
    return { handsPlayed: hands.length, handsWon, biggestPot };
  }

  /** Net chips won (floored at 0) and hands won since `since`. */
  weeklyScore(userId: string, since: number): { score: number; handsWon: number } {
    let net = 0;
    let handsWon = 0;
    for (const h of this.realHands(userId)) {
      if (h.finishedAt < since) continue;
      const delta = h.result.deltas.find((d) => d.userId === userId)?.delta ?? 0;
      net += delta;
      if (delta > 0) handsWon++;
    }
    return { score: Math.max(0, net), handsWon };
  }

  /** The player's real (non-practice) hands since `since`, newest first: when, and their net delta. */
  handsSince(userId: string, since = 0): { finishedAt: number; delta: number }[] {
    return this.realHands(userId)
      .filter((h) => h.finishedAt >= since)
      .map((h) => ({ finishedAt: h.finishedAt, delta: h.result.deltas.find((d) => d.userId === userId)?.delta ?? 0 }));
  }

  /**
   * Humans the player shared a hand with in their last 50 hands (practice and
   * bots excluded), most recent first.
   */
  recentOpponents(userId: string): RecentOpponent[] {
    const byId = new Map<string, RecentOpponent>();
    for (const h of this.realHands(userId)) {
      const mine = h.result.deltas.find((d) => d.userId === userId)?.delta ?? 0;
      for (const d of h.result.deltas) {
        if (d.userId === userId || d.userId.startsWith('bot:')) continue;
        let o = byId.get(d.userId);
        if (!o) byId.set(d.userId, (o = { userId: d.userId, lastPlayedAt: h.finishedAt, tableName: h.tableName, handsTogether: 0, netVsThem: 0 }));
        if (h.finishedAt > o.lastPlayedAt) {
          o.lastPlayedAt = h.finishedAt;
          o.tableName = h.tableName;
        }
        o.handsTogether++;
        o.netVsThem += mine;
      }
    }
    return [...byId.values()].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  }

  together(userId: string, otherId: string): { handsTogether: number; lastPlayedTogether: number | null } {
    const o = this.recentOpponents(userId).find((x) => x.userId === otherId);
    return { handsTogether: o?.handsTogether ?? 0, lastPlayedTogether: o?.lastPlayedAt ?? null };
  }

  private realHands(userId: string): HandRecord[] {
    return this.tables.handsOf(userId).filter((h) => this.tables.find(h.tableId)?.config.kind !== 'PRACTICE' && h.tableName !== 'Practice Table');
  }
}
