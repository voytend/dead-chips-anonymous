'use strict';
// 7-card poker hand evaluator.
// Cards are { rank: 2..14 (A=14), suit: 0..3 }.
// Returns a comparable score: higher = better hand.
// Score layout: category(4 bits) | tiebreakers (5 × 4 bits) — standard canonical form.

const HIGH_CARD = 0, PAIR = 1, TWO_PAIR = 2, THREE_KIND = 3,
      STRAIGHT = 4, FLUSH = 5, FULL_HOUSE = 6, FOUR_KIND = 7, STRAIGHT_FLUSH = 8;

function rankCounts(cards) {
  const m = new Map();
  for (const c of cards) m.set(c.rank, (m.get(c.rank) || 0) + 1);
  return m;
}

function isFlush(cards) {
  const s = cards[0].suit;
  for (let i = 1; i < cards.length; i++) if (cards[i].suit !== s) return false;
  return true;
}

// Returns high card of straight, or 0 if no straight (works on 5 cards).
function straightHigh(cards) {
  const ranks = [...new Set(cards.map(c => c.rank))].sort((a, b) => b - a);
  // Wheel: A-2-3-4-5 → high card is 5
  if (ranks.includes(14) && ranks.includes(5) && ranks.includes(4) &&
      ranks.includes(3) && ranks.includes(2)) {
    // only if these five are present and no straight above exists among them
    // (5 cards exactly or more — wheel still valid as best when no higher straight)
  }
  // Check for 5 consecutive ranks
  for (let i = 0; i + 4 < ranks.length; i++) {
    if (ranks[i] - ranks[i + 4] === 4) {
      // verify consecutive
      let ok = true;
      for (let j = i; j < i + 4; j++) {
        if (ranks[j] - ranks[j + 1] !== 1) { ok = false; break; }
      }
      if (ok) return ranks[i];
    }
  }
  // Wheel (A-2-3-4-5)
  const set = new Set(ranks);
  if (set.has(14) && set.has(2) && set.has(3) && set.has(4) && set.has(5)) return 5;
  return 0;
}

function pack(cat, tb) {
  // tb: array of up to 5 ranks (each 2..14)
  let s = cat;
  for (let i = 0; i < 5; i++) {
    s = (s * 16) + (tb[i] || 0);
  }
  return s;
}

// Evaluate exactly 5 cards.
function eval5(cards) {
  const sorted = [...cards].sort((a, b) => b.rank - a.rank);
  const flush = isFlush(sorted);
  const sh = straightHigh(sorted);

  if (flush && sh > 0) return pack(STRAIGHT_FLUSH, [sh]);

  const counts = rankCounts(sorted);
  // groups sorted by count desc, then rank desc
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  if (groups[0][1] === 4) {
    const quad = groups[0][0];
    const kicker = groups[1][0];
    return pack(FOUR_KIND, [quad, kicker]);
  }
  if (groups[0][1] === 3 && groups[1] && groups[1][1] >= 2) {
    return pack(FULL_HOUSE, [groups[0][0], groups[1][0]]);
  }
  if (flush) {
    return pack(FLUSH, sorted.map(c => c.rank));
  }
  if (sh > 0) return pack(STRAIGHT, [sh]);
  if (groups[0][1] === 3) {
    const trips = groups[0][0];
    const k1 = groups[1][0], k2 = groups[2][0];
    return pack(THREE_KIND, [trips, k1, k2]);
  }
  if (groups[0][1] === 2 && groups[1] && groups[1][1] === 2) {
    const hi = Math.max(groups[0][0], groups[1][0]);
    const lo = Math.min(groups[0][0], groups[1][0]);
    const kicker = groups[2][0];
    return pack(TWO_PAIR, [hi, lo, kicker]);
  }
  if (groups[0][1] === 2) {
    const pair = groups[0][0];
    const k1 = groups[1][0], k2 = groups[2][0], k3 = groups[3][0];
    return pack(PAIR, [pair, k1, k2, k3]);
  }
  return pack(HIGH_CARD, sorted.map(c => c.rank));
}

// Best 5-card hand from 5..7 cards.
function evaluate(cards) {
  return bestHand(cards).score;
}

/**
 * Best 5-card subset of cards (5..7).
 * Returns { score, cards: best5, indices: [i0..i4] into input array }
 */
function bestHand(cards) {
  if (cards.length < 5) throw new Error('need at least 5 cards');
  if (cards.length === 5) {
    return { score: eval5(cards), cards: cards.slice(), indices: [0, 1, 2, 3, 4] };
  }
  let bestScore = 0;
  let bestIndices = null;
  const n = cards.length;
  const idx = [0, 1, 2, 3, 4];
  const combo = () => {
    const five = [];
    for (let i = 0; i < 5; i++) five.push(cards[idx[i]]);
    const s = eval5(five);
    if (s > bestScore) {
      bestScore = s;
      bestIndices = idx.slice();
    }
    let i = 4;
    while (i >= 0 && idx[i] === n - 5 + i) i--;
    if (i < 0) return false;
    idx[i]++;
    for (let j = i + 1; j < 5; j++) idx[j] = idx[j - 1] + 1;
    return true;
  };
  while (combo()) { /* iterate */ }
  return {
    score: bestScore,
    cards: bestIndices.map(i => cards[i]),
    indices: bestIndices,
  };
}

const CATEGORY_NAMES = [
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight',
  'Flush', 'Full House', 'Four of a Kind', 'Straight Flush'
];

function describe(score) {
  const cat = Math.floor(score / 16 ** 5);
  return CATEGORY_NAMES[cat] || 'Unknown';
}

function category(score) {
  return Math.floor(score / 16 ** 5);
}

module.exports = { evaluate, bestHand, describe, category, HIGH_CARD, PAIR, TWO_PAIR, THREE_KIND, STRAIGHT, FLUSH, FULL_HOUSE, FOUR_KIND, STRAIGHT_FLUSH };
