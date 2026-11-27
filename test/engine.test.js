'use strict';
// Poker engine unit tests — run: node test/engine.test.js
const assert = require('assert');
const { evaluate, describe: describeHand, category } = require('../server/poker/evaluator');
const { shuffledDeck } = require('../server/poker/deck');
const { buildPots } = require('../server/poker/pots');
const { PokerTable } = require('../server/poker/table');

let passed = 0, failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`    ${e.message}`);
  }
}

function C(rank, suit) { return { rank, suit }; }

// ---------- evaluator ----------
console.log('\nHand evaluator');

test('Royal flush beats straight flush', () => {
  const royal = evaluate([C(14,0),C(13,0),C(12,0),C(11,0),C(10,0),C(2,1),C(3,2)]);
  const sf = evaluate([C(9,1),C(8,1),C(7,1),C(6,1),C(5,1),C(2,0),C(14,3)]);
  assert.ok(royal > sf, 'royal > sf');
  assert.strictEqual(describeHand(royal), 'Straight Flush');
});

test('Wheel straight (A-2-3-4-5)', () => {
  const w = evaluate([C(14,0),C(2,1),C(3,2),C(4,3),C(5,0),C(9,1),C(13,2)]);
  assert.strictEqual(category(w), 4); // straight
  // wheel loses to 6-high straight
  const s6 = evaluate([C(6,0),C(5,1),C(4,2),C(3,3),C(2,0),C(14,1),C(13,2)]);
  assert.ok(s6 > w, '6-high > wheel');
});

test('Four of a kind', () => {
  const quads = evaluate([C(9,0),C(9,1),C(9,2),C(9,3),C(2,0),C(3,1),C(4,2)]);
  assert.strictEqual(category(quads), 7);
  const quads2 = evaluate([C(10,0),C(10,1),C(10,2),C(10,3),C(2,0),C(3,1),C(4,2)]);
  assert.ok(quads2 > quads);
});

test('Full house', () => {
  const fh = evaluate([C(8,0),C(8,1),C(8,2),C(3,0),C(3,1),C(2,2),C(4,3)]);
  assert.strictEqual(category(fh), 6);
  const better = evaluate([C(8,0),C(8,1),C(8,2),C(4,0),C(4,1),C(2,2),C(3,3)]);
  const worse = evaluate([C(8,0),C(8,1),C(8,2),C(3,0),C(3,1),C(2,2),C(4,3)]);
  assert.ok(better > worse, '88844 > 88833');
  // higher trips beats lower trips with bigger pair
  const higher = evaluate([C(9,0),C(9,1),C(9,2),C(2,0),C(2,1),C(3,2),C(4,3)]);
  assert.ok(higher > better, '99922 > 88844');
});

test('Flush beats straight', () => {
  const fl = evaluate([C(14,2),C(10,2),C(7,2),C(5,2),C(2,2),C(3,0),C(4,1)]);
  const st = evaluate([C(9,0),C(8,1),C(7,2),C(6,3),C(5,0),C(2,1),C(14,2)]);
  assert.ok(fl > st);
  assert.strictEqual(category(fl), 5);
});

test('Two pair vs one pair', () => {
  const tp = evaluate([C(13,0),C(13,1),C(4,0),C(4,1),C(9,2),C(2,3),C(5,0)]);
  const op = evaluate([C(13,0),C(13,1),C(9,0),C(7,1),C(5,2),C(3,3),C(2,0)]);
  assert.ok(tp > op);
  assert.strictEqual(category(tp), 2);
});

test('Best 5 of 7 cards chosen correctly', () => {
  // board has pair of kings, hand has pair of aces → two pair wins over board pair
  const s = evaluate([C(14,0),C(14,1),C(13,0),C(13,1),C(9,2),C(5,3),C(2,0)]);
  assert.strictEqual(category(s), 2); // two pair A+K
  // trips using hole card
  const t = evaluate([C(7,0),C(7,1),C(7,2),C(13,0),C(12,1),C(11,2),C(2,3)]);
  assert.strictEqual(category(t), 3);
});

