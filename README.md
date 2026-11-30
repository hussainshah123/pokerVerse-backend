# PokerVerse backend

NestJS 12 modular monolith for PokerVerse, a social Texas Hold'em game played with virtual chips only. The chips have no cash value. This repo covers the first vertical slice from the spec (§22.1): sign in, find a table, get your private cards, play legal actions, see the board, settle the winner, and reconnect.

## Run

```bash
npm install
cp .env.example .env        # then set JWT_SECRET (32+ bytes): openssl rand -base64 48
npm run start:dev           # http://localhost:3000, Socket.IO namespace /game
```

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests: poker engine, wallet, table runtime |
| `npm run test:e2e` | Runs the real app with REST and Socket.IO, and plays a full practice hand |
| `npm run lint` | oxlint (type-aware) |
| `npm run contracts:sync` | Copies the wire contract into the mobile app (`../zyng/src/types/contracts.ts`) |
| `npm run db:up` / `npm run prisma:validate` | Starts local Postgres and Redis (Docker), and validates the Prisma schema |

## Layout

```
src/
  contracts/game.contracts.ts   wire format (REST + socket events), shared with mobile
  modules/
    poker-engine/   cards + CSPRNG shuffle, hand evaluator, side pots, PokerHand state machine (pure, no I/O)
    tables/         Table runtime (seats, hand loop, turn timers, bots), TablesService, GameGateway, lobby
    auth/           guest / email sign-up and sign-in, rotating refresh tokens (@nestjs/authentication)
    users/          user repository
    wallet/         idempotent chip ledger + REST
    rewards/        daily reward
    health/         /health, /health/ready (includes ledger reconciliation)
prisma/schema.prisma            target PostgreSQL schema (spec §10)
```

## Guarantees

- **The server is the only authority.** It shuffles the deck with `crypto.randomInt` Fisher–Yates. It checks turn order, betting legality, min-raise, short all-in reopening, side pots, odd chips and showdown. The client only renders what the server sends.
- **Private cards go only to their owner.** They are sent with `cards:private` to the `user:<id>` room, and never appear in a public event.
- **Events are ordered.** Public events have a sequence number per table with no gaps, and private events don't use one up. Every action needs `actionId` (repeats are ignored) and may send `expectedVersion` (an old version is rejected). `game:reconnect` returns a fresh authorized snapshot.
- **Turn deadlines run on the server.** When time runs out, the server checks if it can, otherwise folds. After 2 timeouts in a row the player sits out.
- **Chips move through the wallet exactly once.** Every buy-in, cash-out and reward has a unique idempotency key. Balances can't go negative. `/health/ready` replays the ledger and checks it against the balances.
- **Practice tables use bots and practice chips.** They never touch the wallet.

## Progression, economy and tournaments

Modules: `progression` (XP, levels, stats, achievements, season pass), `missions`, `leaderboards`, `cosmetics`, `liveops` (time-boxed events), `tournaments`, `lobby` (home, news, table details), `fraud`, `analytics`, `ads`, `ops` (`/metrics`, admin key guard). Wire types: `src/contracts/progression.contracts.ts` (synced to the app with `npm run contracts:sync`).

Every finished hand goes through `TablesService.onHandFinished()` with a `HandSummary` (participants, ordered actions with latency, busts, replay steps). XP, missions, season XP, leaderboards, stats, fraud signals, analytics and tournaments all read from it. Each reward is paid once through a wallet idempotency key: `levelup:<user>:<level>`, `achievement:<user>:<id>`, `mission:<user>:<instanceId>`, `season:<user>:<season>:<track>:<tier>`, `tourney:<id>:<user>`, `ad:<transactionId>`, `refund:<rcTxId>`.

### Policy: no chip transfers or gifting

There is no player-to-player chip transfer, gift or "send chips" endpoint, and there is no ledger type for one: every ledger row touches exactly one user. Chips only move between players by poker hand settlement inside a table (buy-in → stacks → cash-out). Invites, invite links and private tables only grant access to a seat; they never move chips. `src/modules/wallet/no-transfer.policy.spec.ts` fails the build if a route, socket event or ledger type for transfers appears. Repeated large losses folded to the same opponent (chip dumping) are flagged for review by the fraud module.

### Policy: refunds (spec §13.6)

When RevenueCat reports a refunded/revoked chip purchase (REFUND webhook, or the transaction disappears from the subscriber on any sync), the server reverses it once with ledger key `refund:<rcTxId>`:

- It takes back the refunded chips, but never below a zero balance.
- Chips already spent become **chip debt**. Later rewards, prizes, ad rewards and purchases pay the debt first (ledger type `CHIP_DEBT_REPAYMENT`). Table cash-outs and tournament refunds are exempt, so a player is never stranded mid-session, and chips on a live table are never confiscated.
- A reversed transaction is never credited again, and the refund is logged for review. Nobody is banned automatically.
- VIP is recomputed on every sync and webhook. When it ends, VIP-only cosmetics stay owned but show the default until VIP returns.

This policy still needs legal and platform review before launch.

### Insufficient chips

Every debit path answers HTTP 400 with `code: "INSUFFICIENT_CHIPS"` (wallet, quick play, tournament entry), or `INSUFFICIENT_CHIPS` in socket acks (table join). `GET /v1/lobby` has `canAffordCheapestTable`, and `GET /v1/wallet/affordability` returns the shortfall and suggestions.

### Rate limits

Sensitive REST routes use `UserThrottlerGuard`, which keys by user, or by IP when signed out: claims, equip, quick play, private tables, invite links, tournament registration and analytics. Auth, purchase sync and the AdMob callback keep the IP-based `ThrottlerGuard`. Each socket gets a token bucket of 20 messages burst and 10/s sustained. Over the limit, a message is dropped and its ack gets `RATE_LIMITED`. Chat, reactions and invites also keep their per-user limiter.

### Config

`ADMIN_API_KEY`, `METRICS_TOKEN`, `ANALYTICS_SALT`, `ADMOB_ENABLED`, `ADS_REWARD_CHIPS`, `ADS_DAILY_CAP` and `REVENUECAT_VIP_ENTITLEMENT` are described in `.env.example`. Prometheus scrapes `GET /metrics`, which is outside `/v1`.

## Not done yet

- **Data is kept in memory.** Users, wallets, refresh tokens and hand history are lost when the server restarts. The repositories already have the shape that `prisma/schema.prisma` describes. The next step is to move them to Prisma inside transactions, and to add a Redis adapter for Socket.IO and presence.
- **Not built yet:** the admin portal UI and BullMQ workers. Progression, missions, leaderboards, tournaments and fraud signals are kept in memory like the rest of this build.
- **Running more than one server instance** needs Redis and table ownership first. For now, tables live in a single process.
