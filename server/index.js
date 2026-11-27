'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const db = require('./db');
const { Lobby } = require('./lobby');
const { category } = require('./poker/evaluator');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ---------- hand history capture ----------
// Per-hand action log for stats: attached to table during a hand.
const handLog = new Map(); // tableId -> { startedAt, actions: Map<username, {list, sawFlop, raised, folds, contributed}> }

function beginHandLog(table) {
  handLog.set(table.id, {
    startedAt: Date.now(),
    actions: new Map(),
  });
}

function logAction(tableId, username, action) {
  const h = handLog.get(tableId);
  if (!h) return;
  let e = h.actions.get(username);
  if (!e) {
    e = { list: [], sawFlop: false, raised: false, folds: 0 };
    h.actions.set(username, e);
  }
  e.list.push(action === 'small_blind' || action === 'big_blind' ? action[0] : action[0]); // compact: f,c,k,r,b,a
  if (action === 'fold') e.folds++;
  if (action === 'raise' || action === 'bet' || action === 'allin') e.raised = true;
}

function finishHandLog(table) {
  const h = handLog.get(table.id);
  handLog.delete(table.id);
  return h;
}

// ---------- lobby with stats wiring ----------
const lobby = new Lobby((tableId, ev) => {
  const table = lobby.getTable(tableId);
  if (!table) return;

  if (ev.type === 'hand_start') {
    beginHandLog(table);
  } else if (ev.type === 'action') {
    if (ev.username) logAction(tableId, ev.username, ev.action);
    if (ev.type === 'action' && (ev.action === 'flop' || table.phase === 'flop' || table.phase === 'turn' || table.phase === 'river')) {
      // mark sawFlop for all still in hand at flop — handled on street event
    }
  } else if (ev.type === 'street') {
    if (ev.street === 'flop') {
      const h = handLog.get(tableId);
      if (h) {
        for (const hp of table.handPlayers) {
          if (!hp.folded) {
            let e = h.actions.get(hp.username);
            if (!e) { e = { list: [], sawFlop: false, raised: false, folds: 0 }; h.actions.set(hp.username, e); }
            e.sawFlop = true;
          }
        }
      }
    }
  } else if (ev.type === 'hand_result') {
    persistHand(table, ev);
    broadcastTable(tableId, { type: 'event', event: ev });
    broadcastTableState(tableId);
    broadcastLobby();
    return; // state already pushed above
  } else if (ev.type === 'hand_complete') {
    // GC empty tables (e.g. solo human left mid-hand)
    if (table.humanCount() === 0 && table.occupiedSeats().length === 0) {
      lobby.onHandComplete(tableId);
      broadcastLobby();
      return;
    }
  } else if (ev.type === 'empty') {
    lobby.onHandComplete(tableId);
    broadcastLobby();
    return;
  } else if (ev.type === 'seat_cleared') {
    // player left mid-hand — credit remaining stack back to account
    try {
      if (ev.stack && ev.stack > 0) db.adjustChips(ev.username, ev.stack);
      const u = lobby.userTable.get(ev.username);
      if (u === tableId) lobby.userTable.delete(ev.username);
    } catch (e) { console.error('seat_cleared error', e); }
    broadcastTable(tableId, { type: 'event', event: { type: 'player_left', username: ev.username } });
    return;
  }

  // Always push state to table members on meaningful events
  if (ev.type === 'table_update' || ev.type === 'state_sync' || ev.type === 'action' ||
      ev.type === 'street' || ev.type === 'hand_start') {
    broadcastTable(tableId, { type: 'event', event: stripForBroadcast(ev) });
  }
  if (ev.type === 'state_sync' || ev.type === 'table_update' || ev.type === 'hand_start' || ev.type === 'action') {
    broadcastTableState(tableId);
  }
});

function stripForBroadcast(ev) {
  // never leak hole cards in events
  if (ev.type === 'action') return { type: 'action', username: ev.username, action: ev.action, amount: ev.amount ?? null, forced: !!ev.forced };
  if (ev.type === 'hand_start') return { type: 'hand_start', handNumber: ev.handNumber, button: ev.button, smallBlindSeat: ev.smallBlindSeat, bigBlindSeat: ev.bigBlindSeat };
  if (ev.type === 'street') return { type: 'street', street: ev.street, board: ev.board, auto: !!ev.auto };
  return ev;
}

