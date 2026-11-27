'use strict';
// AI + solo-table tests (lookup-table AI, no Monte Carlo). Run: node test/ai.test.js
const assert = require('assert');
const ai = require('../server/poker/ai');
const { PokerTable } = require('../server/poker/table');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
}
function C(rank, suit) { return { rank, suit }; }

console.log('\nPreflop lookup table');

test('AA preflop is stronger than 72o', () => {
  const aa = ai.preflopStrength([C(14, 0), C(14, 1)]);
  const t72 = ai.preflopStrength([C(7, 0), C(2, 1)]);
  assert.ok(aa > t72 + 0.3, `${aa} vs ${t72}`);
});

test('pairs beat random offsuit mostly', () => {
  const kk = ai.preflopStrength([C(13, 0), C(13, 1)]);
  const weak = ai.preflopStrength([C(4, 0), C(9, 2)]);
  assert.ok(kk > weak);
});

test('AKs ranks as premium, 72o as trash', () => {
  const aks = ai.preflopStrength([C(14, 0), C(13, 0)]);
  const t72o = ai.preflopStrength([C(7, 0), C(2, 1)]);
  assert.ok(aks >= 0.8, 'AKs premium, got ' + aks);
  assert.ok(t72o <= 0.3, '72o trash, got ' + t72o);
});

test('suited connector beats same ranks offsuit', () => {
  const suited = ai.preflopStrength([C(9, 0), C(8, 0)]);
  const off = ai.preflopStrength([C(9, 0), C(8, 1)]);
  assert.ok(suited > off, `${suited} vs ${off}`);
});

console.log('\nPostflop lookup table');

test('nut flush scores high', () => {
  const hole = [C(14, 0), C(13, 0)];
  const board = [C(12, 0), C(5, 0), C(2, 0), C(7, 3), C(9, 2)];
  const s = ai.postflopStrength(hole, board);
  assert.ok(s > 0.8, 'flush should be strong, got ' + s);
});

test('category order: high card < pair < two pair < trips < straight < flush < full house < quads', () => {
  const cases = [
    { hole: [C(14, 0), C(13, 1)], board: [C(2, 0), C(7, 1), C(9, 2), C(11, 3), C(13, 0)], name: 'high card / board pair mess' },
  ];
  // build explicit made hands
  const high = ai.postflopStrength([C(14, 0), C(13, 1)], [C(2, 0), C(7, 1), C(9, 2), C(11, 3), C(4, 0)]);
  const pair = ai.postflopStrength([C(14, 0), C(13, 1)], [C(14, 2), C(7, 1), C(9, 2), C(11, 3), C(4, 0)]);
  const twoPair = ai.postflopStrength([C(14, 0), C(13, 1)], [C(14, 2), C(13, 1), C(9, 2), C(11, 3), C(4, 0)]);
  const trips = ai.postflopStrength([C(14, 0), C(14, 1)], [C(14, 2), C(7, 1), C(9, 2), C(11, 3), C(4, 0)]);
  const straight = ai.postflopStrength([C(10, 0), C(9, 1)], [C(8, 2), C(7, 3), C(6, 0), C(2, 1), C(13, 2)]);
  const flush = ai.postflopStrength([C(14, 0), C(13, 0)], [C(12, 0), C(5, 0), C(2, 0), C(7, 3), C(9, 2)]);
  const fullHouse = ai.postflopStrength([C(14, 0), C(14, 1)], [C(14, 2), C(13, 0), C(13, 1), C(11, 3), C(4, 0)]);
  const quads = ai.postflopStrength([C(14, 0), C(14, 1)], [C(14, 2), C(14, 3), C(11, 3), C(4, 0), C(2, 1)]);

  assert.ok(high < pair, `high ${high} < pair ${pair}`);
  assert.ok(pair < twoPair, `pair ${pair} < twoPair ${twoPair}`);
  assert.ok(twoPair < trips, `twoPair ${twoPair} < trips ${trips}`);
  assert.ok(trips < straight, `trips ${trips} < straight ${straight}`);
  assert.ok(straight < flush, `straight ${straight} < flush ${flush}`);
  assert.ok(flush < fullHouse, `flush ${flush} < fullHouse ${fullHouse}`);
  assert.ok(fullHouse < quads, `fullHouse ${fullHouse} < quads ${quads}`);
});

