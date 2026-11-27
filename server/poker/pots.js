'use strict';
// Side-pot calculation.
// players: [{ seat, totalContributed (this hand), isAllIn, folded }]
// Returns array of pots: { amount, eligibleSeats: number[] }  (main pot first)
//
// Classic algorithm: sort non-folded by contribution; peel layers.
function buildPots(players) {
  // Only non-folded players can win; folded contribute but are ineligible.
  const active = players.filter(p => !p.folded);
  const all = players.filter(p => p.totalContributed > 0);
  if (all.length === 0) return [];

  // Contribution levels among everyone who put chips in.
  const levels = [...new Set(all.map(p => p.totalContributed))].sort((a, b) => a - b);

  const pots = [];
  let prev = 0;
  for (const level of levels) {
    let amount = 0;
    for (const p of all) {
      const slice = Math.min(p.totalContributed, level) - Math.min(p.totalContributed, prev);
      if (slice > 0) amount += slice;
    }
    // recompute simpler: each player pays min(contrib, level) - min(contrib, prev)
    if (amount > 0) {
      const eligible = active
        .filter(p => p.totalContributed >= level)
        .map(p => p.seat);
      // If only one player remains eligible overall and they're the only one who can win
      // this pot, still record it — caller merges/handles award.
      pots.push({ amount, eligibleSeats: eligible });
    }
    prev = level;
  }

  // Merge pots with identical eligible sets (can happen with equal all-ins).
  const merged = [];
  for (const pot of pots) {
    const last = merged[merged.length - 1];
    if (last && sameSet(last.eligibleSeats, pot.eligibleSeats)) {
      last.amount += pot.amount;
    } else {
      merged.push(pot);
    }
  }
  // Drop pots with zero eligible (everyone folded to a level — shouldn't happen mid-hand,
  // but if all remaining folded, award handled by caller before showdown).
  return merged.filter(p => p.eligibleSeats.length > 0);
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  return b.every(x => sa.has(x));
}

module.exports = { buildPots };
