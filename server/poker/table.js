'use strict';
const crypto = require('crypto');
const { shuffledDeck } = require('./deck');
const { evaluate, bestHand, describe, category } = require('./evaluator');
const { buildPots } = require('./pots');
const ai = require('./ai');

// betting round phases
const PHASE = {
  IDLE: 'idle',
  PREFLOP: 'preflop',
  FLOP: 'flop',
  TURN: 'turn',
  RIVER: 'river',
  SHOWDOWN: 'showdown',
  HAND_OVER: 'hand_over',
};

// Player seat state within a hand
// { seat, username, stack, holeCards, folded, allIn, totalContributed, sittingOut }
// Table-level seat: { seat, username, stack, connected, wantPlay }

class PokerTable {
  // opts: { id, name, smallBlind=10, bigBlind=20, maxPlayers=6, minBuyIn, maxBuyIn, onEvent }
  constructor(opts) {
    this.id = opts.id;
    this.name = opts.name || `Table ${opts.id}`;
    this.maxPlayers = opts.maxPlayers || 6;
    this.smallBlind = opts.smallBlind || 10;
    this.bigBlind = opts.bigBlind || 20;
    this.minBuyIn = opts.minBuyIn || this.bigBlind * 40;
    this.maxBuyIn = opts.maxBuyIn || this.bigBlind * 200;
    this.defaultBuyIn = opts.defaultBuyIn || 10000;
    this.onEvent = opts.onEvent || (() => {});

    this.seats = new Array(this.maxPlayers).fill(null);
    // seat: { username, stack, connected, inHand (bool), reserved }
    this.button = -1;          // seat index of dealer button
    this.phase = PHASE.IDLE;
    this.deck = [];
    this.board = [];
    this.handNumber = 0;

    // per-hand state
    this.handPlayers = [];     // [{seat, username, holeCards, folded, allIn, totalContributed, lastAction}]
    this.currentBet = 0;       // highest contribution in current round
    this.minRaise = this.bigBlind;
    this.actionSeat = -1;
    this.pendingActors = new Set(); // seats that still must act this round
    this.lastAggressor = -1;
    this.humanAggression = 0; // bets+raises by humans this hand (simple bot read)

    this.startTimer = null;
    this.actionTimer = null;
    this.botTimer = null;
    this.actionDeadline = 0;
    this.actionTimeoutMs = opts.actionTimeoutMs || 30000;
    this.seatTimeouts = new Map(); // seat -> timeout handle for auto-fold
  }

  // ---- lobby operations ----
  occupiedSeats() {
    return this.seats.filter(Boolean);
  }

  connectedCount() {
    return this.seats.filter(s => s && (s.isBot || s.connected)).length;
  }

  isFull() {
    return this.connectedCount() >= this.maxPlayers;
  }

  findSeat(username) {
    for (let i = 0; i < this.seats.length; i++) {
      if (this.seats[i] && this.seats[i].username === username) return i;
    }
    return -1;
  }

  sit(username, stack) {
    if (this.findSeat(username) >= 0) return { ok: true, seat: this.findSeat(username) };
    let seat = -1;
    for (let i = 0; i < this.maxPlayers; i++) if (!this.seats[i]) { seat = i; break; }
    if (seat < 0) return { ok: false, error: 'Table is full' };
    const isBot = /^Bot_/.test(username);
    this.seats[seat] = {
      username,
      stack,
      connected: true,
      inHand: false,
      sittingOut: false,
      isBot,
      persona: isBot ? ai.pickPersona() : null,
    };
    this.emit({ type: 'table_update' });
    this.maybeStartHand();
    return { ok: true, seat };
  }

  isBotSeat(seat) {
    const s = this.seats[seat];
    return !!(s && s.isBot);
  }

  // Fill empty seats with bots. Returns count added.
  // Bots get the same default stack as humans for fair tables.
  fillBots(count) {
    let added = 0;
    const used = new Set(this.seats.filter(Boolean).map(s => s.username));
    const pool = ai.BOT_NAMES.filter(n => !used.has(n));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const stack = this.defaultBuyIn || 10000;
    for (const name of pool) {
      if (added >= count) break;
      if (this.isFull()) break;
      const r = this.sit(name, stack);
      if (r.ok) added++;
    }
    return added;
  }