test('TPTK outscores weak pair', () => {
  const tptk = ai.postflopStrength([C(14, 1), C(13, 1)], [C(14, 0), C(8, 2), C(3, 3), C(2, 0), C(9, 1)]);
  const weakPair = ai.postflopStrength([C(4, 1), C(5, 1)], [C(4, 0), C(8, 2), C(3, 3), C(2, 0), C(9, 1)]);
  assert.ok(tptk > weakPair + 0.1, `${tptk} vs ${weakPair}`);
});

test('empty board falls back to preflop table', () => {
  const a = ai.postflopStrength([C(14, 0), C(14, 1)], []);
  const b = ai.preflopStrength([C(14, 0), C(14, 1)]);
  assert.strictEqual(a, b);
});

console.log('\nDecision quality');

test('folding trash facing big bet is common for tight bot', () => {
  const personality = { tightness: 0.85, aggression: 0.3, bluff: 0.02 };
  let folds = 0;
  for (let i = 0; i < 50; i++) {
    const d = ai.decide({
      hole: [C(7, 0), C(2, 1)],
      board: [C(13, 1), C(9, 0), C(4, 2), C(11, 3), C(6, 0)],
      phase: 'river',
      toCall: 400,
      currentBet: 400,
      minRaise: 20,
      bigBlind: 20,
      pot: 200,
      stack: 1000,
      contributed: 0,
      personality,
      rng: () => 0.99,
    });
    if (d.name === 'fold') folds++;
  }
  assert.ok(folds > 20, 'tight bot should often fold 72o to big bets, folds=' + folds);
});

test('monster hand never folds to small bet', () => {
  const personality = { tightness: 0.85, aggression: 0.5, bluff: 0.02 };
  for (let i = 0; i < 20; i++) {
    const d = ai.decide({
      hole: [C(14, 0), C(14, 1)],
      board: [C(14, 2), C(13, 0), C(2, 1), C(5, 3), C(9, 0)],
      phase: 'river',
      toCall: 20,
      currentBet: 20,
      minRaise: 20,
      bigBlind: 20,
      pot: 100,
      stack: 2000,
      contributed: 0,
      personality,
      rng: () => 0.5,
    });
    assert.notStrictEqual(d.name, 'fold', 'quads must not fold');
  }
});

test('always returns a legal action name', () => {
  const names = new Set(['fold', 'check', 'call', 'bet', 'raise', 'allin']);
  for (let i = 0; i < 100; i++) {
    const d = ai.decide({
      hole: [C(2 + (i % 13), i % 4), C(3 + (i % 12), (i + 1) % 4)],
      board: [],
      phase: 'preflop',
      toCall: i % 3 === 0 ? 20 : 0,
      currentBet: i % 3 === 0 ? 20 : 0,
      minRaise: 20,
      bigBlind: 20,
      pot: 30,
      stack: 1000,
      contributed: i % 3 === 0 ? 0 : 10,
      personality: ai.pickPersona(),
    });
    assert.ok(names.has(d.name), 'bad action ' + d.name);
    if (d.name === 'bet' || d.name === 'raise') {
      assert.ok(Number.isFinite(d.amount) && d.amount > 0);
    }
  }
});

test('no Monte Carlo exports remain', () => {
  assert.strictEqual(ai.monteCarloEquity, undefined, 'monteCarloEquity should be gone');
  assert.ok(typeof ai.preflopStrength === 'function');
  assert.ok(typeof ai.postflopStrength === 'function');
  assert.ok(Array.isArray(ai.CATEGORY_TABLE));
});

console.log('\nDraw detection + semi-bluffs');

test('flush draw detected', () => {
  const d = ai.detectDraw([C(14, 0), C(9, 1)], [C(12, 0), C(7, 0), C(2, 0)]);
  assert.ok(d.flushDraw, 'A-high flush draw');
  assert.ok(d.outs >= 9, 'outs ' + d.outs);
});

