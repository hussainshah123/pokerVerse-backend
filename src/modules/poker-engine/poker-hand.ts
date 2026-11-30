import type {
  ActionType,
  Card,
  HandResult,
  LegalActions,
  PlayerStatus,
  PotAward,
  PotView,
  ShowdownHand,
} from '../../contracts/game.contracts.js';
import { shuffledDeck } from './cards.js';
import { evaluateBest, type HandValue } from './evaluator.js';
import { computePots, splitPot } from './pots.js';

export type Street = 'PREFLOP' | 'FLOP' | 'TURN' | 'RIVER' | 'SHOWDOWN' | 'FINISHED';

export interface SeatInput {
  seat: number;
  userId: string;
  stack: number;
}

export interface HandOptions {
  handId: string;
  handNumber: number;
  /** Players dealt into this hand (stack > 0). Any order. */
  players: SeatInput[];
  dealerSeat: number;
  smallBlind: number;
  bigBlind: number;
  /** Per-player ante (tournaments), posted dead before the blinds. Default 0. */
  ante?: number;
  /** Pre-arranged deck for tests; drawn from index 0. Defaults to a CSPRNG shuffle. */
  deck?: Card[];
}

export interface PlayerAction {
  type: ActionType;
  amount?: number;
}

export type EngineEvent =
  | { type: 'BLINDS'; smallBlind: { seat: number; amount: number } | null; bigBlind: { seat: number; amount: number }; ante?: number }
  | { type: 'HOLE_CARDS' }
  | { type: 'ACTION'; seat: number; action: ActionType; amount: number }
  | { type: 'STREET'; street: 'FLOP' | 'TURN' | 'RIVER'; cards: Card[] }
  | { type: 'TURN'; seat: number }
  | { type: 'FINISHED'; result: HandResult };

export type ActResult = { ok: true; events: EngineEvent[] } | { ok: false; error: string };

interface HandPlayer {
  seat: number;
  userId: string;
  startStack: number;
  stack: number;
  bet: number;
  committed: number;
  folded: boolean;
  allIn: boolean;
  actedThisRound: boolean;
  actedAtRaise: number;
  hole: Card[];
  lastAction: ActionType | 'SMALL_BLIND' | 'BIG_BLIND' | null;
}

/**
 * Authoritative state machine for a single Texas Hold'em hand.
 * Pure and synchronous: no I/O, no timers. The table layer drives it.
 *
 * Bet/raise amounts are "raise to" totals for the current betting round.
 */
export class PokerHand {
  readonly handId: string;
  readonly handNumber: number;
  readonly dealerSeat: number;
  readonly smallBlind: number;
  readonly bigBlind: number;
  readonly ante: number;

  private readonly players: HandPlayer[];
  private readonly deck: Card[];
  private deckPos = 0;
  private board: Card[] = [];
  private _street: Street = 'PREFLOP';
  private currentBet = 0;
  private minRaiseSize: number;
  private raiseCounter = 0;
  private _turnSeat: number | null = null;
  private _sbSeat: number | null = null;
  private _bbSeat: number;
  private _result: HandResult | null = null;
  private started = false;

  constructor(opts: HandOptions) {
    const players = opts.players.filter((p) => p.stack > 0).sort((a, b) => a.seat - b.seat);
    if (players.length < 2) throw new Error('A hand needs at least two players with chips');
    if (!players.some((p) => p.seat === opts.dealerSeat)) throw new Error('Dealer must be dealt in');
    if (opts.smallBlind <= 0 || opts.bigBlind < opts.smallBlind) throw new Error('Invalid blinds');
    this.handId = opts.handId;
    this.handNumber = opts.handNumber;
    this.dealerSeat = opts.dealerSeat;
    this.smallBlind = opts.smallBlind;
    this.bigBlind = opts.bigBlind;
    this.ante = Math.max(0, Math.floor(opts.ante ?? 0));
    this.minRaiseSize = opts.bigBlind;
    this.deck = opts.deck ? opts.deck.slice() : shuffledDeck();
    if (new Set(this.deck).size !== this.deck.length) throw new Error('Deck has duplicates');
    this.players = players.map((p) => ({
      seat: p.seat,
      userId: p.userId,
      startStack: p.stack,
      stack: p.stack,
      bet: 0,
      committed: 0,
      folded: false,
      allIn: false,
      actedThisRound: false,
      actedAtRaise: 0,
      hole: [],
      lastAction: null,
    }));
    if (this.players.length === 2) {
      this._sbSeat = this.dealerSeat;
      this._bbSeat = this.nextSeat(this.dealerSeat, () => true)!;
    } else {
      this._sbSeat = this.nextSeat(this.dealerSeat, () => true)!;
      this._bbSeat = this.nextSeat(this._sbSeat, () => true)!;
    }
  }

