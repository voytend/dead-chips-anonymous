'use strict';
// Simple-but-decent poker AI — lookup tables only, no Monte Carlo.
//  1) Preflop: Sklansky-style starting-hand groups → 0..1
//  2) Postflop: made-hand category lookup + kicker refinement → 0..1
//  3) Decide: strength vs pot odds + personality thresholds
// O(1) on every decision — ideal for a small VPS.

const { evaluate, category } = require('./evaluator');

// ---------------------------------------------------------------------------
// Preflop lookup — Sklansky–Maher inspired groups 1..8
// ---------------------------------------------------------------------------

function pairGroup(rank) {
  if (rank >= 13) return 1; // AA, KK
  if (rank >= 11) return 2; // QQ, JJ
  if (rank >= 10) return 3; // TT
  if (rank >= 9) return 4;  // 99
  if (rank >= 7) return 5;  // 88, 77
  if (rank >= 6) return 6;  // 66
  if (rank >= 4) return 7;  // 55, 44
  return 8;                 // 33, 22
}

function nonpairGroup(hi, lo, suited) {
  const gap = hi - lo;
  if (hi === 14 && lo === 13) return suited ? 2 : 3; // AK
  if (hi === 14 && lo === 12) return suited ? 3 : 4; // AQ
  if (hi === 14 && lo === 11) return suited ? 4 : 5; // AJ
  if (hi === 14 && lo === 10) return suited ? 4 : 6; // AT
  if (hi === 13 && lo === 12) return suited ? 3 : 4; // KQ
  if (hi === 13 && lo === 11) return suited ? 4 : 5; // KJ
  if (hi === 12 && lo === 11) return suited ? 4 : 5; // QJ
  if (hi === 12 && lo === 10) return suited ? 5 : 6; // QT
  if (hi === 11 && lo === 10) return suited ? 5 : 6; // JT
  if (hi >= 10 && lo >= 8) {
    if (gap <= 2) return suited ? 5 : 6;
    return suited ? 6 : 7;
  }
  if (hi >= 9 && lo >= 7 && gap <= 3) return suited ? 6 : 7;
  if (suited) {
    if (hi === 14 && lo >= 2 && lo <= 5) return 7; // A2s–A5s
    if (gap <= 1 && hi >= 7) return 6;
    if (gap <= 2 && hi >= 8) return 7;
    if (hi >= 8) return 7;
    return 8;
  }
  if (gap <= 1 && hi >= 9) return 7;
  return 8;
}

// group → strength 0..1
const GROUP_STRENGTH = [0, 0.95, 0.85, 0.74, 0.64, 0.54, 0.44, 0.34, 0.2];

function preflopStrength(hole) {
  let a = hole[0], b = hole[1];
  if (a.rank < b.rank || (a.rank === b.rank && a.suit < b.suit)) {
    [a, b] = [b, a];
  }
  if (a.rank === b.rank) return GROUP_STRENGTH[pairGroup(a.rank)];
  return GROUP_STRENGTH[nonpairGroup(a.rank, b.rank, a.suit === b.suit)];
}

// ---------------------------------------------------------------------------
// Postflop lookup — made-hand category (0=high card … 8=straight flush)
// Base strength per category; refine with top-card / kicker from the score.
// ---------------------------------------------------------------------------

// category → [base, span] : strength = base + (kickerNorm * span)
// kickerNorm ∈ [0,1] from the evaluator's packed tiebreakers
const CATEGORY_TABLE = [
  // high card — very weak once board is out
  { base: 0.18, span: 0.14 }, // 0 high card
  { base: 0.38, span: 0.14 }, // 1 pair
  { base: 0.58, span: 0.10 }, // 2 two pair
  { base: 0.72, span: 0.08 }, // 3 trips
  { base: 0.80, span: 0.06 }, // 4 straight
  { base: 0.86, span: 0.05 }, // 5 flush
  { base: 0.91, span: 0.04 }, // 6 full house
  { base: 0.96, span: 0.02 }, // 7 quads
  { base: 0.99, span: 0.01 }, // 8 straight flush
];