test('Tie hands get equal scores', () => {
  const a = evaluate([C(14,0),C(13,1),C(12,2),C(11,3),C(10,0),C(2,1),C(3,2)]);
  const b = evaluate([C(14,1),C(13,2),C(12,3),C(11,0),C(10,1),C(5,2),C(6,3)]);
  assert.strictEqual(a, b);
});

// ---------- pots ----------
console.log('\nSide pots');

test('Simple pot no side', () => {
  const pots = buildPots([
    { seat: 0, totalContributed: 100, folded: false },
    { seat: 1, totalContributed: 100, folded: false },
  ]);
  assert.strictEqual(pots.length, 1);
  assert.strictEqual(pots[0].amount, 200);
  assert.deepStrictEqual(pots[0].eligibleSeats.sort(), [0, 1]);
});

test('Side pot with all-in', () => {
  // A all-in 50, B and C have 200 each
  const pots = buildPots([
    { seat: 0, totalContributed: 50, folded: false, allIn: true },
    { seat: 1, totalContributed: 200, folded: false },
    { seat: 2, totalContributed: 200, folded: false },
  ]);
  assert.strictEqual(pots.length, 2);
  assert.strictEqual(pots[0].amount, 150); // 50×3
  assert.deepStrictEqual(pots[0].eligibleSeats.sort(), [0, 1, 2]);
  assert.strictEqual(pots[1].amount, 300); // 150×2
  assert.deepStrictEqual(pots[1].eligibleSeats.sort(), [1, 2]);
});

test('Folded player contributes but not eligible', () => {
  const pots = buildPots([
    { seat: 0, totalContributed: 100, folded: true },
    { seat: 1, totalContributed: 100, folded: false },
    { seat: 2, totalContributed: 100, folded: false },
  ]);
  assert.strictEqual(pots.length, 1);
  assert.strictEqual(pots[0].amount, 300);
  assert.deepStrictEqual(pots[0].eligibleSeats.sort(), [1, 2]);
});

test('Three-way all-in different levels', () => {
  const pots = buildPots([
    { seat: 0, totalContributed: 30, folded: false },
    { seat: 1, totalContributed: 80, folded: false },
    { seat: 2, totalContributed: 200, folded: false },
  ]);
  // 90 main (30×3), side1 100 (50×2 from seats 1,2), side2 120 (120×1 seat 2)
  assert.strictEqual(pots.length, 3);
  assert.strictEqual(pots[0].amount, 90);
  assert.deepStrictEqual(pots[0].eligibleSeats.sort(), [0, 1, 2]);
  assert.strictEqual(pots[1].amount, 100);
  assert.deepStrictEqual(pots[1].eligibleSeats.sort(), [1, 2]);
  assert.strictEqual(pots[2].amount, 120);
  assert.deepStrictEqual(pots[2].eligibleSeats, [2]);
  const sum = pots.reduce((s, p) => s + p.amount, 0);
  assert.strictEqual(sum, 30 + 80 + 200, 'pots sum to total contribution');
});

// ---------- deck ----------
console.log('\nDeck');

test('Shuffled deck has 52 unique cards', () => {
  const d = shuffledDeck();
  assert.strictEqual(d.length, 52);
  const seen = new Set(d.map(c => c.rank + '-' + c.suit));
  assert.strictEqual(seen.size, 52);
});

// ---------- table integration ----------
console.log('\nTable integration');

function makeTable(opts = {}) {
  const events = [];
  const t = new PokerTable({
    id: 't1',
    name: 'Test',
    smallBlind: 10,
    bigBlind: 20,
    maxPlayers: 6,
    actionTimeoutMs: 60000,
    onEvent: (e) => events.push(e),
    ...opts,
  });
  t._events = events;
  return t;
}