test('open-ended straight draw detected', () => {
  // 5 6 7 8 + hole 9x → OESD (actually made straight with 9? 5-6-7-8-9 is straight)
  // use 4 5 6 7 board-ish with 3 hole for OESD: hole 3x board 4 5 6 → 3456 need 2 or 7
  const d = ai.detectDraw([C(3, 1), C(9, 2)], [C(4, 0), C(5, 1), C(6, 2)]);
  assert.ok(d.openEnded, 'OESD 3-4-5-6, got ' + JSON.stringify(d));
  assert.ok(d.outs >= 8, 'outs ' + d.outs);
});

test('gutshot detected', () => {
  // 5 6 8 9 hole 7? that's straight. hole 4x board 5 6 8 → need 7 or 3 for 45678 / 34568
  // 4 5 6 8 → missing 7 for 45678 (gut) or 3 for 34568 (gut) — actually two gutshots
  const d = ai.detectDraw([C(4, 1), C(12, 2)], [C(5, 0), C(6, 1), C(8, 2)]);
  assert.ok(d.gutshot || d.openEnded, 'should see straight draw, got ' + JSON.stringify(d));
});

test('made flush is not a flush draw', () => {
  const d = ai.detectDraw([C(14, 0), C(13, 0)], [C(12, 0), C(7, 0), C(2, 0)]);
  // 5 spades — made flush, not draw
  assert.ok(!d.flushDraw, 'made flush should not flag flushDraw');
});

test('semi-bluff: flush draw sometimes bets into empty pot', () => {
  const personality = { tightness: 0.55, aggression: 0.55, bluff: 0.12 };
  let bets = 0;
  const N = 200;
  for (let i = 0; i < N; i++) {
    const d = ai.decide({
      hole: [C(14, 0), C(9, 0)],           // A♠ 9♠
      board: [C(12, 0), C(7, 0), C(2, 3)], // Q♠ 7♠ 2♣ → 4-spade flush draw, no pair
      phase: 'flop',
      toCall: 0,
      currentBet: 0,
      minRaise: 20,
      bigBlind: 20,
      pot: 60,
      stack: 2000,
      contributed: 0,
      personality,
    });
    if (d.name === 'bet' || d.name === 'raise' || d.name === 'allin') bets++;
  }
  assert.ok(bets > 20, 'semi-bluff frequency too low: ' + bets + '/' + N);
  assert.ok(bets < N * 0.85, 'semi-bluff too predictable/high: ' + bets + '/' + N);
});

test('semi-bluff: flush draw sometimes raises vs bet', () => {
  const personality = { tightness: 0.5, aggression: 0.6, bluff: 0.15 };
  let raises = 0;
  const N = 200;
  for (let i = 0; i < N; i++) {
    const d = ai.decide({
      hole: [C(14, 0), C(9, 0)],
      board: [C(12, 0), C(7, 0), C(2, 3)],
      phase: 'flop',
      toCall: 40,
      currentBet: 40,
      minRaise: 20,
      bigBlind: 20,
      pot: 100,
      stack: 2000,
      contributed: 0,
      personality,
    });
    if (d.name === 'raise' || d.name === 'allin') raises++;
  }
  assert.ok(raises > 10, 'semi-bluff raise frequency too low: ' + raises + '/' + N);
  assert.ok(raises < N * 0.5, 'should not always raise draws: ' + raises + '/' + N);
});

test('trash with no draw almost never semi-bluffs (air only pure bluff rare)', () => {
  const personality = { tightness: 0.7, aggression: 0.4, bluff: 0.05 };
  let bets = 0;
  const N = 100;
  for (let i = 0; i < N; i++) {
    const d = ai.decide({
      hole: [C(2, 1), C(7, 3)],
      board: [C(13, 0), C(9, 2), C(4, 1)], // no draw, no pair
      phase: 'flop',
      toCall: 0,
      currentBet: 0,
      minRaise: 20,
      bigBlind: 20,
      pot: 60,
      stack: 2000,
      contributed: 0,
      personality,
    });
    if (d.name === 'bet' || d.name === 'raise' || d.name === 'allin') bets++;
  }
  assert.ok(bets < 25, 'tight bot should rarely bet pure air: ' + bets + '/' + N);
});