  // ------------------------------------------------------------ getters --

  get street(): Street {
    return this._street;
  }
  get turnSeat(): number | null {
    return this._turnSeat;
  }
  get smallBlindSeat(): number | null {
    return this._sbSeat;
  }
  get bigBlindSeat(): number {
    return this._bbSeat;
  }
  get communityCards(): Card[] {
    return this.board.slice();
  }
  get isFinished(): boolean {
    return this._street === 'FINISHED';
  }
  get result(): HandResult | null {
    return this._result;
  }
  get currentBetAmount(): number {
    return this.currentBet;
  }
  get minRaiseTo(): number {
    return this.currentBet === 0 ? this.bigBlind : this.currentBet + this.minRaiseSize;
  }
  get seats(): number[] {
    return this.players.map((p) => p.seat);
  }

  holeCards(seat: number): Card[] | null {
    const p = this.find(seat);
    return p ? p.hole.slice() : null;
  }

  playerView(seat: number): {
    stack: number;
    bet: number;
    committed: number;
    status: PlayerStatus;
    hasCards: boolean;
    lastAction: HandPlayer['lastAction'];
  } | null {
    const p = this.find(seat);
    if (!p) return null;
    return {
      stack: p.stack,
      bet: p.bet,
      committed: p.committed,
      status: p.folded ? 'FOLDED' : p.allIn ? 'ALL_IN' : 'ACTIVE',
      hasCards: !p.folded && p.hole.length === 2,
      lastAction: p.lastAction,
    };
  }

  totalPot(): number {
    return this.players.reduce((s, p) => s + p.committed, 0);
  }

  pots(): PotView[] {
    return computePots(this.players.map((p) => ({ seat: p.seat, committed: p.committed, folded: p.folded })));
  }

  finalStacks(): Map<number, number> {
    return new Map(this.players.map((p) => [p.seat, p.stack]));
  }

  // ------------------------------------------------------------ lifecycle --

  start(): EngineEvent[] {
    if (this.started) throw new Error('Hand already started');
    this.started = true;
    const events: EngineEvent[] = [];

    // Antes are dead money: in the pot (committed) but not part of this round's bet.
    if (this.ante > 0) {
      for (const p of this.players) {
        const n = Math.min(this.ante, p.stack);
        p.stack -= n;
        p.committed += n;
        if (p.stack === 0) p.allIn = true;
      }
    }

    let sb: { seat: number; amount: number } | null = null;
    if (this._sbSeat !== null) {
      const p = this.find(this._sbSeat)!;
      sb = { seat: p.seat, amount: this.post(p, this.smallBlind) };
      p.lastAction = 'SMALL_BLIND';
    }
    const bbp = this.find(this._bbSeat)!;
    const bb = { seat: bbp.seat, amount: this.post(bbp, this.bigBlind) };
    bbp.lastAction = 'BIG_BLIND';
    this.currentBet = this.bigBlind;
    events.push({ type: 'BLINDS', smallBlind: sb, bigBlind: bb, ...(this.ante ? { ante: this.ante } : {}) });

    // Deal two rounds, one card at a time, starting left of the dealer.
    const order = this.clockwiseFrom(this.dealerSeat);
    for (let r = 0; r < 2; r++) for (const p of order) p.hole.push(this.draw());
    events.push({ type: 'HOLE_CARDS' });

    const first = this.nextSeat(this._bbSeat, (p) => this.needsAction(p));
    if (first === null || this.roundComplete()) {
      this.closeRound(events);
    } else {
      this._turnSeat = first;
      events.push({ type: 'TURN', seat: first });
    }
    return events;
  }

  legalActions(seat: number): LegalActions | null {
    const p = this.find(seat);
    if (!p || this._turnSeat !== seat || this.isFinished) return null;
    const owed = Math.max(0, this.currentBet - p.bet);
    const callAmount = Math.min(owed, p.stack);
    const canCheck = owed === 0;
    const raiseAllowed = this.raiseAllowed(p);
    const maxRaiseTo = p.bet + p.stack;
    const minRaiseTo = Math.min(this.minRaiseTo, maxRaiseTo);
    return {
      seat,
      canFold: true,
      canCheck,
      callAmount: canCheck ? 0 : callAmount,
      raiseKind: raiseAllowed ? (this.currentBet === 0 ? 'BET' : 'RAISE') : null,
      minRaiseTo: raiseAllowed ? minRaiseTo : 0,
      maxRaiseTo: raiseAllowed ? maxRaiseTo : 0,
      canAllIn: p.stack > 0 && (raiseAllowed || p.stack <= owed),
    };
  }