// Extract a 0..1 kicker signal from the packed score's low bits (post-category).
function kickerNorm(score, cat) {
  // pack() stores cat in the high part; each of 5 tiebreakers is 4 bits.
  // score = cat*16^5 + tb0*16^4 + … + tb4
  let rest = score - cat * Math.pow(16, 5);
  // top tiebreaker (tb0) dominates; normalize rank 2..14 → 0..1
  const tb0 = Math.floor(rest / Math.pow(16, 4));
  return Math.max(0, Math.min(1, (tb0 - 2) / 12));
}

/**
 * Postflop strength 0..1 from lookup tables (no simulation).
 * board: 3..5 community cards. If board empty → preflop table.
 */
function postflopStrength(hole, board) {
  if (!board || board.length === 0) return preflopStrength(hole);
  const score = evaluate([...hole, ...board]);
  const cat = category(score);
  const { base, span } = CATEGORY_TABLE[cat];
  return Math.min(1, base + kickerNorm(score, cat) * span);
}

// ---------------------------------------------------------------------------
// Draw detection (for semi-bluffs) — O(board), no simulation
// ---------------------------------------------------------------------------

/**
 * Returns { flushDraw, openEnded, gutshot, outs } for hole+board (3..5 cards).
 * Only meaningful on flop/turn when we don't already have a made strong hand.
 */
function detectDraw(hole, board) {
  const result = { flushDraw: false, openEnded: false, gutshot: false, outs: 0 };
  if (!board || board.length < 3 || board.length >= 5) return result;

  const all = [...hole, ...board];

  // flush draw: exactly 4 of one suit among all 7 (or 4 among hole+board before river)
  const suitCount = [0, 0, 0, 0];
  for (const c of all) suitCount[c.suit]++;
  result.flushDraw = suitCount.some(n => n === 4);

  // straight draws using unique ranks (A low for wheel)
  const ranks = new Set(all.map(c => c.rank));
  if (ranks.has(14)) ranks.add(1); // wheel
  const sorted = [...ranks].sort((a, b) => a - b);

  // open-ended: 4 consecutive with room on at least one end (and not also a made straight)
  // gutshot: exactly one missing rank inside a 5-window
  const hasStraight = (() => {
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === sorted[i - 1] + 1) {
        run++;
        if (run >= 5) return true;
      } else if (sorted[i] !== sorted[i - 1]) run = 1;
    }
    return false;
  })();

  if (!hasStraight) {
    // check all 5-card windows for missing ranks
    let open = false;
    let gut = false;
    // windows from low 1..10 (A high uses 10-J-Q-K-A)
    for (let start = 1; start <= 10; start++) {
      const window = [start, start + 1, start + 2, start + 3, start + 4];
      const present = window.filter(r => ranks.has(r));
      if (present.length === 4) {
        const missing = window.find(r => !ranks.has(r));
        // open-ended if missing is an end of the window (and not the wheel special-case Ace low only)
        if (missing === window[0] || missing === window[4]) {
          // wheel A-2-3-4-x: missing 5 with A low is open-ended-ish; missing A (1) is not open if it's the low end only when we don't have A high path
          if (missing === window[0] && window[0] === 1 && ranks.has(14)) {
            // A is high too — still count as open if 5 missing on top: A-2-3-4 + 5
            open = true;
          } else if (missing === window[4] || (missing === window[0] && window[0] !== 1)) {
            open = true;
          } else if (missing === window[0] && window[0] === 1) {
            // missing Ace low only — not open-ended (wheel needs A)
            gut = true;
          }
        } else {
          gut = true;
        }
      }
    }
    result.openEnded = open;
    result.gutshot = gut;
  }

  // rough outs (not counting blocked cards precisely)
  let outs = 0;
  if (result.flushDraw) outs += 9;
  if (result.openEnded) outs += 8;
  else if (result.gutshot) outs += 4;
  // if both flush and straight draw, don't double-count perfectly — still fine for bot
  result.outs = outs;
  return result;
}