function persistHand(table, ev) {
  try {
    const h = finishHandLog(table) || { startedAt: Date.now(), actions: new Map() };
    const pots = ev.pots || (ev.winner ? [{ potAmount: ev.amount, winners: [{ username: ev.winner, amount: ev.amount }] }] : []);
    // Only persist human players — bots have no accounts
    const players = table.handPlayers
      .filter(hp => {
        const seat = table.seats[hp.seat];
        return !(seat && seat.isBot);
      })
      .map(hp => {
      const meta = h.actions.get(hp.username) || { list: [], sawFlop: false, raised: false, folds: 0 };
      let result = 'lose';
      if (hp.wonAmount > 0) result = 'win';
      else if (hp.folded) result = 'fold';
      return {
        username: hp.username,
        seat: hp.seat,
        cards: hp.holeCards,
        actions: meta.list,
        vpip: !!(meta && meta.sawFlop),
        pfr: !!(meta && meta.raised),
        aggression: meta.list.filter(a => a === 'r' || a === 'b' || a === 'a').length,
        folds: meta.folds,
        contributed: hp.totalContributed,
        won: hp.wonAmount,
        result,
      };
    });

    if (players.length === 0) return; // bot-only hand — skip

    db.recordHand({
      tableId: table.id,
      handNumber: table.handNumber,
      board: ev.board || table.board,
      pots,
      startedAt: h.startedAt,
      players,
    });
  } catch (e) {
    console.error('persistHand error', e);
  }
}

// ---------- websocket clients ----------
/** ws -> { username, tableId } */
const clients = new Map();
let wss = null;

function broadcastTable(tableId, msg) {
  const data = JSON.stringify(msg);
  for (const [ws, meta] of clients) {
    if (meta.tableId === String(tableId) && ws.readyState === 1) {
      ws.send(data);
    }
  }
}

function broadcastTableState(tableId) {
  const table = lobby.getTable(tableId);
  if (!table) return;
  for (const [ws, meta] of clients) {
    if (meta.tableId === String(tableId) && ws.readyState === 1) {
      ws.send(JSON.stringify(table.serialize(meta.username)));
    }
  }
}

function broadcastLobby() {
  const data = JSON.stringify({ type: 'lobby', tables: lobby.listTables() });
  for (const [ws, meta] of clients) {
    if (!meta.tableId && ws.readyState === 1) ws.send(data);
  }
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  let urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';

  // API endpoints (REST, simple)
  if (urlPath.startsWith('/api/')) {
    return handleApi(req, res, urlPath);
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

function handleApi(req, res, urlPath) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.method !== 'POST') return sendJson(405, { error: 'POST only' });

  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 16384) { req.destroy(); }
  });
  req.on('end', () => {
    let data = {};
    try { data = JSON.parse(body || '{}'); } catch { return sendJson(400, { error: 'Invalid JSON' }); }

    try {
      if (urlPath === '/api/register') {
        const r = db.register(data.username, data.password);
        return sendJson(r.ok ? 200 : 400, r);
      }
      if (urlPath === '/api/login') {
        const r = db.login(data.username, data.password);
        return sendJson(r.ok ? 200 : 400, r);
      }
      if (urlPath === '/api/logout') {
        db.destroySession(data.token);
        return sendJson(200, { ok: true });
      }
      if (urlPath === '/api/me') {
        const s = db.getSession(data.token);
        if (!s) return sendJson(401, { error: 'Not logged in' });
        const chips = db.getChips(s.username);
        const topUp = db.maybeTopUp(s.username);
        const balance = db.getChips(s.username);
        return sendJson(200, {
          username: s.username,
          chips: balance,
          topUp: topUp > 0 ? topUp : 0,
          stats: db.getStats(s.username),
          invite: lobby.pendingInvite(s.username),
        });
      }
      if (urlPath === '/api/stats') {
        const s = db.getSession(data.token);
        if (!s) return sendJson(401, { error: 'Not logged in' });
        const uname = data.username || s.username;
        const since = Number(data.since) > 0 ? Number(data.since) : 0;
        return sendJson(200, {
          username: uname,
          since,
          session: db.getSessionStats(uname, since),
          allTime: db.getStats(uname),
          hands: db.getRecentHands(uname, 30, since || undefined),
          allHands: db.getRecentHands(uname, 30),
        });
      }
      return sendJson(404, { error: 'Unknown API' });
    } catch (e) {
      console.error('api error', e);
      return sendJson(500, { error: 'Server error' });
    }
  });
}

// ---------- WS ----------
wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return send(ws, { type: 'error', error: 'Bad JSON' }); }
    try {
      handleMessage(ws, msg);
    } catch (e) {
      console.error('ws handler error', e);
      send(ws, { type: 'error', error: 'Server error' });
    }
  });

  ws.on('close', () => {
    const meta = clients.get(ws);
    clients.delete(ws);
    if (meta && meta.username) {
      // keep account; mark disconnected at table
      lobby.disconnect(meta.username);
      broadcastTable(meta.tableId, { type: 'player_left', username: meta.username });
      broadcastTableState(meta.tableId);
      broadcastLobby();
    }
  });
});