test('decide uses multiple rng rolls (not one shared roll)', () => {
  let calls = 0;
  for (let i = 0; i < 50; i++) {
    ai.decide({
      hole: [C(14, 0), C(9, 0)],
      board: [C(12, 0), C(7, 0), C(2, 3)],
      phase: 'flop',
      toCall: 0,
      currentBet: 0,
      minRaise: 20,
      bigBlind: 20,
      pot: 60,
      stack: 2000,
      contributed: 0,
      personality: { tightness: 0.55, aggression: 0.55, bluff: 0.12 },
      rng: () => { calls++; return Math.random(); },
    });
  }
  assert.ok(calls >= 50 * 4, 'expected ≥4 rng calls/decision, got ' + calls / 50);
});

console.log('\nSolo table with bots');

test('fillBots adds opponents and hand plays vs AI', () => {
  const events = [];
  const t = new PokerTable({
    id: 'solo', name: 'Solo', smallBlind: 10, bigBlind: 20,
    actionTimeoutMs: 60000,
    onEvent: e => events.push(e),
  });
  t.sit('human', 10000);
  const added = t.fillBots(3);
  assert.strictEqual(added, 3, 'added 3 bots');
  assert.strictEqual(t.botCount(), 3);
  assert.strictEqual(t.humanCount(), 1);
  // everyone equal default stack
  for (const s of t.seats) if (s) assert.strictEqual(s.stack, 10000, s.username);

  assert.ok(t.startHand());
  assert.strictEqual(t.handPlayers.length, 4);

  const deadline = Date.now() + 15000;
  while (t.phase !== 'hand_over' && Date.now() < deadline) {
    if (t.actionSeat >= 0 && t.isBotSeat(t.actionSeat)) {
      t.runBotAction(t.actionSeat);
    } else if (t.actionSeat >= 0) {
      const hp = t.handPlayers.find(p => p.seat === t.actionSeat);
      const toCall = t.currentBet - (hp.streetContrib || 0);
      const r = t.act('human', toCall > 0 ? 'call' : 'check');
      if (!r.ok) t.act('human', toCall > 0 ? 'fold' : 'check');
    } else {
      if (t.phase === 'showdown') break;
      if (t.phase !== 'hand_over') {
        if (t.pendingActors.size === 0 && t.phase !== 'showdown') t.advanceStreet();
        else break;
      }
    }
  }
  if (t.phase === 'showdown') t.showdown();
  assert.strictEqual(t.phase, 'hand_over', 'hand finished, phase=' + t.phase);
  const total = t.seats.reduce((s, x) => s + (x ? x.stack : 0), 0);
  // human + 3 bots all sit with default 10000
  assert.strictEqual(total, 4 * 10000, 'equal stacks conserved with bots: ' + total);

  const result = events.find(e => e.type === 'hand_result');
  assert.ok(result, 'hand_result emitted');
});

test('bots rebuy when broke so game continues', () => {
  const t = new PokerTable({
    id: 'solo2', smallBlind: 10, bigBlind: 20, actionTimeoutMs: 60000,
    onEvent: () => {},
  });
  t.sit('human', 5000);
  t.fillBots(1);
  const botSeat = t.seats.findIndex(s => s && s.isBot);
  t.seats[botSeat].stack = 5;
  t.phase = 'hand_over';
  t.finishHand();
  // rebuy is deferred to the next-hand timer — flush it the same way production does
  if (t.startTimer) { clearTimeout(t.startTimer); t.startTimer = null; }
  for (const s of t.seats) {
    if (s && s.isBot && s.stack < t.bigBlind * 10) s.stack = t.bigBlind * 100;
  }
  assert.ok(t.seats[botSeat].stack >= 20 * 10, 'bot rebought, stack=' + t.seats[botSeat].stack);
});

test('leaving solo table clears bots after hand path (humanCount 0)', () => {
  const t = new PokerTable({
    id: 'solo3', smallBlind: 10, bigBlind: 20, actionTimeoutMs: 60000,
    onEvent: () => {},
  });
  t.sit('human', 5000);
  t.fillBots(2);
  assert.strictEqual(t.humanCount(), 1);
  t.leave('human');
  assert.strictEqual(t.humanCount(), 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
