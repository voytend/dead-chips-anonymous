'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.POKER_DATA_DIR || path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'poker.db'));

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  chips INTEGER NOT NULL DEFAULT 10000,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- one row per completed hand (compact)
CREATE TABLE IF NOT EXISTS hands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id TEXT NOT NULL,
  hand_number INTEGER NOT NULL,
  board TEXT NOT NULL,            -- JSON array of cards
  pots TEXT NOT NULL,             -- JSON pot results
  players TEXT NOT NULL,          -- JSON: [{username, seat, cards, action summary, won}]
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL
);

-- per-user per-hand behavioral summary (compact — one row per player per hand)
CREATE TABLE IF NOT EXISTS hand_players (
  hand_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  seat INTEGER NOT NULL,
  hole_cards TEXT NOT NULL,       -- JSON
  actions TEXT NOT NULL,          -- JSON: compact list like ["f","c","r"] or richer summary
  vpip INTEGER NOT NULL DEFAULT 0,
  pfr INTEGER NOT NULL DEFAULT 0,
  aggression INTEGER NOT NULL DEFAULT 0,  -- bets+raises count
  folds INTEGER NOT NULL DEFAULT 0,
  contributed INTEGER NOT NULL DEFAULT 0,
  won INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT '', -- 'win','lose','split','fold'
  FOREIGN KEY (hand_id) REFERENCES hands(id)
);

