'use strict';
const crypto = require('crypto');

// Standard 52-card deck. rank 2..14 (A=14), suit 0..3 (s,c,d,h — whatever; only equality matters)
function makeDeck() {
  const d = [];
  for (let r = 2; r <= 14; r++) {
    for (let s = 0; s < 4; s++) d.push({ rank: r, suit: s });
  }
  return d;
}

// Cryptographically-strong Fisher-Yates shuffle.
function shuffle(deck) {
  const a = deck.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function shuffledDeck() {
  return shuffle(makeDeck());
}

module.exports = { makeDeck, shuffle, shuffledDeck };
