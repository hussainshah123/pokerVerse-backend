import { generateKeyPairSync, sign } from 'node:crypto';
import { UsersRepository } from '../users/users.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { AdsService } from './ads.service.js';

describe('AdsService (AdMob SSV)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let wallet: WalletService;
  let users: UsersRepository;
  let ads: AdsService;
  let userId: string;

  /** Builds a callback query exactly like AdMob: params, then signature + key_id last. */
  const callback = (tx: string, key = privateKey, keyId = '1234') => {
    const msg = `ad_network=5450213213286189855&ad_unit=1234567890&reward_amount=1&reward_item=chips&timestamp=1700000000000&transaction_id=${tx}&user_id=${userId}`;
    const sig = sign('sha256', Buffer.from(msg), key).toString('base64url');
    return `${msg}&signature=${sig}&key_id=${keyId}`;
  };

  beforeEach(() => {
    process.env.ADMOB_ENABLED = 'true';
    process.env.ADS_REWARD_CHIPS = '500';
    process.env.ADS_DAILY_CAP = '2';
    wallet = new WalletService();
    users = new UsersRepository();
    ads = new AdsService(wallet, users);
    ads.fetchKeys = async () => [{ keyId: 1234, pem }];
    userId = users.create({ email: null, username: 'viewer', passwordHash: null, isGuest: true }).id;
  });
  afterAll(() => {
    delete process.env.ADMOB_ENABLED;
    delete process.env.ADS_DAILY_CAP;
  });

  it('verifies the ECDSA signature and credits once per transaction', async () => {
    expect(await ads.handleCallback(callback('tx1'))).toEqual({ ok: true, credited: true, transactionId: 'tx1' });
    expect(wallet.getBalance(userId).balance).toBe(500);
    expect(await ads.handleCallback(callback('tx1'))).toMatchObject({ ok: true, credited: false, reason: 'DUPLICATE' });
    expect(wallet.hasKey('ad:tx1')).toBe(true);
  });

  it('rejects forged, tampered and unknown-key callbacks', async () => {
    expect(await ads.handleCallback(callback('tx2', other.privateKey))).toEqual({ ok: false, error: 'BAD_SIGNATURE' });
    expect(await ads.handleCallback(callback('tx3').replace('reward_amount=1', 'reward_amount=9'))).toEqual({ ok: false, error: 'BAD_SIGNATURE' });
    expect(await ads.handleCallback(callback('tx4', privateKey, '999'))).toEqual({ ok: false, error: 'UNKNOWN_KEY' });
    expect(await ads.handleCallback('transaction_id=x')).toEqual({ ok: false, error: 'MALFORMED' });
    expect(wallet.getBalance(userId).balance).toBe(0);
  });

  it('enforces the daily cap and reports status', async () => {
    await ads.handleCallback(callback('a'));
    await ads.handleCallback(callback('b'));
    expect(await ads.handleCallback(callback('c'))).toMatchObject({ credited: false, reason: 'DAILY_CAP' });
    expect(ads.status(userId)).toMatchObject({ enabled: true, rewardChips: 500, remainingToday: 0 });
  });

  it('credits nothing while disabled', async () => {
    process.env.ADMOB_ENABLED = 'false';
    expect(await ads.handleCallback(callback('d'))).toMatchObject({ ok: true, credited: false, reason: 'DISABLED' });
  });
});