// ---------------------------------------------------------------------------
// Decision — strength vs pot odds + personality
// ---------------------------------------------------------------------------

function potOdds(toCall, pot) {
  if (toCall <= 0) return 1;
  return toCall / (pot + toCall);
}

/**
 * ctx: {
 *   hole, board, phase, toCall, currentBet, minRaise, bigBlind,
 *   pot, stack, contributed, personality, rng,
 *   humanAggression?: number  // bets+raises by humans this hand (simple read)
 * }
 */
function decide(ctx) {
  const {
    hole, board, phase, toCall, currentBet, minRaise, bigBlind,
    pot, stack, contributed, personality, rng = Math.random,
    humanAggression = 0,
  } = ctx;

  const tight = personality?.tightness ?? 0.55;
  const aggr = personality?.aggression ?? 0.5;
  const bluff = personality?.bluff ?? 0.12;

  const madeStrength = (phase === 'preflop' || !board || board.length === 0)
    ? preflopStrength(hole)
    : postflopStrength(hole, board);

  // independent rolls — one decision shouldn't lock all the others
  const rNoise = rng();
  const rBluff = rng();
  const rSemi = rng();
  const rValue = rng();
  const rSize = rng();

  // light noise so bots aren't identical clones
  const noisy = Math.max(0, Math.min(1, madeStrength + (rNoise - 0.5) * 0.08));

  // draws → semi-bluff candidates (flop/turn only)
  const draw = detectDraw(hole, board);
  const isDrawy = draw.flushDraw || draw.openEnded || (draw.gutshot && draw.outs >= 4);
  const semiBluffRoll = 0.08 + bluff * 0.35 + aggr * 0.12;
  const wantSemiBluff = isDrawy && madeStrength < 0.55 && rSemi < semiBluffRoll;

  // Extremely simple read: if this human has been betting/raising a lot this hand,
  // demand a bit more strength to call their bets (tighten up).
  const humanAggro = Math.max(0, Math.min(4, humanAggression));
  const vsAggroTighten = humanAggro * 0.04; // up to +0.16 when aggro=4

  // --- facing a bet ---
  if (toCall > 0) {
    const odds = potOdds(toCall, pot);
    const callThreshold = odds + (1 - tight) * 0.08 + vsAggroTighten;
    const raiseThreshold = 0.68 + tight * 0.12 - (humanAggro >= 2 ? 0.04 : 0); // slightly more likely to push back vs aggro human
    const canRaise = stack > toCall + minRaise;

    if (canRaise && rBluff < bluff * 0.45 && stack > toCall * 2 && madeStrength < 0.45) {
      const raiseTo = currentBet + Math.max(minRaise, Math.floor(pot * 0.55));
      return { name: 'raise', amount: Math.min(contributed + stack, raiseTo) };
    }

    if (canRaise && wantSemiBluff && stack > toCall + minRaise) {
      const raiseTo = currentBet + Math.max(minRaise, Math.floor(pot * (0.5 + rSize * 0.3)));
      return { name: 'raise', amount: Math.min(contributed + stack, raiseTo) };
    }

    if (noisy >= raiseThreshold && canRaise && rValue < aggr + 0.25) {
      const raiseTo = currentBet + Math.max(minRaise, Math.floor(pot * (0.5 + aggr * 0.5)));
      return { name: 'raise', amount: Math.min(contributed + stack, raiseTo) };
    }

    if (noisy > 0.82 && stack <= toCall * 3) return { name: 'allin' };

    const drawCall = isDrawy && odds < 0.35 && (draw.flushDraw || draw.openEnded) && toCall <= stack;
    if (noisy >= callThreshold || drawCall || (pot >= toCall * 5 && noisy > odds * 0.85)) {
      if (toCall <= stack) return { name: 'call' };
      return { name: 'allin' };
    }
    if (toCall <= bigBlind && noisy > 0.35 && toCall <= stack && humanAggro < 3) return { name: 'call' };

    return { name: 'fold' };
  }

  // --- no bet to face: check or bet ---
  const betThreshold = 0.52 + tight * 0.18;
  const wantBet = noisy >= betThreshold || rBluff < bluff * 0.5 || wantSemiBluff;

  if (wantBet && stack > bigBlind) {
    if (noisy > 0.88 && rValue < aggr * 0.25) return { name: 'allin' };
    const size = wantSemiBluff && noisy < 0.55
      ? Math.max(bigBlind, Math.floor(pot * (0.5 + rSize * 0.25)))
      : Math.max(bigBlind, Math.floor(pot * (0.33 + aggr * 0.4)) || bigBlind);
    const amount = Math.min(contributed + stack, size);
    if (amount > currentBet) {
      return amount >= contributed + stack ? { name: 'allin' } : { name: 'bet', amount };
    }
  }

  return { name: 'check' };
}

