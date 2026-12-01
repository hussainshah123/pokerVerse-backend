import { HttpStatus, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import type {
  BugReportReceipt,
  CreateBugReportRequest,
  CreateTicketRequest,
  SupportTicketView,
  TicketStatus,
} from '../../contracts/accounts.contracts.js';
import { accountError } from '../../common/account-errors.js';
import { UsersRepository, type User } from '../users/users.repository.js';

export const TICKETS_PER_DAY = 5;
export const BUGS_PER_HOUR = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Ticket extends SupportTicketView {
  userId: string;
  requestKey: string | null;
  /** Admin id handling it. */
  assignedTo: string | null;
}

export type AdminTicket = SupportTicketView & { userId: string; assignedTo: string | null };

export interface BugReport extends BugReportReceipt {
  userId: string;
  appVersion: string;
  device: string;
  description: string;
  logs: string | null;
}

/** Support tickets and bug reports. Deleted accounts take their tickets and bug reports with them. */
@Injectable()
export class SupportService implements OnModuleInit, OnModuleDestroy {
  private readonly tickets = new Map<string, Ticket>();
  private readonly byRequestKey = new Map<string, string>();
  private readonly bugs: BugReport[] = [];
  private sub?: Subscription;
  now: () => number = Date.now;

  constructor(private readonly users: UsersRepository) {}

  onModuleInit(): void {
    this.sub = this.users.deletions.subscribe((id) => this.forgetUser(id));
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  createTicket(user: User, input: CreateTicketRequest): SupportTicketView {
    const requestKey = input.requestId ? `${user.id}:${input.requestId}` : null;
    const existing = requestKey ? this.byRequestKey.get(requestKey) : undefined;
    if (existing && this.tickets.has(existing)) return view(this.tickets.get(existing)!);
    const now = this.now();
    const today = [...this.tickets.values()].filter((t) => t.userId === user.id && now - t.createdAt < DAY_MS).length;
    if (today >= TICKETS_PER_DAY) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'SUPPORT_LIMIT', 'Too many tickets today; we will answer the open ones');
    const t: Ticket = {
      ticketId: randomUUID(),
      userId: user.id,
      requestKey,
      assignedTo: null,
      category: input.category,
      subject: input.subject,
      status: 'OPEN',
      messages: [{ from: 'PLAYER', text: input.message, at: now }],
      createdAt: now,
      updatedAt: now,
    };
    this.tickets.set(t.ticketId, t);
    if (requestKey) this.byRequestKey.set(requestKey, t.ticketId);
    return view(t);
  }

  ticketsOf(userId: string): SupportTicketView[] {
    return [...this.tickets.values()]
      .filter((t) => t.userId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(view);
  }

  ticket(user: User, ticketId: string): SupportTicketView {
    const t = this.tickets.get(ticketId);
    if (!t || t.userId !== user.id) throw accountError(HttpStatus.NOT_FOUND, 'TICKET_NOT_FOUND', 'Ticket not found');
    return view(t);
  }

  /** Support agent reply (admin side, later). */
  answer(ticketId: string, text: string, status: TicketStatus = 'ANSWERED'): SupportTicketView | null {
    const t = this.tickets.get(ticketId);
    if (!t) return null;
    const now = this.now();
    t.messages.push({ from: 'SUPPORT', text, at: now });
    t.status = status;
    t.updatedAt = now;
    return view(t);
  }

  /** Admin queue: open tickets first, oldest first. */
  listTickets(status?: TicketStatus): (SupportTicketView & { userId: string })[] {
    return [...this.tickets.values()]
      .filter((t) => !status || t.status === status)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((t) => ({ ...view(t), userId: t.userId }));
  }

  // -------------------------------------------------------------- admin --

  adminTicket(ticketId: string): AdminTicket | null {
    const t = this.tickets.get(ticketId);
    return t ? { ...view(t), userId: t.userId, assignedTo: t.assignedTo } : null;
  }

  /** All tickets, newest activity first. */
  adminTickets(): AdminTicket[] {
    return [...this.tickets.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((t) => ({ ...view(t), userId: t.userId, assignedTo: t.assignedTo }));
  }

  setStatus(ticketId: string, status: TicketStatus): AdminTicket | null {
    const t = this.tickets.get(ticketId);
    if (!t) return null;
    t.status = status;
    t.updatedAt = this.now();
    return this.adminTicket(ticketId);
  }

  assign(ticketId: string, adminId: string | null): AdminTicket | null {
    const t = this.tickets.get(ticketId);
    if (!t) return null;
    t.assignedTo = adminId;
    return this.adminTicket(ticketId);
  }

  openTicketCount(): number {
    let n = 0;
    for (const t of this.tickets.values()) if (t.status === 'OPEN') n++;
    return n;
  }

  createBug(user: User, input: CreateBugReportRequest): BugReportReceipt {
    const now = this.now();
    const lastHour = this.bugs.filter((b) => b.userId === user.id && now - b.createdAt < 60 * 60 * 1000).length;
    if (lastHour >= BUGS_PER_HOUR) throw accountError(HttpStatus.TOO_MANY_REQUESTS, 'SUPPORT_LIMIT', 'Too many bug reports, try again later');
    const b: BugReport = {
      bugId: randomUUID(),
      createdAt: now,
      userId: user.id,
      appVersion: input.appVersion,
      device: input.device,
      description: input.description,
      logs: input.logs ?? null,
    };
    this.bugs.push(b);
    return { bugId: b.bugId, createdAt: b.createdAt };
  }

  bugsOf(userId: string): BugReport[] {
    return this.bugs.filter((b) => b.userId === userId).map((b) => ({ ...b }));
  }

  listBugs(): BugReport[] {
    return this.bugs.slice().reverse().map((b) => ({ ...b }));
  }

  private forgetUser(userId: string): void {
    for (const [id, t] of this.tickets) {
      if (t.userId !== userId) continue;
      this.tickets.delete(id);
      if (t.requestKey) this.byRequestKey.delete(t.requestKey);
    }
    for (let i = this.bugs.length - 1; i >= 0; i--) if (this.bugs[i].userId === userId) this.bugs.splice(i, 1);
  }
}

function view(t: Ticket): SupportTicketView {
  return {
    ticketId: t.ticketId,
    category: t.category,
    subject: t.subject,
    status: t.status,
    messages: t.messages.map((m) => ({ ...m })),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}
