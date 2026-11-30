/**
 * Token bucket: `burst` messages at once, refilled at `perSecond`.
 * One per socket; every inbound Socket.IO packet takes a token.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly burst = 20,
    private readonly perSecond = 10,
    now = Date.now(),
  ) {
    this.tokens = burst;
    this.last = now;
  }

  take(now = Date.now()): boolean {
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.perSecond);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export const SOCKET_BURST = 20;
export const SOCKET_RATE_PER_SECOND = 10;