  /** Server-side timeout: check when possible, otherwise fold. */
  timeoutAction(seat: number): PlayerAction {
    const legal = this.legalActions(seat);
    return legal?.canCheck ? { type: 'CHECK' } : { type: 'FOLD' };
  }

  act(seat: number, action: PlayerAction): ActResult {
    if (this.isFinished || this._street === 'SHOWDOWN') return { ok: false, error: 'HAND_NOT_ACTIVE' };
    if (this._turnSeat !== seat) return { ok: false, error: 'NOT_YOUR_TURN' };
    const p = this.find(seat)!;
    const legal = this.legalActions(seat)!;
    const amount = action.amount;
    let added: number;

    switch (action.type) {
      case 'FOLD':
        p.folded = true;
        added = 0;
        break;
      case 'CHECK':
        if (!legal.canCheck) return { ok: false, error: 'CANNOT_CHECK' };
        added = 0;
        break;
      case 'CALL':
        if (legal.canCheck) return { ok: false, error: 'NOTHING_TO_CALL' };
        added = this.put(p, legal.callAmount);
        break;
      case 'BET':
      case 'RAISE': {
        const want = action.type === 'BET' ? 'BET' : 'RAISE';
        if (legal.raiseKind !== want) return { ok: false, error: `CANNOT_${want}` };
        if (amount === undefined || !Number.isSafeInteger(amount)) return { ok: false, error: 'INVALID_AMOUNT' };
        if (amount > legal.maxRaiseTo) return { ok: false, error: 'AMOUNT_EXCEEDS_STACK' };
        if (amount < legal.minRaiseTo && amount !== legal.maxRaiseTo) return { ok: false, error: 'BELOW_MIN_RAISE' };
        added = this.raiseTo(p, amount);
        break;
      }
      case 'ALL_IN':
        if (!legal.canAllIn) return { ok: false, error: 'CANNOT_ALL_IN' };
        added = this.raiseTo(p, p.bet + p.stack);
        break;
      default:
        return { ok: false, error: 'UNKNOWN_ACTION' };
    }

    p.actedThisRound = true;
    p.actedAtRaise = this.raiseCounter;
    p.lastAction = p.allIn && action.type !== 'FOLD' ? 'ALL_IN' : action.type;
    const events: EngineEvent[] = [{ type: 'ACTION', seat, action: p.lastAction, amount: added }];
    this.advance(seat, events);
    return { ok: true, events };
  }

  // ------------------------------------------------------------ internals --

  private find(seat: number): HandPlayer | undefined {
    return this.players.find((p) => p.seat === seat);
  }

  private draw(): Card {
    if (this.deckPos >= this.deck.length) throw new Error('Deck exhausted');
    return this.deck[this.deckPos++];
  }

  /** Players clockwise, starting with the first seat after `seat`. */
  private clockwiseFrom(seat: number): HandPlayer[] {
    const idx = this.players.findIndex((p) => p.seat > seat);
    const start = idx === -1 ? 0 : idx;
    return [...this.players.slice(start), ...this.players.slice(0, start)];
  }

  private nextSeat(seat: number, pred: (p: HandPlayer) => boolean): number | null {
    for (const p of this.clockwiseFrom(seat)) if (pred(p)) return p.seat;
    return null;
  }

  private canAct(p: HandPlayer): boolean {
    return !p.folded && !p.allIn;
  }

  private needsAction(p: HandPlayer): boolean {
    return this.canAct(p) && (!p.actedThisRound || p.bet < this.currentBet);
  }

  private raiseAllowed(p: HandPlayer): boolean {
    const owed = Math.max(0, this.currentBet - p.bet);
    if (p.stack <= owed) return false;
    if (p.actedThisRound && p.actedAtRaise >= this.raiseCounter) return false; // not reopened by a short all-in
    // Pointless to raise when nobody else can respond.
    return this.players.some((o) => o !== p && this.canAct(o));
  }

  private roundComplete(): boolean {
    const actors = this.players.filter((p) => this.canAct(p));
    if (actors.every((p) => !this.needsAction(p))) return true;
    return actors.length <= 1 && actors.every((p) => p.bet >= this.currentBet);
  }

  private put(p: HandPlayer, chips: number): number {
    const n = Math.min(chips, p.stack);
    p.stack -= n;
    p.bet += n;
    p.committed += n;
    if (p.stack === 0) p.allIn = true;
    return n;
  }

  private post(p: HandPlayer, blind: number): number {
    return this.put(p, blind);
  }

  private raiseTo(p: HandPlayer, target: number): number {
    const added = this.put(p, target - p.bet);
    if (p.bet > this.currentBet) {
      const raiseSize = p.bet - this.currentBet;
      if (raiseSize >= this.minRaiseSize) {
        this.minRaiseSize = raiseSize;
        this.raiseCounter++;
      }
      this.currentBet = p.bet;
    }
    return added;
  }

