import { ConflictException, Injectable } from '@nestjs/common';
import type {
  AdminTableDetail,
  AdminTableListItem,
  AdminTournamentDetail,
  AdminTournamentItem,
  BlindStructurePreset,
  CloseTableResponse,
  CreateTableTemplateRequest,
  CreateTournamentRequest,
  KickPlayerResponse,
  Page,
  TableTemplateView,
  UpdateTableTemplateRequest,
} from '../../contracts/admin.contracts.js';
import type { Table } from '../tables/table.js';
import { TableTemplatesService, type TableTemplate } from '../tables/table-templates.service.js';
import { TablesService } from '../tables/tables.service.js';
import { STRUCTURES } from '../tournaments/tournament.config.js';
import { TournamentsService, type Tournament } from '../tournaments/tournaments.service.js';
import { NotificationBus } from '../realtime/notification-bus.js';
import { UsersRepository } from '../users/users.repository.js';
import { AdminAuditService } from './core/admin-audit.service.js';
import { auditActor, type AdminPrincipal } from './core/admin-auth.guard.js';
import { paginate } from './core/pagination.js';

@Injectable()
export class AdminGamesService {
  constructor(
    private readonly tables: TablesService,
    private readonly templates: TableTemplatesService,
    private readonly tournaments: TournamentsService,
    private readonly audit: AdminAuditService,
    private readonly users: UsersRepository,
    private readonly bus: NotificationBus,
  ) {}

  // ---------------------------------------------------------- live tables --

  tableItem(t: Table): AdminTableListItem {
    const s = t.publicState();
    return {
      tableId: t.id,
      name: t.config.name,
      kind: t.config.kind,
      smallBlind: t.config.smallBlind,
      bigBlind: t.config.bigBlind,
      minBuyIn: t.config.minBuyIn,
      maxBuyIn: t.config.maxBuyIn,
      seated: t.seatedCount(),
      humans: t.humans(),
      maxSeats: t.config.maxSeats,
      status: s.status,
      handInProgress: t.handInProgress(),
      handNumber: t.currentHandNumber,
      spectators: t.spectatorCount(),
      lastActivityAt: t.lastActivity,
      ownerId: t.config.ownerId ?? null,
      templateId: t.config.templateId ?? null,
      closing: this.tables.isClosing(t.id),
    };
  }

  listTables(q: { limit: number; cursor?: string; kind?: AdminTableListItem['kind']; status?: string; q?: string }): Page<AdminTableListItem> {
    const needle = q.q?.trim().toLowerCase();
    const rows = this.tables
      .all()
      .map((t) => this.tableItem(t))
      .filter(
        (t) =>
          (!q.kind || t.kind === q.kind) &&
          (!q.status || t.status === q.status) &&
          (!needle || t.name.toLowerCase().includes(needle) || t.tableId === q.q),
      )
      .sort((a, b) => b.humans - a.humans || b.lastActivityAt - a.lastActivityAt);
    return paginate(rows, q.limit, q.cursor, (t) => t.tableId);
  }

  /** Public state only: hole cards are never read here (publicState has none). */
  tableDetail(tableId: string): AdminTableDetail {
    const t = this.tables.get(tableId);
    const s = t.publicState();
    return {
      ...this.tableItem(t),
      handId: s.handId,
      dealerSeat: s.dealerSeat,
      currentTurnSeat: s.currentTurnSeat,
      communityCards: [...s.communityCards],
      pot: s.pot,
      currentBet: s.currentBet,
      seats: s.players.map((p) => ({
        seat: p.seat,
        userId: p.userId,
        username: p.username,
        isBot: p.isBot,
        stack: p.stack,
        betThisRound: p.betThisRound,
        totalCommitted: p.totalCommitted,
        status: p.status,
        connected: p.connected,
      })),
      recent: t.recentStats(),
    };
  }