function authWs(ws, token) {
  const s = db.getSession(token);
  if (!s) return null;
  return s.username;
}

function handleMessage(ws, msg) {
  const meta = clients.get(ws) || {};

  switch (msg.type) {
    case 'auth': {
      const username = authWs(ws, msg.token);
      if (!username) return send(ws, { type: 'error', error: 'Invalid session' });
      clients.set(ws, { username, tableId: null });
      const topUp = db.maybeTopUp(username);
      send(ws, {
        type: 'authed',
        username,
        chips: db.getChips(username),
        topUp: topUp > 0 ? topUp : 0,
        stats: db.getStats(username),
        invite: lobby.pendingInvite(username),
        tables: lobby.listTables(),
      });
      broadcastLobby();
      return;
    }

    case 'list_tables':
      send(ws, { type: 'lobby', tables: lobby.listTables() });
      return;

    case 'join': {
      if (!meta.username) return send(ws, { type: 'error', error: 'Not authenticated' });
      // leave previous
      if (meta.tableId) {
        lobby.leave(meta.username);
      }
      const r = lobby.join(meta.username, {
        tableId: msg.tableId,
        create: !!msg.create,
        smallBlind: msg.smallBlind,
        bigBlind: msg.bigBlind,
        name: msg.name,
        bots: msg.bots,
      });
      if (!r.ok) return send(ws, { type: 'error', error: r.error });
      const table = lobby.getTable(r.tableId);
      table.defaultBuyIn = db.DEFAULT_BUY_IN;
      const seat = table.findSeat(meta.username);

      // Already seated (e.g. rejoin / reconnect): do NOT reset stack mid-hand —
      // that mints chips while their contributions are still in the pot.
      const inLiveHand = table.phase !== 'idle' && table.phase !== 'hand_over' && table.phase !== 'showdown';
      if (seat >= 0 && table.seats[seat] && inLiveHand) {
        // clear leavePending if they came back; keep existing stack
        table.seats[seat].leavePending = false;
        table.seats[seat].connected = true;
        meta.tableId = String(r.tableId);
        clients.set(ws, meta);
        send(ws, { type: 'joined', tableId: r.tableId, seat, chips: table.serialize(meta.username) });
        broadcastTableState(r.tableId);
        return;
      }

      // Equal default buy-in: top account to buy-in, move exactly that to the table.
      db.ensureBalance(meta.username, db.DEFAULT_BUY_IN);
      const accountChips = db.getChips(meta.username);
      const requested = Number(msg.buyIn) > 0 ? Math.floor(msg.buyIn) : db.DEFAULT_BUY_IN;
      const bringIn = Math.min(accountChips, Math.max(requested, 0));
      if (bringIn <= 0) {
        return send(ws, { type: 'error', error: 'Not enough chips' });
      }
      // If already seated between hands, return old stack to account first (no double-count).
      if (seat >= 0 && table.seats[seat]) {
        const old = table.seats[seat].stack;
        if (old > 0) db.adjustChips(meta.username, old);
        table.seats[seat].stack = 0;
      }
      db.adjustChips(meta.username, -bringIn);
      if (seat >= 0 && table.seats[seat]) {
        table.seats[seat].stack = bringIn;
        table.seats[seat].leavePending = false;
        table.seats[seat].connected = true;
      } else {
        table.sit(meta.username, bringIn);
      }
      meta.tableId = String(r.tableId);
      clients.set(ws, meta);
      send(ws, { type: 'joined', tableId: r.tableId, seat: r.seat, chips: table.serialize(meta.username) });
      broadcastTable(r.tableId, { type: 'player_joined', username: meta.username });
      broadcastTableState(r.tableId);
      broadcastLobby();
      return;
    }

    case 'leave': {
      if (!meta.username) return send(ws, { type: 'error', error: 'Not authenticated' });
      try {
        const tid = meta.tableId;
        if (tid) {
          const table = lobby.getTable(tid);
          if (table) {
            const seat = table.findSeat(meta.username);
            if (seat >= 0 && table.seats[seat] && !table.seats[seat].leavePending) {
              const hp = table.handPlayers.find(p => p.seat === seat);
              const inLiveHand = hp &&
                table.phase !== 'idle' && table.phase !== 'hand_over' && table.phase !== 'showdown';
              if (!inLiveHand) {
                // return stack now (not in a live hand)
                db.adjustChips(meta.username, table.seats[seat].stack);
                table.seats[seat].stack = 0;
              }
              // mid-hand: table.leave marks leavePending; seat_cleared returns stack after hand
            }
          }
          lobby.leave(meta.username);
        }
      } catch (e) {
        console.error('leave error', e);
      }
      meta.tableId = null;
      clients.set(ws, meta);
      // ALWAYS ack so the UI can return to the lobby
      send(ws, { type: 'left', chips: db.getChips(meta.username) });
      broadcastLobby();
      return;
    }

    case 'action': {
      if (!meta.username || !meta.tableId) return send(ws, { type: 'error', error: 'Not at a table' });
      const table = lobby.getTable(meta.tableId);
      if (!table) return send(ws, { type: 'error', error: 'Table not found' });
      const r = table.act(meta.username, msg.action, msg.amount);
      if (!r.ok) return send(ws, { type: 'error', error: r.error });
      return;
    }

    case 'invite': {
      if (!meta.username) return;
      const r = lobby.invite(meta.username, msg.username, meta.tableId);
      if (!r.ok) return send(ws, { type: 'error', error: r.error });
      // notify invitee if online
      for (const [cws, m] of clients) {
        if (m.username === msg.username && cws.readyState === 1) {
          send(cws, { type: 'invite_received', from: meta.username, code: r.code, tableId: r.tableId });
        }
      }
      send(ws, { type: 'invite_sent', to: msg.username, code: r.code });
      return;
    }

    case 'accept_invite': {
      if (!meta.username) return;
      // leave current table first (same as join) so we don't stack-hop with chips
      if (meta.tableId) lobby.leave(meta.username);
      const r = lobby.acceptInvite(meta.username, msg.code);
      if (!r.ok) return send(ws, { type: 'error', error: r.error });
      db.ensureBalance(meta.username, db.DEFAULT_BUY_IN);
      const accountChips = db.getChips(meta.username);
      const requested = Number(msg.buyIn) > 0 ? Math.floor(msg.buyIn) : db.DEFAULT_BUY_IN;
      const bringIn = Math.min(accountChips, Math.max(requested, 0));
      if (bringIn <= 0) return send(ws, { type: 'error', error: 'Not enough chips' });
      db.adjustChips(meta.username, -bringIn);
      const table = lobby.getTable(r.tableId);
      table.defaultBuyIn = db.DEFAULT_BUY_IN;
      const seat = table.findSeat(meta.username);
      if (seat >= 0 && table.seats[seat]) {
        const old = table.seats[seat].stack;
        if (old > 0) db.adjustChips(meta.username, old);
        table.seats[seat].stack = bringIn;
        table.seats[seat].leavePending = false;
        table.seats[seat].connected = true;
      } else {
        table.sit(meta.username, bringIn);
      }
      meta.tableId = String(r.tableId);
      clients.set(ws, meta);
      send(ws, { type: 'joined', tableId: r.tableId, seat: table.findSeat(meta.username), chips: table.serialize(meta.username) });
      broadcastTableState(r.tableId);
      broadcastLobby();
      return;
    }

    case 'sit_out': {
      if (!meta.username || !meta.tableId) return;
      const table = lobby.getTable(meta.tableId);
      if (table) table.sitOut(meta.username, !!msg.value);
      broadcastTableState(meta.tableId);
      return;
    }

    case 'add_chips': {
      if (!meta.username || !meta.tableId) return;
      const table = lobby.getTable(meta.tableId);
      if (!table) return;
      // bust top-up: ensure account can cover a default buy-in, then move it to the table
      db.ensureBalance(meta.username, db.DEFAULT_BUY_IN);
      const account = db.getChips(meta.username);
      const want = Number(msg.amount) > 0 ? Math.floor(msg.amount) : db.DEFAULT_BUY_IN;
      const amount = Math.min(want, account);
      if (amount > 0) {
        db.adjustChips(meta.username, -amount);
        table.addChips(meta.username, amount);
      }
      send(ws, { type: 'chips', chips: db.getChips(meta.username) });
      broadcastTableState(meta.tableId);
      return;
    }

    case 'stats': {
      if (!meta.username) return;
      const since = Number(msg.since) > 0 ? Number(msg.since) : 0;
      send(ws, {
        type: 'stats',
        username: meta.username,
        since,
        session: db.getSessionStats(meta.username, since),
        allTime: db.getStats(meta.username),
        hands: db.getRecentHands(meta.username, 30, since || undefined),
        allHands: db.getRecentHands(meta.username, 30),
      });
      return;
    }

    case 'ping':
      send(ws, { type: 'pong' });
      return;

    default:
      send(ws, { type: 'error', error: 'Unknown message type' });
  }
}

// heartbeat
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);

// empty table GC
setInterval(() => {
  for (const [id, t] of lobby.tables) {
    if (t.occupiedSeats().length === 0 && (t.phase === 'idle' || t.phase === 'hand_over')) {
      if (t._emptySince && Date.now() - t._emptySince > 60000) lobby.onHandComplete(id);
    }
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`Poker server running at http://localhost:${PORT}`);
});
