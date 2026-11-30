import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WALLET_TX_TYPES } from './wallet.service.js';

/**
 * Policy: there is no player-to-player chip transfer or gifting for value.
 * Chips only move between players through poker hand settlement inside a
 * table (buy-in → stacks → cash-out), so private tables and invites can't be
 * used as a transfer endpoint. These checks fail the build if that changes.
 */
const SRC = join(import.meta.dirname, '..', '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });
}

describe('no chip transfers between players', () => {
  const sources = files(SRC).map((p) => ({ p, text: readFileSync(p, 'utf8') }));

  it('has no transfer/gift ledger type', () => {
    for (const t of WALLET_TX_TYPES) expect(t).not.toMatch(/TRANSFER|GIFT|SEND/);
  });

  it('exposes no route or socket event that sends chips to someone', () => {
    const routeDecorator = /@(Post|Put|Patch|Get|Delete|SubscribeMessage)\(\s*['"`]?([^'"`)]*)/g;
    for (const { p, text } of sources) {
      for (const m of text.matchAll(routeDecorator)) {
        expect(`${p}: ${m[2]}`).not.toMatch(/: .*(transfer|gift|send-?chips|give-?chips)/i);
      }
    }
  });

  it('every wallet movement names exactly one user', () => {
    for (const { p, text } of sources) {
      // wallet.apply({ userId, ... }) calls never take a second user (toUserId / recipient).
      for (const m of text.matchAll(/wallet\.(apply|debitWithDebt)\(\{([^}]*)\}/g)) {
        expect(`${p}: ${m[2]}`).not.toMatch(/toUserId|recipient|fromUserId/);
      }
    }
  });

  it('table chips only enter via buy-in and leave via cash-out of the same user', () => {
    const svc = sources.find((s) => s.p.endsWith(join('tables', 'tables.service.ts')))!.text;
    expect(svc).toMatch(/buyIn: \(userId, amount, key, tableId\) =>\s*this\.wallet\.apply\(\{ userId, amount: -amount/);
    expect(svc).toMatch(/cashOut: \(userId, amount, key, tableId\) =>\s*this\.wallet\.apply\(\{ userId, amount,/);
  });
});