  closeTable(admin: AdminPrincipal, tableId: string, mode: 'AFTER_HAND' | 'NOW', reason: string): CloseTableResponse {
    const before = this.tableItem(this.tables.get(tableId));
    const r = this.tables.adminClose(tableId, mode);
    this.audit.record(auditActor(admin), {
      action: 'TABLE_CLOSE',
      targetType: 'TABLE',
      targetId: tableId,
      reason,
      before: { name: before.name, kind: before.kind, humans: before.humans, handInProgress: before.handInProgress },
      after: { mode, ...r },
    });
    return { tableId, ...r };
  }

  kick(admin: AdminPrincipal, tableId: string, userId: string, reason: string): KickPlayerResponse {
    const r = this.tables.adminKick(tableId, userId);
    this.audit.record(auditActor(admin), { action: 'TABLE_KICK', targetType: 'TABLE', targetId: tableId, reason, after: { userId, ...r } });
    return { tableId, userId, cashedOut: r.cashedOut, cashOutPending: r.cashOutPending };
  }

  // ------------------------------------------------------------ templates --

  private templateView(t: TableTemplate): TableTemplateView {
    return { ...t, openTables: this.tables.all().filter((x) => x.config.templateId === t.templateId).length };
  }

  templatesList(): { items: TableTemplateView[] } {
    return { items: this.templates.list().map((t) => this.templateView(t)) };
  }

  createTemplate(admin: AdminPrincipal, input: CreateTableTemplateRequest): TableTemplateView {
    const { reason, ...rest } = input;
    const t = this.templates.create(rest);
    if (t.enabled && t.seeded) this.tables.create(this.templates.configOf(t));
    this.audit.record(auditActor(admin), { action: 'TABLE_TEMPLATE_CREATE', targetType: 'TABLE_TEMPLATE', targetId: t.templateId, reason: reason ?? null, after: { ...t } });
    return this.templateView(t);
  }

  updateTemplate(admin: AdminPrincipal, id: string, patch: UpdateTableTemplateRequest): TableTemplateView {
    const { reason, ...rest } = patch;
    const { before, after } = this.templates.update(id, rest);
    // Re-enabled seeded template with no open table: open one.
    if (after.enabled && after.seeded && !this.tables.all().some((x) => x.config.templateId === id)) this.tables.create(this.templates.configOf(after));
    this.audit.record(auditActor(admin), {
      action: after.enabled === before.enabled ? 'TABLE_TEMPLATE_UPDATE' : after.enabled ? 'TABLE_TEMPLATE_ENABLE' : 'TABLE_TEMPLATE_DISABLE',
      targetType: 'TABLE_TEMPLATE',
      targetId: id,
      reason: reason ?? null,
      before: { ...before },
      after: { ...after },
    });
    return this.templateView(after);
  }

  openFromTemplate(admin: AdminPrincipal, id: string): AdminTableListItem {
    const t = this.templates.get(id);
    if (!t.enabled) throw new ConflictException({ statusCode: 409, message: 'Template is disabled', code: 'TEMPLATE_DISABLED' });
    const table = this.tables.create(this.templates.configOf(t));
    this.audit.record(auditActor(admin), { action: 'TABLE_OPEN', targetType: 'TABLE', targetId: table.id, after: { templateId: id, name: t.name } });
    return this.tableItem(table);
  }

  // ---------------------------------------------------------- tournaments --

  tournamentItem(t: Tournament): AdminTournamentItem {
    return {
      tournamentId: t.id,
      type: t.type,
      templateId: t.templateId,
      name: t.name,
      status: t.status,
      buyIn: t.buyIn,
      guarantee: t.guarantee,
      prizePool: this.tournaments.prizePool(t),
      startingStack: t.startingStack,
      minPlayers: t.minPlayers,
      maxPlayers: t.maxPlayers,
      entrants: t.entrants.size,
      entries: t.entries,
      startsAt: t.startsAt,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      tables: t.tables.size,
      createdByAdmin: this.tournaments.isAdminCreated(t.id),
    };
  }

  listTournaments(q: { limit: number; cursor?: string; status?: Tournament['status']; type?: Tournament['type'] }): Page<AdminTournamentItem> {
    const rows = this.tournaments
      .allTournaments()
      .filter((t) => (!q.status || t.status === q.status) && (!q.type || t.type === q.type))
      .sort((a, b) => (b.startsAt ?? b.startedAt ?? 0) - (a.startsAt ?? a.startedAt ?? 0))
      .map((t) => this.tournamentItem(t));
    return paginate(rows, q.limit, q.cursor, (t) => t.tournamentId);
  }

