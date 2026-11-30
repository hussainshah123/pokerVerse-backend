import { randomInt } from 'node:crypto';
import { PLAYER_ID_PATTERN, USERNAME_RULES } from '../../contracts/accounts.contracts.js';

export type UsernameProblem = 'INVALID' | 'RESERVED' | 'PROFANITY';

const PATTERN = new RegExp(USERNAME_RULES.pattern);

/** Names that impersonate staff or the system, or collide with routes. */
const RESERVED = [
  'admin',
  'administrator',
  'moderator',
  'mod',
  'support',
  'staff',
  'system',
  'official',
  'pokerverse',
  'dealer',
  'root',
  'null',
  'undefined',
  'me',
  'online',
  'search',
  'deleted',
  'anonymous',
  'guest',
  'bot',
];
/** Prefixes that look official whatever follows. */
const RESERVED_PREFIXES = ['admin', 'moderator', 'pokerverse', 'support', 'staff', 'deleted_'];

/** Minimal launch list; replace with a maintained list/service before release. */
const PROFANITY = ['fuck', 'shit', 'bitch', 'cunt', 'nigger', 'nigga', 'faggot', 'retard', 'whore', 'slut', 'nazi', 'hitler', 'pussy'];
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', $: 's' };

/** Lowercase, leetspeak folded, underscores and repeats removed: `F_u_u_c_k` -> `fuck`. */
function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0-9@$]/g, (c) => LEET[c] ?? c)
    .replace(/[^a-z]/g, '')
    .replace(/(.)\1+/g, '$1');
}

export function containsProfanity(text: string): boolean {
  const folded = fold(text);
  const plain = text.toLowerCase().replace(/[^a-z]/g, '');
  return PROFANITY.some((w) => folded.includes(w.replace(/(.)\1+/g, '$1')) || plain.includes(w));
}

/** `null` when the name may be used (availability is checked separately). */
export function usernameProblem(raw: string): UsernameProblem | null {
  const name = raw.trim();
  if (name.length < USERNAME_RULES.min || name.length > USERNAME_RULES.max || !PATTERN.test(name)) return 'INVALID';
  const lower = name.toLowerCase();
  if (RESERVED.includes(lower) || RESERVED_PREFIXES.some((p) => lower.startsWith(p))) return 'RESERVED';
  if (containsProfanity(name)) return 'PROFANITY';
  return null;
}

// Crockford base32 without I, L, O, U: nothing to misread when read aloud or typed.
const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** `PV-XXXXXX`: ~1.07e9 combinations; the repository retries on the rare collision. */
export function generatePlayerId(): string {
  let s = '';
  for (let i = 0; i < 6; i++) s += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return `PV-${s}`;
}

export function looksLikePlayerId(value: string): boolean {
  return PLAYER_ID_PATTERN.test(value.trim().toUpperCase());
}