test('Two players can start a hand and deal cards', () => {
  const t = makeTable();
  t.sit('alice', 1000);
  t.sit('bob', 1000);
  // bypass timer
  const started = t.startHand();
  assert.strictEqual(started, true);
  assert.strictEqual(t.handPlayers.length, 2);
  for (const hp of t.handPlayers) {
    assert.strictEqual(hp.holeCards.length, 2);
  }
  assert.ok(t.board.length === 0);
  assert.strictEqual(t.phase, 'preflop');
  assert.ok(t.button >= 0);
});

test('Blinds posted heads-up (button is SB)', () => {
  const t = makeTable();
  t.sit('alice', 1000);
  t.sit('bob', 1000);
  t.startHand();
  const sb = t.handPlayers.find(p => p.totalContributed === 10 || p.lastAction === 'small_blind');
  const bb = t.handPlayers.find(p => p.totalContributed === 20 || p.lastAction === 'big_blind');
  assert.ok(sb, 'has SB');
  assert.ok(bb, 'has BB');
  assert.strictEqual(sb.seat, t.button, 'HU button posts SB');
});

test('Fold → uncontested win awards pot', () => {
  const t = makeTable();
  t.sit('alice', 1000);
  t.sit('bob', 1000);
  t.startHand();
  // find who acts first
  const actor = t.actionSeat;
  const actorName = t.seats[actor].username;
  const r = t.act(actorName, 'fold');
  assert.ok(r.ok, r.error);
  assert.strictEqual(t.phase, 'hand_over');
  const total = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  assert.strictEqual(total, 2000, 'chips conserved');
  const result = t._events.find(e => e.type === 'hand_result');
  assert.ok(result && result.uncontested);
});

// auto-play until hand ends; handles auto street advancement
function playOutHand(t, decide) {
  let guard = 0;
  while (t.phase !== 'hand_over' && t.phase !== 'showdown' && guard++ < 500) {
    if (t.actionSeat >= 0 && t.seats[t.actionSeat]) {
      const name = t.seats[t.actionSeat].username;
      const hp = t.handPlayers.find(p => p.seat === t.actionSeat);
      if (!hp || hp.folded || hp.allIn) break;
      const action = decide(t, hp);
      const r = t.act(name, action.name, action.amount);
      if (!r.ok) {
        const toCall = t.currentBet - hp.totalContributed;
        const fallback = toCall > 0 ? 'fold' : 'check';
        const r2 = t.act(name, fallback);
        if (!r2.ok) break;
      }
    } else {
      // no actor: either between streets (should auto) or all-in run-out
      if (t.phase === 'showdown') break;
      // if stuck with no actionSeat and not over, nudge
      if (t.phase === 'preflop' || t.phase === 'flop' || t.phase === 'turn' || t.phase === 'river') {
        // all remaining all-in or matched
        if (t.pendingActors.size === 0) t.advanceStreet();
        else break;
      } else break;
    }
  }
  if (t.phase === 'showdown') t.showdown();
}

test('Check/call through to showdown, chips conserved', () => {
  const t = makeTable();
  t.sit('alice', 1000);
  t.sit('bob', 1000);
  t.startHand();
  playOutHand(t, (t, hp) => {
    const toCall = t.currentBet - hp.totalContributed;
    return { name: toCall > 0 ? 'call' : 'check' };
  });
  assert.strictEqual(t.phase, 'hand_over', 'hand completed, phase=' + t.phase);
  const total = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  assert.strictEqual(total, 2000, 'chips conserved after showdown, got ' + total);
  const result = t._events.find(e => e.type === 'hand_result');
  assert.ok(result, 'has result');
  assert.ok(result.showdown, 'was showdown');
});

