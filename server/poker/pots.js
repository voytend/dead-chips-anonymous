'use strict';
// Side-pot calculation.
// players: [{ seat, totalContributed, folded }]
// Returns array of pots: { amount, eligibleSeats } (main pot first).
//
// Every chip contributed must appear in exactly one pot (sum(pots) === sum(contribs)).
// Layers where only folded players were eligible are merged downward (dead money
// stays available to the remaining players — not dropped).
function buildPots(players) {
  const active = players.filter(p => !p.folded);
  const all = players.filter(p => p.totalContributed > 0);
  if (all.length === 0) return [];

  const levels = [...new Set(all.map(p => p.totalContributed))].sort((a, b) => a - b);

  const pots = [];
  let prev = 0;
  for (const level of levels) {
    let amount = 0;
    for (const p of all) {
      const slice = Math.min(p.totalContributed, level) - Math.min(p.totalContributed, prev);
      if (slice > 0) amount += slice;
    }
    if (amount > 0) {
      const eligible = active
        .filter(p => p.totalContributed >= level)
        .map(p => p.seat);

      if (eligible.length === 0) {
        // Dead layer: everyone who reached this level folded.
        // Fold the chips into the previous pot so they are still won.
        if (pots.length > 0) {
          pots[pots.length - 1].amount += amount;
        } else {
          // No previous pot — attach to any remaining active players' lowest level
          pots.push({ amount, eligibleSeats: active.map(p => p.seat) });
        }
      } else {
        pots.push({ amount, eligibleSeats: eligible });
      }
    }
    prev = level;
  }

  // Merge pots with identical eligible sets (equal all-ins, dead-layer merges).
  const merged = [];
  for (const pot of pots) {
    if (pot.eligibleSeats.length === 0) continue;
    const last = merged[merged.length - 1];
    if (last && sameSet(last.eligibleSeats, pot.eligibleSeats)) {
      last.amount += pot.amount;
    } else {
      merged.push(pot);
    }
  }

  // Safety: if rounding/leftovers dropped chips, add them to the last pot
  const totalIn = all.reduce((s, p) => s + p.totalContributed, 0);
  const totalPots = merged.reduce((s, p) => s + p.amount, 0);
  if (merged.length > 0 && totalPots < totalIn) {
    merged[merged.length - 1].amount += totalIn - totalPots;
  }

  return merged;
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  return b.every(x => sa.has(x));
}

module.exports = { buildPots };
