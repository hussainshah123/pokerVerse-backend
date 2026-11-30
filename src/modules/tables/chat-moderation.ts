/** Minimal launch filter; replace with a maintained list/service before release. */
const BLOCKED = ['fuck', 'shit', 'bitch', 'cunt', 'nigger', 'faggot', 'retard'];
const PATTERN = new RegExp(`\\b(${BLOCKED.join('|')})\\w*`, 'gi');

export function moderateChat(text: string): string {
  return text
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(PATTERN, (m) => '*'.repeat(m.length))
    .slice(0, 200);
}

/** Sliding window: `limit` messages per `windowMs` per user. */
export class ChatRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit = 5,
    private readonly windowMs = 10_000,
  ) {}

  allow(userId: string, now = Date.now()): boolean {
    const recent = (this.hits.get(userId) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(userId, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(userId, recent);
    return true;
  }
}
