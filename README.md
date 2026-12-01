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

## Admin API (spec §16)

The operations console (`../zynga-admin`) talks to `/v1/admin/*`. The full route list, with the permission each route needs, is at the top of `src/contracts/admin.contracts.ts`. `npm run contracts:sync` copies that file to `../zynga-admin/lib/admin.contracts.ts`.

**Sign-in.** `POST /v1/admin/auth/login {email, password}` returns an 8-hour HS256 `accessToken` with audience `pokerverse-admin`. Send it as `Authorization: Bearer …`. It is signed with `ADMIN_JWT_SECRET`, or with a key derived from `JWT_SECRET` (HKDF, info `admin`) when that is unset, so player tokens never pass as admin tokens and the reverse is also true. The login is throttled to 10 per minute per IP. Unknown emails, wrong passwords and deactivated admins all get the same 401, and every attempt runs a hash check. A token stops working as soon as its admin changes password, changes role or is deactivated. `GET /v1/admin/auth/me` and `POST /v1/admin/auth/change-password` are also available.

**Bootstrap.** At startup the server creates a `SUPER_ADMIN` from `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` (12 characters or more). If those are unset and `NODE_ENV` is not `production`, it creates `admin@pokerverse.local` / `ChangeMe!2026` instead, flags it `mustChangePassword` and logs a warning. In production with them unset, it creates no account. Admins create other admins with `POST /v1/admin/admins`, which returns a one-time temporary password.

**Break-glass.** `x-admin-key: <ADMIN_API_KEY>` (16 characters or more) still works on every admin route and acts as `SUPER_ADMIN` (actor `break-glass`). Its actions are audited like any other admin's.

**Roles** (`GET /v1/admin/roles` returns the matrix):

| Role | Can |
| --- | --- |
| SUPER_ADMIN | everything, including `admins.manage` |
| OPERATIONS | tables, templates, tournaments, rewards and events, reward grants, content and broadcasts, settings, analytics |
| SUPPORT | player lookup, force logout, username reset, notes, wallet and billing reads, purchase re-sync, tickets |
| FINANCE | ledgers, reconciliation, purchases, compensating adjustments (a reason is required). Nobody can edit a balance directly |
| MODERATOR | suspend, ban and unsuspend, moderation queue and appeals, club moderation, fraud cases, chat violations |
| ANALYST | dashboard and analytics aggregates only, with no player data. Emails are masked for roles without `players.read` |

A missing permission returns `403 {code: "ADMIN_PERMISSION_DENIED", permission}`.

**Audit.** Every mutating admin action, moderation included, writes one row to the central audit log: actor, role, action, target, reason, a before/after summary, IP and time. Query it with `GET /v1/admin/audit?actor=&action=&target=&cursor=`. `GET /v1/admin/moderation/audit` returns the moderation part of the same log.

**Sections:** dashboard KPIs; players (search, detail, suspend/ban/unsuspend, force logout, username reset, notes); live tables (public state only, never hole cards; close `NOW` voids the hand in progress and returns every stack, `AFTER_HAND` closes the table once the hand settles; kick); table templates (bb = 2×sb, minBuyIn ≥ 20 bb, maxBuyIn ≥ minBuyIn); wallet (ledger, reconciliation, chip debt, idempotent `ADMIN_ADJUSTMENT`); billing; tournaments (create, cancel with refunds); clubs; rewards (editable daily ladder, missions, grants, events); content (news, banners shown at `GET /v1/banners`, broadcasts limited to one every 5 minutes and 10 a day); moderation, including a ring buffer of masked chat; support (reply, status, assign); analytics (D1/D7/D30 retention, engagement, revenue, funnel, platform split); and settings (versions, store URLs, maintenance and flags overriding env until restart, versioned with rollback).

**Signup source.** The app sends `x-platform` (`android`|`ios`) and `x-app-version` on every request. The server records signup platform, method (GUEST/EMAIL/GOOGLE/APPLE; linking a method later only adds to `linkedMethods`) and app version, plus last-login platform, method and version. It also records `lastSeenAt` (at most once a minute) and the UTC days a player was active over the last 90 days. Retention and DAU/WAU/MAU come from those days.

## Not done yet

- **Data is kept in memory.** Users, wallets, refresh tokens and hand history are lost when the server restarts. The repositories already have the shape that `prisma/schema.prisma` describes. The next step is to move them to Prisma inside transactions, and to add a Redis adapter for Socket.IO and presence.
- **Not built yet:** BullMQ workers, and MFA for admin accounts (spec §17.1). Admin accounts, the audit log and runtime settings are in memory too. Progression, missions, leaderboards, tournaments and fraud signals are kept in memory like the rest of this build.
- **Running more than one server instance** needs Redis and table ownership first. For now, tables live in a single process.