-- long-term aggregates per user (updated incrementally)
CREATE TABLE IF NOT EXISTS stats (
  username TEXT PRIMARY KEY COLLATE NOCASE,
  hands_played INTEGER NOT NULL DEFAULT 0,
  hands_won INTEGER NOT NULL DEFAULT 0,
  vpip_num INTEGER NOT NULL DEFAULT 0,   -- hands where user saw flop (numerator over hands_played)
  pfr_num INTEGER NOT NULL DEFAULT 0,
  aggression_total INTEGER NOT NULL DEFAULT 0,
  folds_total INTEGER NOT NULL DEFAULT 0,
  contributed_total INTEGER NOT NULL DEFAULT 0,
  chips_won_total INTEGER NOT NULL DEFAULT 0,
  biggest_pot INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
`);

// ---- auth ----
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32, SCRYPT_OPTS).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;

function register(username, password) {
  if (!USERNAME_RE.test(username)) {
    return { ok: false, error: 'Username must be 3–24 chars: letters, numbers, underscore' };
  }
  if (typeof password !== 'string' || password.length < 6) {
    return { ok: false, error: 'Password must be at least 6 characters' };
  }
  if (password.length > 200) return { ok: false, error: 'Password too long' };

  const existing = db.prepare('SELECT username FROM users WHERE username = ?').get(username);
  if (existing) return { ok: false, error: 'Username already taken' };

  const { salt, hash } = hashPassword(password);
  const now = Date.now();
  try {
    db.prepare('INSERT INTO users (username, password_hash, salt, chips, created_at, last_seen) VALUES (?,?,?,?,?,?)')
      .run(username, hash, salt, DEFAULT_BUY_IN, now, now);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return { ok: false, error: 'Username already taken' };
    throw e;
  }
  return createSession(username);
}

function login(username, password) {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u) return { ok: false, error: 'Invalid username or password' };
  if (!verifyPassword(password, u.salt, u.password_hash)) {
    return { ok: false, error: 'Invalid username or password' };
  }
  db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), u.id);
  return createSession(username);
}

function createSession(username) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const expires = now + 30 * 24 * 3600 * 1000; // 30 days
  // One active session per username (schema has UNIQUE on username).
  // Replace any previous session so re-login works instead of 500ing.
  db.prepare('DELETE FROM sessions WHERE username = ?').run(username);
  db.prepare('INSERT INTO sessions (token, username, created_at, expires_at) VALUES (?,?,?,?)')
    .run(token, username, now, expires);
  return { ok: true, token, username };
}

function getSession(token) {
  if (!token || typeof token !== 'string') return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return s;
}

function destroySession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

// ---- chips ----
// Everyone starts / rebuys to the same default stack.
const DEFAULT_BUY_IN = 10000;

function getChips(username) {
  const u = db.prepare('SELECT chips FROM users WHERE username = ?').get(username);
  return u ? u.chips : null;
}

function setChips(username, chips) {
  db.prepare('UPDATE users SET chips = ?, last_seen = ? WHERE username = ?')
    .run(Math.max(0, Math.floor(chips)), Date.now(), username);
}

// Top up so account balance is at least `target` (default equal buy-in).
// Returns chips granted (0 if already there).
function ensureBalance(username, target = DEFAULT_BUY_IN) {
  const u = db.prepare('SELECT chips FROM users WHERE username = ?').get(username);
  if (!u) return 0;
  if (u.chips >= target) return 0;
  const need = target - u.chips;
  db.prepare('UPDATE users SET chips = chips + ?, last_seen = ? WHERE username = ?')
    .run(need, Date.now(), username);
  return need;
}

// bust top-up: grant up to full default buy-in if short
function maybeTopUp(username) {
  return ensureBalance(username, DEFAULT_BUY_IN);
}

function adjustChips(username, delta) {
  db.prepare('UPDATE users SET chips = MAX(0, chips + ?), last_seen = ? WHERE username = ?')
    .run(delta, Date.now(), username);
  return getChips(username);
}

// ---- hand history + stats ----
const insertHand = db.prepare(`
  INSERT INTO hands (table_id, hand_number, board, pots, players, started_at, ended_at)
  VALUES (?,?,?,?,?,?,?)
`);
const insertHandPlayer = db.prepare(`
  INSERT INTO hand_players (hand_id, username, seat, hole_cards, actions, vpip, pfr, aggression, folds, contributed, won, result)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
`);
const upsertStats = db.prepare(`
  INSERT INTO stats (username, hands_played, hands_won, vpip_num, pfr_num, aggression_total, folds_total, contributed_total, chips_won_total, biggest_pot, updated_at)
  VALUES (@username, @hp, @hw, @vpip, @pfr, @agg, @folds, @contrib, @won, @biggest, @now)
  ON CONFLICT(username) DO UPDATE SET
    hands_played = hands_played + @hp,
    hands_won = hands_won + @hw,
    vpip_num = vpip_num + @vpip,
    pfr_num = pfr_num + @pfr,
    aggression_total = aggression_total + @agg,
    folds_total = folds_total + @folds,
    contributed_total = contributed_total + @contrib,
    chips_won_total = chips_won_total + @won,
    biggest_pot = MAX(biggest_pot, @biggest),
    updated_at = @now
`);

/**
 * summary = {
 *   tableId, handNumber, board, pots, startedAt,
 *   players: [{ username, seat, cards, actions:[...], vpip, pfr, aggression, folds, contributed, won, result }]
 * }
 */
function recordHand(summary) {
  const tx = db.transaction(() => {
    const boardJson = JSON.stringify(summary.board || []);
    const potsJson = JSON.stringify(summary.pots || []);
    const playersJson = JSON.stringify((summary.players || []).map(p => ({
      username: p.username, seat: p.seat, won: p.won, result: p.result,
    })));
    const info = insertHand.run(
      summary.tableId, summary.handNumber, boardJson, potsJson, playersJson,
      summary.startedAt || Date.now(), Date.now()
    );
    const handId = info.lastInsertRowid;
    const now = Date.now();
    for (const p of summary.players) {
      insertHandPlayer.run(
        handId, p.username, p.seat, JSON.stringify(p.cards || []),
        JSON.stringify(p.actions || []),
        p.vpip ? 1 : 0, p.pfr ? 1 : 0,
        p.aggression || 0, p.folds || 0,
        p.contributed || 0, p.won || 0, p.result || ''
      );
      upsertStats.run({
        username: p.username,
        hp: 1,
        hw: p.result === 'win' ? 1 : 0,
        vpip: p.vpip ? 1 : 0,
        pfr: p.pfr ? 1 : 0,
        agg: p.aggression || 0,
        folds: p.folds || 0,
        contrib: p.contributed || 0,
        won: p.won || 0,
        biggest: p.won || 0,
        now,
      });
    }
    return handId;
  });
  return tx();
}

function getStats(username) {
  const s = db.prepare('SELECT * FROM stats WHERE username = ?').get(username);
  if (!s) {
    return {
      username, handsPlayed: 0, handsWon: 0, vpip: 0, pfr: 0,
      aggression: 0, foldRate: 0, avgContrib: 0, chipsWon: 0, biggestPot: 0,
    };
  }
  const n = s.hands_played || 1;
  return {
    username: s.username,
    handsPlayed: s.hands_played,
    handsWon: s.hands_won,
    vpip: +(100 * s.vpip_num / n).toFixed(1),
    pfr: +(100 * s.pfr_num / n).toFixed(1),
    aggression: +(s.aggression_total / n).toFixed(2),
    foldRate: +(100 * s.folds_total / n).toFixed(1),
    avgContrib: Math.round(s.contributed_total / n),
    chipsWon: s.chips_won_total,
    biggestPot: s.biggest_pot,
  };
}

/**
 * Aggregate stats for hands with ended_at >= since (ms epoch).
 * Used for "this session / this game" vs all-time career totals.
 */
function getSessionStats(username, since) {
  const sinceMs = Number(since) > 0 ? Number(since) : 0;
  const row = db.prepare(`
    SELECT
      COUNT(*) AS hands_played,
      SUM(CASE WHEN hp.result = 'win' THEN 1 ELSE 0 END) AS hands_won,
      SUM(hp.vpip) AS vpip_num,
      SUM(hp.pfr) AS pfr_num,
      SUM(hp.aggression) AS aggression_total,
      SUM(hp.folds) AS folds_total,
      SUM(hp.contributed) AS contributed_total,
      SUM(hp.won) AS chips_won_total,
      MAX(hp.won) AS biggest_pot
    FROM hands h
    JOIN hand_players hp ON hp.hand_id = h.id
    WHERE hp.username = ? AND h.ended_at >= ?
  `).get(username, sinceMs);

  const n = row.hands_played || 0;
  if (n === 0) {
    return {
      username, handsPlayed: 0, handsWon: 0, vpip: 0, pfr: 0,
      aggression: 0, foldRate: 0, avgContrib: 0, chipsWon: 0, biggestPot: 0,
    };
  }
  return {
    username,
    handsPlayed: n,
    handsWon: row.hands_won || 0,
    vpip: +(100 * (row.vpip_num || 0) / n).toFixed(1),
    pfr: +(100 * (row.pfr_num || 0) / n).toFixed(1),
    aggression: +((row.aggression_total || 0) / n).toFixed(2),
    foldRate: +(100 * (row.folds_total || 0) / n).toFixed(1),
    avgContrib: Math.round((row.contributed_total || 0) / n),
    chipsWon: row.chips_won_total || 0,
    biggestPot: row.biggest_pot || 0,
  };
}

function getRecentHands(username, limit = 20, since) {
  const params = [username];
  let sinceClause = '';
  if (Number(since) > 0) {
    sinceClause = ' AND h.ended_at >= ?';
    params.push(Number(since));
  }
  params.push(limit);
  const rows = db.prepare(`
    SELECT h.id, h.table_id, h.hand_number, h.board, h.pots, h.ended_at,
           hp.hole_cards, hp.actions, hp.won, hp.result, hp.vpip, hp.pfr
    FROM hands h
    JOIN hand_players hp ON hp.hand_id = h.id
    WHERE hp.username = ?${sinceClause}
    ORDER BY h.id DESC
    LIMIT ?
  `).all(...params);
  return rows.map(r => ({
    id: r.id,
    tableId: r.table_id,
    handNumber: r.hand_number,
    board: JSON.parse(r.board),
    pots: JSON.parse(r.pots),
    endedAt: r.ended_at,
    cards: JSON.parse(r.hole_cards),
    actions: JSON.parse(r.actions),
    won: r.won,
    result: r.result,
    vpip: !!r.vpip,
    pfr: !!r.pfr,
  }));
}

module.exports = {
  db, register, login, getSession, destroySession,
  getChips, setChips, adjustChips, maybeTopUp, ensureBalance,
  DEFAULT_BUY_IN,
  recordHand, getStats, getSessionStats, getRecentHands,
};