  presets(): { structures: BlindStructurePreset[] } {
    return { structures: (['TURBO', 'STANDARD', 'DEEP'] as const).map((preset) => ({ preset, levels: STRUCTURES[preset].map((l) => ({ ...l })) })) };
  }

  tournamentDetail(id: string): AdminTournamentDetail {
    const t = this.tournaments.get(id);
    const stacks = new Map<string, number>();
    for (const tableId of t.tables) for (const p of this.tables.find(tableId)?.playersWithChips() ?? []) stacks.set(p.userId, p.stack);
    return {
      ...this.tournamentItem(t),
      blindLevels: t.structure.map((l) => ({ ...l })),
      currentLevel: t.levelIdx + 1,
      players: [...t.entrants.values()].map((e) => ({ userId: e.userId, username: e.username, status: e.status, stack: stacks.get(e.userId) ?? null, place: e.place })),
      placements: t.placements.map((p) => ({ place: p.place, userId: p.userId, username: p.username, prize: p.prize })),
    };
  }

  createTournament(admin: AdminPrincipal, input: CreateTournamentRequest): AdminTournamentItem {
    const t = this.tournaments.adminCreate({
      name: input.name,
      buyIn: input.buyIn,
      startingStack: input.startingStack,
      structure: STRUCTURES[input.structure],
      startsAt: input.startsAt,
      minPlayers: input.minPlayers,
      maxPlayers: input.maxPlayers,
      guarantee: input.guarantee ?? 0,
      tableSize: input.tableSize ?? 9,
      lateRegLevels: input.lateRegLevels ?? 2,
      reEntry: input.reEntry ?? false,
      registrationOpensMinutes: input.registrationOpensMinutes ?? 60,
    });
    const notified = input.notifyPlayers === false ? 0 : this.announceTournament(t, input.announcement);
    this.audit.record(auditActor(admin), { action: 'TOURNAMENT_CREATE', targetType: 'TOURNAMENT', targetId: t.id, after: { ...input, notified } as Record<string, unknown> });
    return { ...this.tournamentItem(t), notified };
  }

  /**
   * "New tournament" to every active player: inbox + push (TOURNAMENTS is
   * pushed even to players who are online, and respects their mute/quiet
   * hours). Tapping it opens the tournament in the app.
   */
  private announceTournament(t: Tournament, custom?: string): number {
    const when = t.startsAt ? new Date(t.startsAt).toUTCString().replace(/:\d\d GMT$/, ' UTC') : 'soon';
    const prize = this.tournaments.prizePool(t);
    const body =
      custom ??
      `${t.buyIn > 0 ? `Buy-in ${t.buyIn.toLocaleString('en-US')} chips` : 'Free entry'}${prize > 0 ? ` · ${prize.toLocaleString('en-US')} chip prize pool` : ''} · starts ${when}. Register now!`;
    let sent = 0;
    for (const u of this.users.activeUsers()) {
      this.bus.notify(u.id, {
        type: 'TOURNAMENT_ANNOUNCED',
        category: 'TOURNAMENTS',
        title: `New tournament: ${t.name}`,
        body,
        data: { screen: 'tournament', tournamentId: t.id, ...(t.startsAt ? { startsAt: String(t.startsAt) } : {}) },
      });
      sent++;
    }
    return sent;
  }

  cancelTournament(admin: AdminPrincipal, id: string, reason: string): AdminTournamentItem {
    const before = this.tournamentItem(this.tournaments.get(id));
    const t = this.tournaments.adminCancel(id);
    const after = this.tournamentItem(t);
    this.audit.record(auditActor(admin), {
      action: 'TOURNAMENT_CANCEL',
      targetType: 'TOURNAMENT',
      targetId: id,
      reason,
      before: { status: before.status, entrants: before.entrants, entries: before.entries },
      after: { status: after.status, refundedEntries: before.entries, buyIn: before.buyIn },
    });
    return after;
  }
}