  humanCount() {
    return this.seats.filter(s => s && !s.isBot && s.connected).length;
  }

  botCount() {
    return this.seats.filter(s => s && s.isBot).length;
  }

  leave(username) {
    const seat = this.findSeat(username);
    if (seat < 0) return { ok: false, error: 'Not at this table' };
    const hp = this.handPlayers.find(p => p.seat === seat);
    const inLiveHand = hp && this.phase !== PHASE.IDLE && this.phase !== PHASE.HAND_OVER && this.phase !== PHASE.SHOWDOWN;

    if (inLiveHand && !hp.folded && !hp.allIn) {
      // mark first so finishHand (triggered by fold) returns stack correctly
      this.seats[seat].leavePending = true;
      this.seats[seat].connected = false;
      this.forceFold(seat);
      this.emit({ type: 'table_update' });
      return { ok: true, deferred: true };
    }
    if (inLiveHand && hp.allIn) {
      // all-in to the end — remove after hand
      this.seats[seat].leavePending = true;
      this.seats[seat].connected = false;
      this.emit({ type: 'table_update' });
      return { ok: true, deferred: true };
    }
    this.seats[seat] = null;
    this.emit({ type: 'table_update' });
    return { ok: true };
  }

  setConnected(username, connected) {
    const seat = this.findSeat(username);
    if (seat < 0) return;
    this.seats[seat].connected = connected;
    this.emit({ type: 'table_update' });
  }

  sitOut(username, out) {
    const seat = this.findSeat(username);
    if (seat < 0) return;
    this.seats[seat].sittingOut = !!out;
    this.emit({ type: 'table_update' });
  }

  addChips(username, amount) {
    const seat = this.findSeat(username);
    if (seat < 0) return { ok: false, error: 'Not at this table' };
    if (amount <= 0) return { ok: false, error: 'Invalid amount' };
    this.seats[seat].stack += amount;
    this.emit({ type: 'table_update' });
    return { ok: true, stack: this.seats[seat].stack };
  }

  // ---- hand lifecycle ----
  canStartHand() {
    if (this.phase !== PHASE.IDLE && this.phase !== PHASE.HAND_OVER) return false;
    const eligible = this.seats.filter(s =>
      s && (s.isBot || s.connected) && !s.sittingOut && s.stack >= this.bigBlind
    );
    return eligible.length >= 2;
  }

