import { Injectable, Optional } from '@nestjs/common';
import { PrivacyService } from '../social/privacy.service.js';
import { Subject } from 'rxjs';
import type { LobbyUpdatePayload, OnlinePlayer } from '../../contracts/game.contracts.js';
import type { User } from '../users/users.repository.js';
import { TablesService } from './tables.service.js';

const MAX_LISTED = 100;

/**
 * Who is online right now (has at least one authenticated /game socket).
 * Single-instance, in memory; moves to Redis with heartbeats/TTL when the
 * gateway scales out (spec §11.1).
 */
@Injectable()
export class PresenceService {
  private readonly sockets = new Map<string, Set<string>>();
  private readonly users = new Map<string, User>();
  /** Fires when someone comes online or goes offline. */
  readonly changes = new Subject<string>();

  constructor(
    private readonly tables: TablesService,
    @Optional() private readonly privacy?: PrivacyService,
  ) {}

  connect(user: User, socketId: string): void {
    let set = this.sockets.get(user.id);
    const wasOnline = !!set?.size;
    if (!set) this.sockets.set(user.id, (set = new Set()));
    set.add(socketId);
    this.users.set(user.id, user);
    if (!wasOnline) this.changes.next(user.id);
  }

  /** Returns true when that was the user's last socket. */
  disconnect(userId: string, socketId: string): boolean {
    const set = this.sockets.get(userId);
    if (!set) return false;
    set.delete(socketId);
    if (set.size) return false;
    this.sockets.delete(userId);
    this.users.delete(userId);
    this.changes.next(userId);
    return true;
  }

  isOnline(userId: string): boolean {
    return !!this.sockets.get(userId)?.size;
  }

  user(userId: string): User | undefined {
    return this.users.get(userId);
  }

  onlineUserIds(): string[] {
    return [...this.sockets.keys()];
  }

    /** Open authenticated sockets (metrics). */
  socketCount(): number {
    let n = 0;
    for (const set of this.sockets.values()) n += set.size;
    return n;
  }

  onlineCount(): number {
    return this.sockets.size;
  }

  players(): OnlinePlayer[] {
    const out: OnlinePlayer[] = [];
    for (const u of this.users.values()) {
      if (this.privacy && !this.privacy.showsOnline(u.id)) continue; // "appear offline"
      const t = this.tables.tablesOf(u.id)[0];
      out.push({
        userId: u.id,
        username: u.username,
        avatar: u.avatar,
        level: u.level,
        status: t ? 'PLAYING' : 'LOBBY',
        tableId: t?.id ?? null,
        tableName: t?.config.name ?? null,
        ...(u.country ? { country: u.country } : {}),
      });
    }
    // Free players first, then by name: they're the ones you can invite.
    return out
      .sort((a, b) => Number(a.status === 'PLAYING') - Number(b.status === 'PLAYING') || a.username.localeCompare(b.username))
      .slice(0, MAX_LISTED);
  }

  lobby(): LobbyUpdatePayload {
    return { tables: this.tables.listPublic(), onlineCount: this.onlineCount(), players: this.players() };
  }
}
