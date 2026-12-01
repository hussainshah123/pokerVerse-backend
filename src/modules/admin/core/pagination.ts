import { z } from 'zod';
import type { Page } from '../../../contracts/admin.contracts.js';

/** `?limit=1..100` (default 25) and `?cursor=`. */
export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(128).optional(),
};

/**
 * Cursor = key of the last item of the previous page. An unknown cursor (the
 * item went away) yields an empty page rather than restarting.
 */
export function paginate<T>(all: T[], limit: number, cursor: string | undefined, key: (item: T) => string): Page<T> {
  let start = 0;
  if (cursor) {
    const i = all.findIndex((x) => key(x) === cursor);
    start = i === -1 ? all.length : i + 1;
  }
  const items = all.slice(start, start + limit);
  return { items, nextCursor: start + limit < all.length && items.length ? key(items[items.length - 1]) : null, total: all.length };
}
