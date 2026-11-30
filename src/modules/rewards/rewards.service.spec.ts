import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { DAILY_COOLDOWN_MS, RewardsService, STREAK_LADDER } from './rewards.module.js';

describe('RewardsService daily streak', () => {
  const H = 3_600_000;
  let users: UsersRepository;
  let wallet: WalletService;
  let svc: RewardsService;
  beforeEach(() => {
    users = new UsersRepository();
    wallet = new WalletService();
    svc = new RewardsService(users, wallet);
  });

  it('climbs the 7-day ladder and wraps around', () => {
    const u = users.create({ email: null, username: 'streaker', passwordHash: null, isGuest: true });
    let t = Date.UTC(2026, 10, 1, 9);
    const paid: number[] = [];
    for (let i = 0; i < 8; i++) {
      paid.push(svc.claimDaily(users.findById(u.id)!, t).amount);
      t += 25 * H;
    }
    expect(paid).toEqual([...STREAK_LADDER, STREAK_LADDER[0]]);
    expect(wallet.getBalance(u.id).balance).toBe(paid.reduce((a, b) => a + b, 0));
  });

  it('cooldown, next reward and reset after a missed day', () => {
    const u = users.create({ email: null, username: 'casual', passwordHash: null, isGuest: true });
    const t0 = Date.UTC(2026, 10, 1, 9);
    const r1 = svc.claimDaily(u, t0);
    expect(r1).toMatchObject({ amount: 1_000, streakDay: 1, nextAmount: 1_500, nextAt: t0 + DAILY_COOLDOWN_MS });
    expect(() => svc.claimDaily(users.findById(u.id)!, t0 + H)).toThrow('already claimed');
    const s = svc.status(users.findById(u.id)!, t0 + 30 * H);
    expect(s).toMatchObject({ available: true, streakDay: 2, amount: 1_500, resetsAt: t0 + 48 * H });
    // Miss a day: back to day 1.
    expect(svc.claimDaily(users.findById(u.id)!, t0 + 49 * H)).toMatchObject({ streakDay: 1, amount: 1_000 });
  });
});
