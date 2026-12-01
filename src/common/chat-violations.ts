import { randomUUID } from 'node:crypto';
import type { ChatChannel } from '../contracts/admin.contracts.js';

export const CHAT_VIOLATIONS_KEPT = 1_000;

export interface ChatViolation {
  id: string;
  channel: ChatChannel;
  userId: string;
  /** tableId / clubId / recipient userId */
  contextId: string;
  original: string;
  masked: string;
  at: number;
}

/**
 * Ring buffer of chat messages the profanity filter changed (table chat,
 * club chat, DMs), for moderators (GET /v1/admin/moderation/chat-violations).
 * Process-wide like the filter itself; the latest 1,000 only.
 */
export class ChatViolationLog {
  private readonly ring: ChatViolation[] = [];

  /** Records the message when the filter masked something (`masked` contains a run of `*` the original didn't). */
  note(channel: ChatChannel, userId: string, contextId: string, original: string, masked: string, at = Date.now()): void {
    if (!masked.includes('*') || stars(masked) <= stars(original)) return;
    this.ring.push({ id: randomUUID(), channel, userId, contextId, original: original.slice(0, 1_000), masked: masked.slice(0, 1_000), at });
    if (this.ring.length > CHAT_VIOLATIONS_KEPT) this.ring.shift();
  }

  /** Newest first. */
  list(): ChatViolation[] {
    return this.ring.slice().reverse();
  }

  clear(): void {
    this.ring.length = 0;
  }
}

function stars(s: string): number {
  let n = 0;
  for (const c of s) if (c === '*') n++;
  return n;
}

export const chatViolations = new ChatViolationLog();
