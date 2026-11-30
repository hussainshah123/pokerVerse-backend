import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { Namespace, Socket } from 'socket.io';
import type { AccountEvent, AccountServerEventName } from '../../contracts/accounts.contracts.js';

const USER_ROOM = 'user:';

/** Handler for a client -> server event outside the gateway: `userId` is the authenticated socket user. */
export type ClientEventHandler = (userId: string, payload: unknown) => { ok: boolean; error?: string };

interface Attachable {
  onAttach(server: Namespace): void;
}

/**
 * Pushes account events (friends, ...) to a user's sockets on the /game
 * namespace, and reports who is online from the `user:<id>` rooms the
 * gateway joins at the handshake, so account modules need no dependency on
 * the tables module.
 *
 * `GameGateway.afterInit()` hands it the namespace with
 * `UserNotifier.attach(this.server)`. Until then (unit tests, workers), pushes
 * are dropped and nobody is online.
 */
@Injectable()
export class UserNotifier implements OnModuleDestroy, Attachable {
  private static server: Namespace | null = null;
  private static readonly instances = new Set<Attachable>();
  private readonly log = new Logger(UserNotifier.name);
  private server: Namespace | null = null;
  private readonly onCreate = (room: string) => this.roomChanged(room, true);
  private readonly onDelete = (room: string) => this.roomChanged(room, false);
  private readonly handlers = new Map<string, ClientEventHandler>();
  private readonly onConnection = (socket: Socket) => {
    for (const [event, handler] of this.handlers) socket.on(event, (payload: unknown, ack?: unknown) => this.dispatch(socket, handler, payload, ack));
  };
  /** A user's first socket connected (`online: true`) or their last one closed. */
  readonly presence = new Subject<{ userId: string; online: boolean }>();

  static attach(server: Namespace): void {
    UserNotifier.server = server;
    for (const i of UserNotifier.instances) i.onAttach(server);
  }

  constructor() {
    UserNotifier.instances.add(this);
    if (UserNotifier.server) this.onAttach(UserNotifier.server);
  }

  onAttach(server: Namespace): void {
    this.detach();
    this.server = server;
    server.adapter.on('create-room', this.onCreate);
    server.adapter.on('delete-room', this.onDelete);
    server.on('connection', this.onConnection);
  }

  /**
   * Listens for a client event on every /game socket (the gateway owns the
   * table events; this carries small account ones such as `dm:typing`).
   * Only sockets the gateway authenticated (`socket.data.user`) are served.
   */
  handle(event: string, handler: ClientEventHandler): void {
    this.handlers.set(event, handler);
  }

  onModuleDestroy(): void {
    if (UserNotifier.server && UserNotifier.server === this.server) UserNotifier.server = null;
    this.detach();
    UserNotifier.instances.delete(this);
    this.presence.complete();
  }

  isOnline(userId: string): boolean {
    return !!this.server?.adapter.rooms.get(USER_ROOM + userId)?.size;
  }

  emit<T>(userId: string, type: AccountServerEventName, payload: T): void {
    if (!this.server) return;
    const event: AccountEvent<T> = {
      eventId: randomUUID(),
      tableId: '',
      sequence: 0,
      private: true,
      serverTimestamp: Date.now(),
      type,
      payload,
    };
    this.server.to(USER_ROOM + userId).emit(type, event);
  }

  /** Closes every socket of the user (account deleted, signed out everywhere). */
  disconnectUser(userId: string): void {
    try {
      this.server?.in(USER_ROOM + userId).disconnectSockets(true);
    } catch (e) {
      this.log.warn(`disconnectUser failed: ${(e as Error).message}`);
    }
  }

  private dispatch(socket: Socket, handler: ClientEventHandler, payload: unknown, ack: unknown): void {
    const userId = (socket.data as { user?: { id?: string } } | undefined)?.user?.id;
    let result: { ok: boolean; error?: string };
    try {
      result = userId ? handler(userId, payload) : { ok: false, error: 'UNAUTHENTICATED' };
    } catch (e) {
      this.log.warn(`client event failed: ${(e as Error).message}`);
      result = { ok: false, error: 'FAILED' };
    }
    if (typeof ack === 'function') (ack as (r: unknown) => void)(result);
  }

  private roomChanged(room: string, online: boolean): void {
    if (room.startsWith(USER_ROOM)) this.presence.next({ userId: room.slice(USER_ROOM.length), online });
  }

  private detach(): void {
    if (!this.server) return;
    this.server.adapter.off('create-room', this.onCreate);
    this.server.adapter.off('delete-room', this.onDelete);
    this.server.off('connection', this.onConnection);
    this.server = null;
  }
}
