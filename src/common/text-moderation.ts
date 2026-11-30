import { moderateChat } from '../modules/tables/chat-moderation.js';

const CHUNK = 200;

/**
 * Table-chat filter (`moderateChat`, read-only import) for texts longer than
 * its 200-character cut: split at whitespace into chunks of at most 200,
 * filter each, and join them back. Also collapses runs of blank lines.
 */
export function moderateText(text: string, max: number): string {
  const input = text.trim().slice(0, max);
  const out: string[] = [];
  let rest = input;
  while (rest.length > CHUNK) {
    let cut = rest.lastIndexOf(' ', CHUNK);
    if (cut <= 0) cut = CHUNK;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  // moderateChat strips control characters (newlines too), which suits single-line chat bubbles.
  return out.map((c) => moderateChat(c)).join('').replace(/\s{3,}/g, '  ').trim();
}