  maybeStartHand() {
    if (this.startTimer) return;
    if (!this.canStartHand()) return;
    const configured = Number(process.env.HAND_START_MS);
    const delay = Number.isFinite(configured) ? configured : 150;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      try { this.startHand(); } catch (e) {
        console.error('hand start error', e);
        this.phase = PHASE.IDLE;
      }
    }, delay);
  }

  eligibleSeats() {
    const out = [];
    for (let i = 0; i < this.maxPlayers; i++) {
      const s = this.seats[i];
      if (s && (s.isBot || s.connected) && !s.sittingOut && s.stack >= this.bigBlind) out.push(i);
    }
    return out;
  }

  startHand() {
    if (!this.canStartHand()) return false;
    const eligible = this.eligibleSeats();
    if (eligible.length < 2) return false;

    this.handNumber++;
    this.deck = shuffledDeck();
    this.board = [];
    this.phase = PHASE.PREFLOP;
    this.humanAggression = 0;

    // Move button forward to next eligible seat
    this.button = this.nextOccupiedSeat(this.button, eligible);

    // Build hand players
    this.handPlayers = eligible.map(seat => ({
      seat,
      username: this.seats[seat].username,
      holeCards: [],
      folded: false,
      allIn: false,
      totalContributed: 0,  // hand total (pots / side pots)
      streetContrib: 0,     // this betting round only (matches currentBet)
      lastAction: null,
      wonAmount: 0,
    }));

    // Deal 2 hole cards each
    for (const hp of this.handPlayers) {
      hp.holeCards = [this.deck.pop(), this.deck.pop()];
    }

    // Post blinds
    const n = this.handPlayers.length;
    let sbSeat, bbSeat;
    if (n === 2) {
      // heads-up: button is SB
      sbSeat = this.button;
      bbSeat = this.nextInHand(this.button);
    } else {
      sbSeat = this.nextInHand(this.button);
      bbSeat = this.nextInHand(sbSeat);
    }
    this.postBlind(sbSeat, this.smallBlind, 'small_blind');
    this.postBlind(bbSeat, this.bigBlind, 'big_blind');

    this.currentBet = this.bigBlind;
    this.minRaise = this.bigBlind;
    this.lastAggressor = bbSeat;

    // First to act preflop: after big blind
    let first = this.nextInHand(bbSeat);
    // If everyone is all-in from blinds, skip
    this.setPendingActors();
    // Remove BB from pending if no raise possible? Standard: BB has option.
    // pendingActors = all non-folded, non-allin; first actor = seat after BB.
    if (this.pendingActors.size === 0) {
      this.advanceStreet();
      return true;
    }
    // Ensure first is a pending actor
    let act = first;
    if (!this.pendingActors.has(act)) {
      act = this.nextPendingAfter(act);
    }
    this.actionSeat = act;
    this.armActionTimer();

    this.emit({
      type: 'hand_start',
      handNumber: this.handNumber,
      button: this.button,
      smallBlindSeat: sbSeat,
      bigBlindSeat: bbSeat,
    });
    this.emitState();
    return true;
  }

  postBlind(seat, amount, label) {
    const hp = this.handPlayers.find(p => p.seat === seat);
    const player = this.seats[seat];
    const pay = Math.min(amount, player.stack);
    player.stack -= pay;
    hp.totalContributed += pay;
    hp.streetContrib += pay;
    hp.lastAction = label;
    if (player.stack === 0) hp.allIn = true;
  }

  nextOccupiedSeat(from, eligible) {
    for (let i = 1; i <= this.maxPlayers; i++) {
      const s = (from + i) % this.maxPlayers;
      if (eligible.includes(s)) return s;
    }
    return from;
  }

  nextInHand(from) {
    // next seat with a live hand player (not folded) — used during betting too
    for (let i = 1; i <= this.maxPlayers; i++) {
      const s = (from + i) % this.maxPlayers;
      const hp = this.handPlayers.find(p => p.seat === s);
      if (hp && !hp.folded) return s;
    }
    return from;
  }

  nextPendingAfter(from) {
    for (let i = 1; i <= this.maxPlayers; i++) {
      const s = (from + i) % this.maxPlayers;
      if (this.pendingActors.has(s)) return s;
    }
    return -1;
  }

  setPendingActors() {
    this.pendingActors = new Set();
    for (const hp of this.handPlayers) {
      if (!hp.folded && !hp.allIn) this.pendingActors.add(hp.seat);
    }
  }

  livePlayers() {
    return this.handPlayers.filter(p => !p.folded);
  }

  // ---- actions ----
  // Returns { ok, error? }
  act(username, action, amount) {
    const seat = this.findSeat(username);
    if (seat < 0) return { ok: false, error: 'Not at this table' };
    if (this.phase === PHASE.IDLE || this.phase === PHASE.HAND_OVER || this.phase === PHASE.SHOWDOWN) {
      return { ok: false, error: 'No hand in progress' };
    }
    if (seat !== this.actionSeat) return { ok: false, error: 'Not your turn' };
    if (!this.pendingActors.has(seat)) return { ok: false, error: 'Nothing to do' };

    const hp = this.handPlayers.find(p => p.seat === seat);
    const player = this.seats[seat];
    if (!hp || hp.folded || hp.allIn) return { ok: false, error: 'Cannot act' };

    switch (action) {
      case 'fold': {
        hp.folded = true;
        hp.lastAction = 'fold';
        this.pendingActors.delete(seat);
        break;
      }
      case 'check': {
        const toCall = this.currentBet - hp.streetContrib;
        if (toCall > 0) return { ok: false, error: 'Cannot check — there is a bet' };
        hp.lastAction = 'check';
        this.pendingActors.delete(seat);
        break;
      }
      case 'call': {
        const toCall = this.currentBet - hp.streetContrib;
        if (toCall <= 0) return { ok: false, error: 'Nothing to call — check instead' };
        const pay = Math.min(toCall, player.stack);
        player.stack -= pay;
        hp.totalContributed += pay;
        hp.streetContrib += pay;
        hp.lastAction = 'call';
        if (player.stack === 0) hp.allIn = true;
        this.pendingActors.delete(seat);
        break;
      }
      case 'bet':
      case 'raise': {
        // amount = raise-to / bet-to for THIS street (same scale as currentBet)
        const toCall = this.currentBet - hp.streetContrib;
        const maxTo = hp.streetContrib + player.stack;
        // BB option: toCall === 0 but currentBet > 0 (already matched the blind) — still a raise
        const isRaiseOverBet = toCall > 0 || (this.currentBet > 0 && action === 'bet');
        let raiseTo;

        if (!isRaiseOverBet) {
          // true bet into an empty street (currentBet === 0)
          if (amount == null || !Number.isFinite(amount)) return { ok: false, error: 'Bet amount required' };
          raiseTo = Math.floor(amount);
          if (raiseTo < this.bigBlind) return { ok: false, error: `Min bet is ${this.bigBlind}` };
          if (raiseTo > maxTo) return { ok: false, error: 'Insufficient stack' };
        } else {
          // raise (includes facing a bet, and BB option via 'bet')
          if (toCall <= 0 && action === 'raise') return { ok: false, error: 'Nothing to raise — use bet' };
          if (amount == null || !Number.isFinite(amount)) return { ok: false, error: 'Raise amount required' };
          raiseTo = Math.floor(amount);
          const minRaiseTo = this.currentBet + this.minRaise;
          // short all-in below min-raise is allowed
          if (raiseTo < minRaiseTo && raiseTo < maxTo) {
            return { ok: false, error: `Min raise to ${minRaiseTo}` };
          }
          if (raiseTo > maxTo) return { ok: false, error: 'Insufficient stack' };
        }

        const pay = raiseTo - hp.streetContrib;
        if (pay <= 0) return { ok: false, error: 'Invalid raise amount' };
        player.stack -= pay;
        hp.totalContributed += pay;
        hp.streetContrib += pay;

        const wasAllIn = player.stack === 0;
        const increase = raiseTo - this.currentBet;
        if (increase > 0) {
          if (increase >= this.minRaise) {
            this.minRaise = increase;
          }
          this.currentBet = raiseTo;
          for (const other of this.handPlayers) {
            if (other.seat !== seat && !other.folded && !other.allIn) {
              this.pendingActors.add(other.seat);
            }
          }
          this.lastAggressor = seat;
        }
        if (wasAllIn) hp.lastAction = 'all_in';
        else if (toCall > 0) hp.lastAction = 'raise';
        else hp.lastAction = 'bet';
        if (wasAllIn) hp.allIn = true;
        this.pendingActors.delete(seat);
        break;
      }
      case 'allin': {
        // Put entire stack in; acts as call, or raise if it exceeds currentBet this street
        const maxTo = hp.streetContrib + player.stack;
        const toCall = this.currentBet - hp.streetContrib;
        if (maxTo > this.currentBet) {
          const increase = maxTo - this.currentBet;
          if (increase >= this.minRaise) this.minRaise = increase;
          this.currentBet = maxTo;
          for (const other of this.handPlayers) {
            if (other.seat !== seat && !other.folded && !other.allIn) {
              this.pendingActors.add(other.seat);
            }
          }
          this.lastAggressor = seat;
          hp.lastAction = 'all_in';
        } else {
          // all-in for less than (or equal to) the bet — call
          hp.lastAction = 'all_in';
        }
        const pay = player.stack;
        player.stack = 0;
        hp.totalContributed += pay;
        hp.streetContrib += pay;
        hp.allIn = true;
        this.pendingActors.delete(seat);
        break;
      }
      default:
        return { ok: false, error: 'Unknown action' };
    }

    // simple human-read for bots: count bets/raises by non-bots
    const seatObj = this.seats[seat];
    if (seatObj && !seatObj.isBot && (action === 'bet' || action === 'raise' || action === 'allin')) {
      this.humanAggression = Math.min(4, this.humanAggression + 1);
    }

    this.emit({ type: 'action', username, action: hp.lastAction, amount: amount ?? null });
    this.afterAction();
    return { ok: true };
  }

  forceFold(seat) {
    // used by disconnect / timeout
    const hp = this.handPlayers.find(p => p.seat === seat);
    if (!hp || hp.folded || hp.allIn) return;
    if (this.phase === PHASE.IDLE || this.phase === PHASE.HAND_OVER) return;
    hp.folded = true;
    hp.lastAction = 'fold';
    this.pendingActors.delete(seat);
    this.emit({ type: 'action', username: hp.username, action: 'fold', amount: null, forced: true });
    this.afterAction();
  }

  afterAction() {
    // Resolve: if only one live player remains → award pot, end hand
    const live = this.livePlayers();
    if (live.length <= 1) {
      this.awardUncontested(live[0]);
      return;
    }
    // Empty pending set means the betting round is complete
    if (this.pendingActors.size === 0) {
      this.advanceStreet();
      return;
    }
    // next actor
    const next = this.nextPendingAfter(this.actionSeat);
    if (next === -1 || !this.pendingActors.has(next)) {
      this.advanceStreet();
      return;
    }
    this.actionSeat = next;
    this.armActionTimer();
    this.emitState();
  }

  awardUncontested(winner) {
    this.clearTimers();
    this.phase = PHASE.HAND_OVER;
    const pot = this.handPlayers.reduce((s, p) => s + p.totalContributed, 0);
    if (winner) {
      const w = this.seats[winner.seat];
      w.stack += pot;
      winner.wonAmount = pot;
      this.emit({
        type: 'hand_result',
        uncontested: true,
        winner: winner.username,
        amount: pot,
        board: this.board.slice(),
        showdown: false,
      });
    } else {
      // shouldn't happen
      this.emit({ type: 'hand_result', uncontested: true, winner: null, amount: 0 });
    }
    this.finishHand();
  }

  advanceStreet() {
    this.clearTimers();
    // everyone matched / folded / all-in
    const live = this.livePlayers();
    if (live.length <= 1) {
      this.awardUncontested(live[0]);
      return;
    }

    const nonAllIn = live.filter(p => !p.allIn);
    if (this.phase === PHASE.PREFLOP) {
      this.phase = PHASE.FLOP;
      this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
    } else if (this.phase === PHASE.FLOP) {
      this.phase = PHASE.TURN;
      this.board.push(this.deck.pop());
    } else if (this.phase === PHASE.TURN) {
      this.phase = PHASE.RIVER;
      this.board.push(this.deck.pop());
    } else if (this.phase === PHASE.RIVER) {
      this.showdown();
      return;
    }

    // Reset betting round
    for (const hp of this.handPlayers) {
      hp.lastAction = null;
      hp.streetContrib = 0;
    }
    this.currentBet = 0;
    this.minRaise = this.bigBlind;

    if (nonAllIn.length <= 1) {
      // no more betting possible — deal remaining streets then showdown
      this.runOutBoard();
      return;
    }

    // First to act: first non-folded, non-all-in after button
    this.setPendingActors();
    let first = this.nextInHand(this.button);
    // skip all-in/folded
    while (first !== this.button && !this.pendingActors.has(first)) {
      first = this.nextInHand(first);
    }
    if (!this.pendingActors.has(first)) {
      this.runOutBoard();
      return;
    }
    this.actionSeat = first;
    this.armActionTimer(); // schedules bot if needed
    this.emit({ type: 'street', street: this.phase, board: this.board.slice() });
    this.emitState();
  }

  runOutBoard() {
    // deal remaining streets with no betting, then showdown
    while (this.phase !== PHASE.RIVER && this.phase !== PHASE.SHOWDOWN) {
      if (this.phase === PHASE.PREFLOP) {
        this.phase = PHASE.FLOP;
        this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
      } else if (this.phase === PHASE.FLOP) {
        this.phase = PHASE.TURN;
        this.board.push(this.deck.pop());
      } else if (this.phase === PHASE.TURN) {
        this.phase = PHASE.RIVER;
        this.board.push(this.deck.pop());
      } else break;
    }
    this.emit({ type: 'street', street: this.phase, board: this.board.slice(), auto: true });
    this.showdown();
  }

  showdown() {
    this.clearTimers();
    this.phase = PHASE.SHOWDOWN;
    const pots = buildPots(this.handPlayers);
    const results = [];

    // Evaluate hands for all non-folded; keep best-5 for UI highlight
    const scores = new Map();
    const bests = new Map();
    for (const hp of this.livePlayers()) {
      const bh = bestHand([...hp.holeCards, ...this.board]);
      scores.set(hp.seat, bh.score);
      const holeN = hp.holeCards.length;
      // which board indices (0..4) are in the best 5?
      const boardUsed = bh.indices
        .filter(i => i >= holeN)
        .map(i => i - holeN);
      bests.set(hp.seat, {
        cards: bh.cards,
        indices: bh.indices,
        boardUsed,
        holeUsed: bh.indices.filter(i => i < holeN).map(i => i), // indices into hole cards
      });
    }

    let totalDistributed = 0;
    for (const pot of pots) {
      const eligible = pot.eligibleSeats
        .map(seat => this.handPlayers.find(p => p.seat === seat))
        .filter(Boolean);
      if (eligible.length === 0) continue;

      let best = -1;
      let winners = [];
      for (const hp of eligible) {
        const sc = scores.get(hp.seat);
        if (sc === undefined) continue; // folded — shouldn't be eligible
        if (sc > best) { best = sc; winners = [hp]; }
        else if (sc === best) winners.push(hp);
      }
      if (winners.length === 0) continue;

      // Split pot — odd chips to first winner left of the button (TDA-style)
      const share = Math.floor(pot.amount / winners.length);
      let remainder = pot.amount - share * winners.length;
      // button last; left of button first
      const ordered = winners.slice().sort((a, b) => {
        const da = (a.seat - this.button + this.maxPlayers) % this.maxPlayers;
        const db = (b.seat - this.button + this.maxPlayers) % this.maxPlayers;
        const ra = da === 0 ? this.maxPlayers : da;
        const rb = db === 0 ? this.maxPlayers : db;
        return ra - rb;
      });
      for (let i = 0; i < ordered.length; i++) {
        let amt = share;
        if (remainder > 0) { amt += 1; remainder -= 1; }
        const w = this.seats[ordered[i].seat];
        w.stack += amt;
        ordered[i].wonAmount += amt;
        totalDistributed += amt;
      }
      results.push({
        potAmount: pot.amount,
        winners: ordered.map(w => ({
          username: w.username,
          amount: share + (ordered.indexOf(w) === 0 ? Math.min(1, pot.amount - share * winners.length) : 0),
          handName: describe(best),
          handScore: best,
          boardUsed: bests.get(w.seat) ? bests.get(w.seat).boardUsed : [],
        })),
      });
    }

    // Fold-to: any leftover chips (shouldn't be) → button's left... just give to first live
    const potTotal = this.handPlayers.reduce((s, p) => s + p.totalContributed, 0);
    const leftover = potTotal - totalDistributed;
    if (leftover > 0 && this.livePlayers().length > 0) {
      const w = this.seats[this.livePlayers()[0].seat];
      w.stack += leftover;
      this.livePlayers()[0].wonAmount += leftover;
    }

    this.emit({
      type: 'hand_result',
      showdown: true,
      board: this.board.slice(),
      pots: results,
      hands: this.livePlayers().map(p => {
        const bh = bests.get(p.seat);
        return {
          username: p.username,
          cards: p.holeCards,
          handName: describe(scores.get(p.seat)),
          handScore: scores.get(p.seat),
          won: p.wonAmount,
          best: bh ? bh.cards : [],
          boardUsed: bh ? bh.boardUsed : [],
          holeUsed: bh ? bh.holeUsed : [],
        };
      }),
    });
    this.finishHand();
  }

  seatDistanceFromButton(seat) {
    return (seat - this.button + this.maxPlayers) % this.maxPlayers;
  }

  finishHand() {
    this.phase = PHASE.HAND_OVER;
    // clear per-hand flags on seats; remove anyone who left mid-hand
    for (let i = 0; i < this.seats.length; i++) {
      const s = this.seats[i];
      if (!s) continue;
      s.inHand = false;
      if (s.leavePending) {
        // stack (incl. any all-in win already credited) returns to account by caller
        this.emit({ type: 'seat_cleared', username: s.username, stack: s.stack, seat: i });
        this.seats[i] = null;
      }
      // broke bots sit out until rebuy at next hand start (don't mint chips here)
    }
    this.handPlayers = [];
    this.emitState();
    // persist hook — index.js listens via onEvent
    this.onEvent({ type: 'hand_complete', table: this });

    // if no humans left, clear bots and let lobby GC the table
    if (this.humanCount() === 0) {
      for (let i = 0; i < this.seats.length; i++) {
        if (this.seats[i] && this.seats[i].isBot) this.seats[i] = null;
      }
      this.emit({ type: 'table_update' });
      this.onEvent({ type: 'empty', table: this });
    }

    if (this.startTimer) clearTimeout(this.startTimer);
    const pauseCfg = Number(process.env.HAND_PAUSE_MS);
    const pause = Number.isFinite(pauseCfg) ? pauseCfg : 250;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      // House money for broke bots ONLY when the table can't deal without them.
      // Never inflate totals when enough stacks are already playable.
      const playable = this.seats.filter(s =>
        s && (s.isBot || s.connected) && !s.sittingOut && s.stack >= this.bigBlind
      );
      if (playable.length < 2) {
        for (const s of this.seats) {
          if (s && s.isBot && s.stack < this.bigBlind * 10) {
            s.stack = this.bigBlind * 100;
          }
        }
      }
      this.maybeStartHand();
    }, pause);
  }

  clearTimers() {
    if (this.actionTimer) {
      clearTimeout(this.actionTimer);
      this.actionTimer = null;
    }
    if (this.botTimer) {
      clearTimeout(this.botTimer);
      this.botTimer = null;
    }
    this.actionDeadline = 0;
  }

  armActionTimer() {
    this.clearTimers();
    this.actionDeadline = Date.now() + this.actionTimeoutMs;
    this.actionTimer = setTimeout(() => {
      // auto-check or auto-fold
      const hp = this.handPlayers.find(p => p.seat === this.actionSeat);
      if (!hp || hp.folded || hp.allIn) return;
      const toCall = this.currentBet - hp.streetContrib;
      if (toCall <= 0) {
        this.act(hp.username, 'check');
      } else {
        this.forceFold(this.actionSeat);
      }
    }, this.actionTimeoutMs);
    this.emitState();
    // Schedule bot here so startHand / afterAction / advanceStreet all cover it.
    this.maybeScheduleBot();
  }

  maybeScheduleBot() {
    if (this.botTimer) {
      clearTimeout(this.botTimer);
      this.botTimer = null;
    }
    const seat = this.actionSeat;
    if (seat < 0 || !this.isBotSeat(seat)) return;
    if (this.phase === PHASE.IDLE || this.phase === PHASE.HAND_OVER || this.phase === PHASE.SHOWDOWN) return;

    // Default: next event-loop turn (instant to a human).
    // BOT_DELAY_MS=N adds artificial think time if you ever want it back.
    const configured = Number(process.env.BOT_DELAY_MS);
    const delay = Number.isFinite(configured) ? configured : 0;
    if (delay <= 0) {
      this.botTimer = setImmediate(() => {
        this.botTimer = null;
        this.runBotAction(seat);
      });
      return;
    }
    this.botTimer = setTimeout(() => {
      this.botTimer = null;
      this.runBotAction(seat);
    }, delay);
  }

  runBotAction(seat) {
    if (this.actionSeat !== seat || !this.isBotSeat(seat)) return;
    const player = this.seats[seat];
    const hp = this.handPlayers.find(p => p.seat === seat);
    if (!player || !hp || hp.folded || hp.allIn) return;

    const toCall = this.currentBet - hp.streetContrib;
    const pot = this.handPlayers.reduce((s, p) => s + p.totalContributed, 0);
    const board = this.board;

    const decision = ai.decide({
      hole: hp.holeCards,
      board,
      phase: this.phase,
      toCall,
      currentBet: this.currentBet,
      minRaise: this.minRaise,
      bigBlind: this.bigBlind,
      pot,
      stack: player.stack,
      contributed: hp.totalContributed,
      personality: player.persona,
      humanAggression: this.humanAggression,
    });

    // validate / sanitize
    let name = decision.name;
    let amount = decision.amount;
    if (name === 'bet' || name === 'raise') {
      if (!Number.isFinite(amount)) name = toCall > 0 ? 'call' : 'check';
      else amount = Math.floor(amount);
    }
    if (name === 'call' && toCall <= 0) name = 'check';
    if (name === 'check' && toCall > 0) name = 'fold';
    if (name === 'fold' && toCall <= 0 && Math.random() < 0.9) name = 'check';

    const r = this.act(player.username, name, amount);
    if (!r.ok) {
      // fallback ladder
      if (toCall <= 0) this.act(player.username, 'check');
      else this.act(player.username, 'fold');
    }
  }

  // serialize for clients
  serialize(forUsername) {
    const mySeat = forUsername != null ? this.findSeat(forUsername) : -1;
    const players = [];
    for (let i = 0; i < this.maxPlayers; i++) {
      const s = this.seats[i];
      if (!s) { players.push(null); continue; }
      const hp = this.handPlayers.find(p => p.seat === i);
      const hole = hp && !hp.folded && (this.phase === PHASE.SHOWDOWN || this.phase === PHASE.HAND_OVER || i === mySeat)
        ? hp.holeCards
        : (hp && i === mySeat ? hp.holeCards : null);
      // reveal hole cards at showdown for non-folded
      let reveal = null;
      if (hp && !hp.folded) {
        if (this.phase === PHASE.SHOWDOWN || this.phase === PHASE.HAND_OVER) reveal = hp.holeCards;
        else if (i === mySeat) reveal = hp.holeCards;
      } else if (hp && i === mySeat) {
        reveal = hp.holeCards; // your cards even if folded (for UI)
      }
      players.push({
        seat: i,
        username: s.username,
        stack: s.stack,
        connected: s.isBot ? true : s.connected,
        sittingOut: s.sittingOut,
        isBot: !!s.isBot,
        persona: s.persona ? s.persona.name : null,
        inHand: !!hp && !hp.folded && this.phase !== PHASE.IDLE && this.phase !== PHASE.HAND_OVER,
        folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false,
        totalContributed: hp ? hp.totalContributed : 0,
        streetContrib: hp ? hp.streetContrib : 0,
        lastAction: hp ? hp.lastAction : null,
        isButton: this.button === i,
        isActing: this.actionSeat === i && this.phase !== PHASE.IDLE && this.phase !== PHASE.HAND_OVER,
        holeCards: reveal,
        wonAmount: hp ? hp.wonAmount : 0,
      });
    }
    return {
      type: 'table_state',
      id: this.id,
      name: this.name,
      maxPlayers: this.maxPlayers,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      phase: this.phase,
      handNumber: this.handNumber,
      button: this.button,
      board: this.board,
      currentBet: this.currentBet,
      minRaise: this.minRaise,
      actionDeadline: this.actionDeadline,
      actionSeat: this.actionSeat,
      mySeat: mySeat,
      players,
      startsIn: this.startTimer ? 'soon' : null,
    };
  }

  emitState() {
    this.emit({ type: 'state_sync' });
  }

  emit(ev) {
    try { this.onEvent(ev); } catch (e) { console.error('onEvent error', e); }
  }
}

module.exports = { PokerTable, PHASE };