/**
 * Rough win chance vs one random hand (lookup + outs only — not a simulation).
 * Returns 0..1. For learning UI only; approximate.
 */
function estimateWinPct(hole, board) {
  if (!hole || hole.length < 2) return 0;
  if (!board || board.length === 0) {
    return preflopStrength(hole);
  }
  const made = postflopStrength(hole, board);
  const draw = detectDraw(hole, board);
  const cardsLeft = 5 - board.length;

  // Blend made-hand strength with chance to improve (outs).
  let improve = 0;
  if (cardsLeft > 0 && draw.outs > 0) {
    // P(at least one out lands)≈ 1 - (1 - outs/remaining)^cardsLeft (coarse)
    const rem = 52 - hole.length - board.length;
    improve = 1 - Math.pow(1 - Math.min(draw.outs, rem) / rem, cardsLeft);
  }

  // Made monsters barely need draws; trash leans on draw equity.
  let pct = made;
  if (made < 0.7 && improve > 0) {
    pct = made * 0.62 + improve * 0.38;
  }
  // calibrate into a believable vs-random band
  return Math.max(0.02, Math.min(0.97, pct));
}

// ---------------------------------------------------------------------------
// Personalities / bot names
// ---------------------------------------------------------------------------
const PERSONAS = [
  { name: 'Tight Pat', tightness: 0.75, aggression: 0.35, bluff: 0.05 },
  { name: 'Loose Canon', tightness: 0.3, aggression: 0.7, bluff: 0.18 },
  { name: 'Rock', tightness: 0.85, aggression: 0.5, bluff: 0.03 },
  { name: 'Maniac', tightness: 0.25, aggression: 0.9, bluff: 0.28 },
  { name: 'Balanced Bob', tightness: 0.55, aggression: 0.55, bluff: 0.12 },
  { name: 'Calling Station', tightness: 0.2, aggression: 0.2, bluff: 0.05 },
  { name: 'Value Vera', tightness: 0.6, aggression: 0.65, bluff: 0.08 },
];

const BOT_NAMES = [
  'Bot_Ace', 'Bot_King', 'Bot_Queen', 'Bot_Jack',
  'Bot_River', 'Bot_Flop', 'Bot_Turn', 'Bot_Shark',
  'Bot_Fish', 'Bot_Nit', 'Bot_Maniac', 'Bot_Chavez',
];

function pickPersona(rng = Math.random) {
  return PERSONAS[Math.floor(rng() * PERSONAS.length)];
}

module.exports = {
  decide,
  preflopStrength,
  postflopStrength,
  detectDraw,
  estimateWinPct,
  CATEGORY_TABLE,
  GROUP_STRENGTH,
  PERSONAS,
  BOT_NAMES,
  pickPersona,
};