  private advance(lastSeat: number, events: EngineEvent[]): void {
    const live = this.players.filter((p) => !p.folded);
    if (live.length === 1) {
      this.refundUncalled();
      this.finish(events, false);
      return;
    }
    if (this.roundComplete()) {
      this.closeRound(events);
      return;
    }
    const next = this.nextSeat(lastSeat, (p) => this.needsAction(p));
    this._turnSeat = next;
    if (next !== null) events.push({ type: 'TURN', seat: next });
  }

  /** Give back the part of the top bet nobody matched. */
  private refundUncalled(): void {
    const sorted = this.players.slice().sort((a, b) => b.bet - a.bet);
    const top = sorted[0];
    const second = sorted[1]?.bet ?? 0;
    const diff = top.bet - second;
    if (diff > 0) {
      top.bet -= diff;
      top.committed -= diff;
      top.stack += diff;
      if (top.stack > 0) top.allIn = false;
    }
  }

  private closeRound(events: EngineEvent[]): void {
    this.refundUncalled();
    for (const p of this.players) {
      p.bet = 0;
      p.actedThisRound = false;
      p.actedAtRaise = 0;
      if (!p.folded && !p.allIn) p.lastAction = null;
    }
    this.currentBet = 0;
    this.minRaiseSize = this.bigBlind;
    this.raiseCounter = 0;
    this._turnSeat = null;

    const runOut = this.players.filter((p) => this.canAct(p)).length <= 1;
    while (true) {
      const next = this.dealNextStreet(events);
      if (!next) {
        this.finish(events, true);
        return;
      }
      if (!runOut) {
        const first = this.nextSeat(this.dealerSeat, (p) => this.canAct(p));
        this._turnSeat = first;
        if (first !== null) events.push({ type: 'TURN', seat: first });
        return;
      }
    }
  }

  /** Burns and deals the next street. Returns false when the river is done. */
  private dealNextStreet(events: EngineEvent[]): boolean {
    let street: 'FLOP' | 'TURN' | 'RIVER';
    let count: number;
    if (this._street === 'PREFLOP') [street, count] = ['FLOP', 3];
    else if (this._street === 'FLOP') [street, count] = ['TURN', 1];
    else if (this._street === 'TURN') [street, count] = ['RIVER', 1];
    else return false;
    this.draw(); // burn
    const cards: Card[] = [];
    for (let i = 0; i < count; i++) cards.push(this.draw());
    this.board.push(...cards);
    this._street = street;
    events.push({ type: 'STREET', street, cards });
    return true;
  }

  private finish(events: EngineEvent[], showdown: boolean): void {
    this._street = showdown ? 'SHOWDOWN' : this._street;
    this._turnSeat = null;
    const pots = this.pots();
    const oddChipOrder = this.clockwiseFrom(this.dealerSeat).map((p) => p.seat);
    const values = new Map<number, HandValue>();
    const live = this.players.filter((p) => !p.folded);
    if (showdown) for (const p of live) values.set(p.seat, evaluateBest([...p.hole, ...this.board]));

    const awards: PotAward[] = [];
    pots.forEach((pot, potIndex) => {
      let winners: number[];
      let handName: string | null = null;
      if (!showdown) {
        winners = live.map((p) => p.seat);
      } else {
        const contenders = pot.eligibleSeats.length ? pot.eligibleSeats : live.map((p) => p.seat);
        const best = Math.max(...contenders.map((s) => values.get(s)!.score));
        winners = contenders.filter((s) => values.get(s)!.score === best);
        handName = values.get(winners[0])!.name;
      }
      const split = splitPot(pot.amount, winners, oddChipOrder);
      for (const [seat, amt] of split) this.find(seat)!.stack += amt;
      awards.push({
        potIndex,
        amount: pot.amount,
        handName,
        winners: [...split].map(([seat, amt]) => ({ seat, userId: this.find(seat)!.userId, amount: amt })),
      });
    });

    const showdownHands: ShowdownHand[] = showdown
      ? live.map((p) => ({
          seat: p.seat,
          userId: p.userId,
          cards: p.hole.slice(),
          handName: values.get(p.seat)!.name,
          bestFive: values.get(p.seat)!.bestFive,
        }))
      : [];

    for (const p of this.players) p.bet = 0;
    this._street = 'FINISHED';
    this._result = {
      handId: this.handId,
      handNumber: this.handNumber,
      board: this.board.slice(),
      awards,
      showdown: showdownHands,
      deltas: this.players.map((p) => ({ seat: p.seat, userId: p.userId, delta: p.stack - p.startStack })),
      wentToShowdown: showdown,
    };
    events.push({ type: 'FINISHED', result: this._result });
  }
}