test('Raise and re-raise flow works', () => {
  const t = makeTable();
  t.sit('alice', 5000);
  t.sit('bob', 5000);
  t.startHand();
  const first = t.actionSeat;
  const name = t.seats[first].username;
  // raise to 60
  let r = t.act(name, 'raise', 60);
  assert.ok(r.ok, r.error);
  assert.strictEqual(t.currentBet, 60);
  const second = t.actionSeat;
  assert.notStrictEqual(second, first);
  const name2 = t.seats[second].username;
  // re-raise to 140
  r = t.act(name2, 'raise', 140);
  assert.ok(r.ok, r.error);
  assert.strictEqual(t.currentBet, 140);
  assert.strictEqual(t.minRaise, 80);
  // chips conserved
  const inPot = t.handPlayers.reduce((s, p) => s + p.totalContributed, 0);
  const onTable = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  assert.strictEqual(inPot + onTable, 10000);
});

test('All-in with side pot resolves and conserves chips', () => {
  const t = makeTable({ maxPlayers: 3 });
  t.sit('short', 100);
  t.sit('mid', 500);
  t.sit('deep', 2000);
  t.startHand();

  playOutHand(t, (t, hp, ) => {
    const name = hp.username;
    const toCall = t.currentBet - hp.totalContributed;
    if (name === 'short') return { name: 'allin' };
    if (toCall > 0) {
      // call if cheap relative to stack, else fold (mid/deep)
      return { name: 'call' };
    }
    return { name: 'check' };
  });
  assert.strictEqual(t.phase, 'hand_over', 'completed, phase=' + t.phase);
  const total = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  assert.strictEqual(total, 100 + 500 + 2000, 'all chips on table or awarded: ' + total);
});

test('Min-raise enforcement', () => {
  const t = makeTable();
  t.sit('alice', 5000);
  t.sit('bob', 5000);
  t.startHand();
  const name = t.seats[t.actionSeat].username;
  let r = t.act(name, 'raise', 30); // current bet 20, min raise to 40
  assert.ok(!r.ok, 'should reject raise to 30');
  r = t.act(name, 'raise', 40);
  assert.ok(r.ok, r.error);
});

test('Cannot act out of turn', () => {
  const t = makeTable();
  t.sit('alice', 1000);
  t.sit('bob', 1000);
  t.startHand();
  const notMe = (t.actionSeat + 1) % 6;
  const name = t.seats[notMe] ? t.seats[notMe].username : null;
  if (name) {
    const r = t.act(name, 'fold');
    assert.ok(!r.ok);
  }
});

test('Six max seats enforced', () => {
  const t = makeTable();
  for (let i = 0; i < 6; i++) assert.ok(t.sit('p' + i, 1000).ok);
  const r = t.sit('p7', 1000);
  assert.ok(!r.ok);
});

// run a full random game to stress chips conservation
test('Random 50-hand match conserves chips', () => {
  const t = makeTable();
  const names = ['a', 'b', 'c', 'd'];
  for (const n of names) t.sit(n, 10000);
  const total0 = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);

  for (let h = 0; h < 50; h++) {
    if (!t.canStartHand()) break;
    t.startHand();
    playOutHand(t, (t, hp) => {
      const toCall = t.currentBet - hp.totalContributed;
      const roll = Math.random();
      if (roll < 0.15 && toCall > 0) return { name: 'fold' };
      if (roll < 0.3 && toCall <= 0) return { name: 'check' };
      if (roll < 0.5) return { name: 'call' };
      if (roll < 0.7 && toCall <= 0) return { name: 'bet', amount: t.bigBlind * (1 + Math.floor(Math.random() * 3)) };
      if (roll < 0.9 && toCall > 0) {
        return { name: 'raise', amount: t.currentBet + t.minRaise + Math.floor(Math.random() * 100) };
      }
      return { name: 'allin' };
    });
    if (t.phase !== 'hand_over') break;
    // clear start timer so next hand can begin immediately
    if (t.startTimer) { clearTimeout(t.startTimer); t.startTimer = null; }
  }
  const total = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  assert.strictEqual(total, total0, `chips ${total} vs ${total0}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
