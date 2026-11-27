/* Dead Chips Anonymous client — vanilla JS, no frameworks */
'use strict';

// ---------- state ----------
let token = localStorage.getItem('poker_token') || null;
let username = null;
let ws = null;
let tableState = null;
let betMode = 'raise'; // 'bet' | 'raise'
let toastTimer = null;
// session start for "this session" profile stats (ms epoch)
let sessionStart = Number(localStorage.getItem('poker_session_start')) || 0;
// last showdown for board highlight / banner (cleared on next hand_start)
let lastShowdown = null;

const $ = (id) => document.getElementById(id);
const SUITS = ['♠', '♥', '♦', '♣'];
const SUIT_CLASS = ['black', 'red', 'red', 'black'];
const RANKS = { 2:'2',3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'10',11:'J',12:'Q',13:'K',14:'A' };

// ---------- helpers ----------
function show(screen) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(screen).classList.add('active');
}

function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, ...body }),
  });
  const data = await res.json().catch(() => ({ error: 'Bad response' }));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function cardEl(card, big) {
  const d = document.createElement('div');
  if (!card) {
    d.className = 'card placeholder' + (big ? ' big' : '');
    return d;
  }
  d.className = 'card ' + SUIT_CLASS[card.suit] + (big ? ' big' : '');
  d.innerHTML = `<span class="rank">${RANKS[card.rank]}</span><span class="suit">${SUITS[card.suit]}</span>`;
  return d;
}

function backCardEl(big) {
  const d = document.createElement('div');
  d.className = 'card back' + (big ? ' big' : '');
  return d;
}

// ---------- auth ----------
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    $('auth-submit').textContent = tab.dataset.tab === 'login' ? 'Log in' : 'Create username';
    $('auth-error').textContent = '';
  });
});

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const isLogin = document.querySelector('.tab.active').dataset.tab === 'login';
  const u = $('auth-username').value.trim();
  const p = $('auth-password').value;
  $('auth-error').textContent = '';
  try {
    const data = await api(isLogin ? '/api/login' : '/api/register', { username: u, password: p });
    token = data.token;
    localStorage.setItem('poker_token', token);
    await enterApp();
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

$('btn-logout').addEventListener('click', async () => {
  try { await api('/api/logout'); } catch {}
  token = null;
  localStorage.removeItem('poker_token');
  if (ws) { ws.close(); ws = null; }
  show('screen-auth');
});

// ---------- websocket ----------
function connectWS() {
  return new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'authed') {
        username = msg.username;
        $('lobby-username').textContent = username;
        setChips(msg.chips);
        if (msg.topUp > 0) showTopUp(msg.topUp);
        if (msg.invite) showInvite(msg.invite);
        renderTables(msg.tables || []);
        resolve();
      } else {
        handleMsg(msg);
      }
    };
    ws.onerror = () => reject(new Error('WebSocket failed'));
    ws.onclose = () => {
      if (tableState) toast('Disconnected from server', true);
    };
  });
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function setChips(n) {
  $('lobby-chips').textContent = Number(n).toLocaleString();
}

function showTopUp(amount) {
  const b = $('topup-banner');
  b.textContent = `You're low on chips — ${amount.toLocaleString()} chips added. Good luck!`;
  b.classList.remove('hidden');
  setTimeout(() => b.classList.add('hidden'), 8000);
  setChips(Number($('lobby-chips').textContent.replace(/[^\d]/g, '')) + amount);
}

function showInvite(inv) {
  const b = $('invite-banner');
  b.innerHTML = `💌 <strong>${esc(inv.from)}</strong> invited you to a table.
    <button class="btn primary" id="btn-accept-inv">Accept</button>
    <button class="btn ghost" id="btn-decline-inv">Dismiss</button>`;
  b.classList.remove('hidden');
  $('btn-accept-inv').onclick = () => {
    send({ type: 'accept_invite', code: inv.code });
    b.classList.add('hidden');
  };
  $('btn-decline-inv').onclick = () => b.classList.add('hidden');
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function handleMsg(msg) {
  switch (msg.type) {
    case 'error':
      toast(msg.error, true);
      break;
    case 'lobby':
      renderTables(msg.tables || []);
      break;
    case 'joined':
      tableState = msg.chips;
      show('screen-table');
      renderTable();
      break;
    case 'left':
      setChips(msg.chips);
      tableState = null;
      show('screen-lobby');
      send({ type: 'list_tables' });
      break;
    case 'table_state':
      tableState = msg;
      renderTable();
      break;
    case 'event':
      handleGameEvent(msg.event);
      break;
    case 'player_joined':
      toast(`${msg.username} joined the table`);
      break;
    case 'player_left':
      toast(`${msg.username} left`);
      break;
    case 'invite_received':
      showInvite({ from: msg.from, code: msg.code });
      break;
    case 'invite_sent':
      toast(`Invite sent to ${msg.to} (code ${msg.code})`);
      $('invite-status').textContent = `Code: ${msg.code} — share it`;
      break;
    case 'chips':
      setChips(msg.chips);
      break;
    case 'stats':
      renderProfile(msg);
      break;
    case 'action':
    case 'hand_start':
    case 'street':
    case 'hand_result':
      // also arrives nested in event; standalone ok
      break;
  }
}

function handleGameEvent(ev) {
  if (!ev) return;
  switch (ev.type) {
    case 'hand_start':
      lastShowdown = null;
      clearBoardHighlight();
      addLog(`— Hand #${ev.handNumber} —`);
      break;
    case 'action': {
      const pretty = { fold:'folds', check:'checks', call:'calls', bet:'bets', raise:'raises', all_in:'ALL-IN', small_blind:'small blind', big_blind:'big blind' };
      addLog(`${ev.username} ${pretty[ev.action] || ev.action}${ev.amount ? ' ' + ev.amount : ''}`);
      break;
    }
    case 'street':
      addLog(ev.street === 'flop' ? '— Flop —' : ev.street === 'turn' ? '— Turn —' : ev.street === 'river' ? '— River —' : '');
      break;
    case 'hand_result':
      if (ev.uncontested) {
        addLog(`${ev.winner} wins ${ev.amount} (uncalled)`);
        toast(`${ev.winner} wins ${ev.amount}`);
        showShowdownBanner({
          winner: ev.winner,
          amount: ev.amount,
          uncontested: true,
        });
      } else {
        lastShowdown = ev;
        const pot0 = (ev.pots && ev.pots[0]) || null;
        const winnerNames = (ev.pots || []).flatMap(p => p.winners.map(w => w.username));
        const winnerHands = (ev.pots || []).map(p => p.winners[0] && p.winners[0].handName).filter(Boolean);
        for (const h of ev.hands || []) {
          if (h.won > 0) addLog(`${h.username} wins ${h.won} with ${h.handName}`);
        }
        const me = (ev.hands || []).find(h => h.username === username);
        if (me) toast(me.won > 0 ? `You win ${me.won}! (${me.handName})` : `You lose — ${me.handName}`, me.won > 0 ? false : true);
        showShowdownBanner({
          winner: [...new Set(winnerNames)].join(', '),
          handName: [...new Set(winnerHands)].join(' / '),
          amount: pot0 ? pot0.potAmount : null,
          me: me || null,
          hands: ev.hands || [],
          pots: ev.pots || [],
          board: ev.board || [],
        });
        highlightBoard(ev);
        // If we busted, offer leave/rebuy after they dismiss the showdown OK
        maybePromptBusted();
      }
      break;
    case 'table_update':
      break;
  }
}

function addLog(line) {
  if (!line) return;
  const el = document.createElement('div');
  el.className = 'log-line';
  el.textContent = line;
  $('log-entries').prepend(el);
  while ($('log-entries').children.length > 60) $('log-entries').lastChild.remove();
}

// ---------- showdown recap banner ----------
function cardMini(c, cls) {
  const d = document.createElement('div');
  d.className = 'card ' + (SUIT_CLASS[c.suit] || 'black') + (cls ? ' ' + cls : '');
  d.innerHTML = `<span class="rank">${RANKS[c.rank]}</span><span class="suit">${SUITS[c.suit]}</span>`;
  return d;
}

function hideShowdownBanner() {
  const modal = $('showdown-modal');
  if (modal) modal.classList.add('hidden');
  const el = $('showdown-banner');
  if (el) el.innerHTML = '';
}

function showShowdownBanner(data) {
  const modal = $('showdown-modal');
  const el = $('showdown-banner');
  if (!modal || !el) return;
  modal.classList.remove('hidden');

  const winnerLine = data.uncontested
    ? `🏆 ${esc(data.winner)} wins ${data.amount} — everyone else folded`
    : `🏆 ${esc(data.winner || '?')} wins${data.handName ? ' with ' + esc(data.handName) : ''}${data.amount != null ? ` (${data.amount})` : ''}`;

  if (data.uncontested) {
    // still show your hole cards as a reminder
    let extraId = '';
    const myCards = (tableState && tableState.mySeat >= 0 &&
      tableState.players[tableState.mySeat] && tableState.players[tableState.mySeat].holeCards) || null;
    if (myCards && myCards.length) {
      extraId = `
      <div class="sd-row">
        <div class="sd-label">Your hand${data.winner ? ` — ${esc(data.winner)} took the pot` : ''}</div>
        <div class="sd-cards" id="sd-my-row"></div>
      </div>`;
    }
    el.innerHTML = `<div class="sd-winner">${winnerLine}</div>${extraId}`;
    if (extraId && myCards && myCards.length) {
      const myRow = $('sd-my-row');
      if (myRow) myCards.forEach(c => myRow.appendChild(cardMini(c)));
    }
    return;
  }

  const board = data.board || [];
  const hands = data.hands || [];
  const key = c => c.rank + '/' + c.suit;
  const usedKeys = arr => {
    const s = new Set();
    (arr || []).forEach(c => s.add(key(c)));
    return s;
  };
  const holeIdxSet = (hand) => {
    const idx = new Set();
    const hole = hand.cards || [];
    const bestKeys = usedKeys(hand.best);
    hole.forEach((c, i) => { if (bestKeys.has(key(c))) idx.add(i); });
    return idx;
  };

  const myHand = hands.find(h => h.username === username) || null;

  // your hole cards even if you folded (not in hands[])
  let myCards = myHand && myHand.cards ? myHand.cards : null;
  if ((!myCards || !myCards.length) && tableState && tableState.mySeat >= 0) {
    const p = tableState.players[tableState.mySeat];
    if (p && p.holeCards && p.holeCards.length) myCards = p.holeCards;
  }

  // every player who won any pot (main + side can differ)
  const winNames = [];
  for (const p of data.pots || []) {
    for (const w of p.winners || []) {
      if (!winNames.includes(w.username)) winNames.push(w.username);
    }
  }
  const winningHands = winNames
    .map(n => hands.find(h => h.username === n && h.best && h.best.length))
    .filter(Boolean);

  const rows = [];

  // 1) All winning hands (main + side pots may differ)
  if (winningHands.length) {
    winningHands.forEach((wh, i) => {
      const label = winningHands.length > 1
        ? `Winning hand ${i + 1} — ${esc(wh.username)}: ${esc(wh.handName)}`
        : `Winning hand — ${esc(wh.username)}: ${esc(wh.handName)}`;
      rows.push(`
        <div class="sd-row">
          <div class="sd-label">${label}</div>
          <div class="sd-cards" id="sd-win-row-${i}"></div>
        </div>`);
    });
  }

  // 2) Board — always when community cards exist
  if (board.length) {
    rows.push(`
      <div class="sd-row">
        <div class="sd-label">Board</div>
        <div class="sd-cards" id="sd-board-row"></div>
      </div>`);
  }

  // 3) ALWAYS your hand + your best (even if you lost / folded)
  if (myCards && myCards.length) {
    const bestText = myHand
      ? `Your best: <strong>${esc(myHand.handName)}</strong>${myHand.won > 0 ? ' — you won!' : ' — you lost'}`
      : 'Your hand';
    rows.push(`
      <div class="sd-row">
        <div class="sd-label">${bestText}</div>
        <div class="sd-cards" id="sd-my-row"></div>
      </div>`);
  }

  // 4) Winner's hole cards (if different from yours / you weren't in showdown)
  const otherWinner = winningHands.find(wh => wh.username !== username && wh.cards && wh.cards.length);
  if (otherWinner && !myHand) {
    rows.push(`
      <div class="sd-row">
        <div class="sd-label">${esc(otherWinner.username)}’s cards — ${esc(otherWinner.handName)}</div>
        <div class="sd-cards" id="sd-hole-row"></div>
      </div>`);
  }

  rows.push(`<div class="sd-legend">Highlighted cards make the best 5</div>`);

  el.innerHTML = `<div class="sd-winner">${winnerLine}</div>${rows.join('')}`;

  // fill winning-hand rows (display only)
  winningHands.forEach((wh, i) => {
    const row = $('sd-win-row-' + i);
    if (row) wh.best.forEach(c => row.appendChild(cardMini(c)));
  });

  // Board highlight: winner's best by default; yours if you won
  const boardRow = $('sd-board-row');
  if (boardRow) {
    let hl = null;
    if (myHand && myHand.won > 0 && myHand.boardUsed) hl = myHand;
    else if (winningHands.length) hl = winningHands[0];
    else if (myHand) hl = myHand;

    const hlIdx = new Set((hl && hl.boardUsed) || []);
    const hlKeys = usedKeys(hl && hl.best);
    board.forEach((c, i) => {
      const on = hl && hl.boardUsed && hl.boardUsed.length
        ? hlIdx.has(i)
        : hlKeys.has(key(c));
      boardRow.appendChild(cardMini(c, on ? 'in-best' : ''));
    });
  }

  // Your cards row — always when we have them; highlight if we know best
  const myRow = $('sd-my-row');
  if (myRow) {
    if (myHand && myHand.best && myHand.best.length) {
      const idx = holeIdxSet(myHand);
      myCards.forEach((c, i) => {
        myRow.appendChild(cardMini(c, idx.has(i) ? 'in-best' : ''));
      });
    } else {
      myCards.forEach(c => myRow.appendChild(cardMini(c)));
    }
  }

  const holeRow = $('sd-hole-row');
  if (holeRow && otherWinner) {
    const idx = holeIdxSet(otherWinner);
    (otherWinner.cards || []).forEach((c, i) => {
      holeRow.appendChild(cardMini(c, idx.has(i) ? 'in-best' : ''));
    });
  }
}

// OK dismisses the showdown modal
const sdOk = $('btn-showdown-ok');
if (sdOk) {
  sdOk.onclick = () => {
    hideShowdownBanner();
    clearBoardHighlight();
    lastShowdown = null;
    // if we had zero chips, follow up with leave/rebuy prompt
    if (bustedAfterHand) {
      bustedAfterHand = false;
      setTimeout(showBustPrompt, 150);
    }
  };
}

// ---------- bust (all-in and lose) ----------
let bustedAfterHand = false;

function myStackNow() {
  if (!tableState || tableState.mySeat < 0) return null;
  const p = tableState.players[tableState.mySeat];
  return p ? p.stack : null;
}

function maybePromptBusted() {
  const stack = myStackNow();
  const bb = tableState ? tableState.bigBlind : 20;
  if (stack != null && stack < bb) bustedAfterHand = true;
}

function showBustPrompt() {
  const stack = myStackNow() || 0;
  const bb = tableState ? tableState.bigBlind : 20;
  const modal = $('showdown-modal');
  const el = $('showdown-banner');
  if (!modal || !el) return;

  el.innerHTML = `
    <div class="sd-winner">💸 You're out of chips</div>
    <div class="sd-sub">You have ${stack} — need at least ${bb} for the big blind.</div>
    <div class="sd-legend">Leave the table, or top up and keep playing.</div>
    <div class="bust-actions">
      <button class="btn primary" id="btn-bust-leave">Leave table</button>
      <button class="btn" id="btn-bust-rebuy">Top up &amp; stay</button>
    </div>`;
  modal.classList.remove('hidden');

  const leaveBtn = $('btn-bust-leave');
  const rebuyBtn = $('btn-bust-rebuy');
  if (leaveBtn) {
    leaveBtn.onclick = () => {
      hideShowdownBanner();
      lastShowdown = null;
      send({ type: 'leave' });
      setTimeout(() => {
        if ($('screen-table').classList.contains('active')) {
          tableState = null;
          show('screen-lobby');
          send({ type: 'list_tables' });
        }
      }, 1500);
    };
  }
  if (rebuyBtn) {
    rebuyBtn.onclick = () => {
      // pull default buy-in from account (server tops up if needed via add_chips path)
      send({ type: 'add_chips', amount: 10000 });
      hideShowdownBanner();
      lastShowdown = null;
      toast('Top-up requested — rebuying…');
      // if account was empty, server ensureBalance isn't called by add_chips;
      // fallback: leave and rejoin would top up; try a second add after a beat
      setTimeout(() => send({ type: 'add_chips', amount: 10000 }), 400);
    };
  }
}

function clearBoardHighlight() {
  document.querySelectorAll('#board .card').forEach(c => {
    c.classList.remove('in-best', 'in-best-winner');
  });
}

function highlightBoard(ev) {
  if (!ev || !ev.hands) return;
  const boardCards = $('board').children;
  // prefer highlighting YOUR best-5 board cards; else the winner's
  let target = ev.hands.find(h => h.username === username && h.boardUsed && h.boardUsed.length);
  let isWinner = !!(target && target.won > 0);
  if (!target) {
    target = ev.hands.find(h => h.won > 0 && h.boardUsed);
    isWinner = true;
  }
  if (!target || !target.boardUsed) return;
  clearBoardHighlight();
  for (const i of target.boardUsed) {
    const card = boardCards[i];
    if (card) card.classList.add(isWinner ? 'in-best-winner' : 'in-best');
  }
}

// ---------- lobby ----------
function renderTables(tables) {
  const body = $('table-list-body');
  if (!tables.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">No tables yet — Quick seat, Solo vs AI, or create one.</td></tr>';
    return;
  }
  body.innerHTML = tables.map(t => {
    const who = t.bots > 0
      ? `${t.humans} human${t.humans === 1 ? '' : 's'} · ${t.bots} AI`
      : `${t.players}/${t.maxPlayers}`;
    return `
    <tr>
      <td>${esc(t.name)}${t.bots > 0 ? ' 🤖' : ''}</td>
      <td>${t.smallBlind}/${t.bigBlind}</td>
      <td>${who}</td>
      <td>${t.inHand ? 'In hand' : 'Waiting'}</td>
      <td><button class="btn primary btn-join" data-id="${t.id}">Join</button></td>
    </tr>`;
  }).join('');
  body.querySelectorAll('.btn-join').forEach(b => {
    b.onclick = () => send({ type: 'join', tableId: b.dataset.id });
  });
}

$('btn-quick').onclick = () => send({ type: 'join' });
$('btn-solo').onclick = () => {
  $('solo-form').classList.toggle('hidden');
  $('create-form').classList.add('hidden');
  $('join-form').classList.add('hidden');
};
$('btn-do-solo').onclick = () => {
  const [sb, bb] = $('solo-blinds').value.split('/').map(Number);
  const bots = Number($('solo-bots').value);
  send({ type: 'join', create: true, smallBlind: sb, bigBlind: bb, bots, name: 'Solo table' });
};
$('btn-create').onclick = () => {
  $('create-form').classList.toggle('hidden');
  $('solo-form').classList.add('hidden');
  $('join-form').classList.add('hidden');
};
$('btn-join-code').onclick = () => {
  $('join-form').classList.toggle('hidden');
  $('create-form').classList.add('hidden');
  $('solo-form').classList.add('hidden');
};
$('btn-do-create').onclick = () => {
  const [sb, bb] = $('create-blinds').value.split('/').map(Number);
  const bots = Number($('create-bots').value) || 0;
  send({
    type: 'join', create: true,
    name: $('create-name').value.trim() || undefined,
    smallBlind: sb, bigBlind: bb, bots,
  });
};
$('btn-do-join').onclick = () => {
  send({ type: 'accept_invite', code: $('join-code').value.trim() });
};

$('btn-stats').onclick = () => openProfile();
$('stats-close').onclick = () => $('stats-modal').classList.add('hidden');
const btnProfileTable = $('btn-profile-table');
if (btnProfileTable) btnProfileTable.onclick = () => openProfile();

// profile tabs
document.querySelectorAll('[data-ptab]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-ptab]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.ptab;
    $('profile-session').classList.toggle('hidden', tab !== 'session');
    $('profile-alltime').classList.toggle('hidden', tab !== 'alltime');
  });
});

function ensureSessionStart() {
  if (!sessionStart) {
    sessionStart = Date.now();
    localStorage.setItem('poker_session_start', String(sessionStart));
  }
  return sessionStart;
}

function openProfile() {
  ensureSessionStart();
  send({ type: 'stats', since: sessionStart });
}

function statsGrid(stats) {
  if (!stats || !stats.handsPlayed) {
    return '<p class="lose" style="margin:8px 0">No hands yet in this period.</p>';
  }
  return `
    <div class="stats-grid">
      <div class="stat-cell"><div class="val">${stats.handsPlayed}</div><div class="lbl">Hands</div></div>
      <div class="stat-cell"><div class="val">${stats.handsWon}</div><div class="lbl">Won</div></div>
      <div class="stat-cell"><div class="val">${stats.vpip}%</div><div class="lbl">VPIP</div></div>
      <div class="stat-cell"><div class="val">${stats.pfr}%</div><div class="lbl">PFR</div></div>
      <div class="stat-cell"><div class="val">${stats.aggression}</div><div class="lbl">Aggr/hand</div></div>
      <div class="stat-cell"><div class="val">${stats.foldRate}%</div><div class="lbl">Fold rate</div></div>
      <div class="stat-cell"><div class="val">${stats.avgContrib}</div><div class="lbl">Avg contrib</div></div>
      <div class="stat-cell"><div class="val">${(stats.biggestPot || 0).toLocaleString()}</div><div class="lbl">Biggest pot</div></div>
      <div class="stat-cell"><div class="val">${(stats.chipsWon || 0).toLocaleString()}</div><div class="lbl">Net chips</div></div>
    </div>`;
}

function handsList(hands, emptyMsg) {
  if (!hands || !hands.length) {
    return `<p class="lose">${emptyMsg || 'No hands yet.'}</p>`;
  }
  return hands.map(h => {
    const cards = (h.cards || []).map(c => RANKS[c.rank] + SUITS[c.suit]).join(' ');
    const won = h.won > 0;
    const label = won ? `+${h.won}` : (h.result === 'fold' ? 'folded' : h.result || '—');
    return `
      <div class="hand-row">
        <span>T${h.tableId} · #${h.handNumber} · ${cards}</span>
        <span class="${won ? 'win' : 'lose'}">${label}</span>
      </div>`;
  }).join('');
}

// ---------- profile modal ----------
function renderProfile(data) {
  const uname = data.username || username || '';
  const su = $('profile-user');
  if (su) su.textContent = uname ? `· ${uname}` : '';

  const sessionBody = $('session-stats-body');
  const allBody = $('alltime-stats-body');
  if (sessionBody) sessionBody.innerHTML = statsGrid(data.session);
  if (allBody) allBody.innerHTML = statsGrid(data.allTime);

  const sh = $('session-hands');
  if (sh) sh.innerHTML = handsList(data.hands, 'No hands yet this session.');

  const rh = $('recent-hands');
  if (rh) rh.innerHTML = handsList(data.allHands, 'No hands in history yet.');

  $('stats-modal').classList.remove('hidden');
}

// legacy name used by ws handler
function renderStats(stats, hands) {
  renderProfile({
    session: stats,
    allTime: stats,
    hands,
    allHands: hands,
    username,
  });
}

// ---------- win % (learning, approximate — mirrors server lookups) ----------
function preflopStrengthClient(hole) {
  function pairGroup(rank) {
    if (rank >= 13) return 1;
    if (rank >= 11) return 2;
    if (rank >= 10) return 3;
    if (rank >= 9) return 4;
    if (rank >= 7) return 5;
    if (rank >= 6) return 6;
    if (rank >= 4) return 7;
    return 8;
  }
  function nonpairGroup(hi, lo, suited) {
    const gap = hi - lo;
    if (hi === 14 && lo === 13) return suited ? 2 : 3;
    if (hi === 14 && lo === 12) return suited ? 3 : 4;
    if (hi === 14 && lo === 11) return suited ? 4 : 5;
    if (hi === 14 && lo === 10) return suited ? 4 : 6;
    if (hi === 13 && lo === 12) return suited ? 3 : 4;
    if (hi === 13 && lo === 11) return suited ? 4 : 5;
    if (hi === 12 && lo === 11) return suited ? 4 : 5;
    if (hi === 12 && lo === 10) return suited ? 5 : 6;
    if (hi === 11 && lo === 10) return suited ? 5 : 6;
    if (hi >= 10 && lo >= 8) return gap <= 2 ? (suited ? 5 : 6) : (suited ? 6 : 7);
    if (hi >= 9 && lo >= 7 && gap <= 3) return suited ? 6 : 7;
    if (suited) {
      if (hi === 14 && lo >= 2 && lo <= 5) return 7;
      if (gap <= 1 && hi >= 7) return 6;
      if (hi >= 8) return 7;
      return 8;
    }
    if (gap <= 1 && hi >= 9) return 7;
    return 8;
  }
  const GROUP = [0, 0.95, 0.85, 0.74, 0.64, 0.54, 0.44, 0.34, 0.2];
  let a = hole[0], b = hole[1];
  if (a.rank < b.rank || (a.rank === b.rank && a.suit < b.suit)) [a, b] = [b, a];
  if (a.rank === b.rank) return GROUP[pairGroup(a.rank)];
  return GROUP[nonpairGroup(a.rank, b.rank, a.suit === b.suit)];
}

function categoryFromCards(cards) {
  // minimal 5–7 card category detector for UI (pairs…straight flush)
  const ranks = cards.map(c => c.rank);
  const suits = cards.map(c => c.suit);
  const count = {};
  for (const r of ranks) count[r] = (count[r] || 0) + 1;
  const counts = Object.values(count).sort((x, y) => y - x);
  const uniq = [...new Set(ranks)].sort((x, y) => x - y);
  // wheel
  const hasA = uniq.includes(14);
  const wheelSet = hasA ? [...uniq, 1].sort((x, y) => x - y) : uniq;
  function straight(list) {
    let run = 1;
    for (let i = 1; i < list.length; i++) {
      if (list[i] === list[i - 1] + 1) { run++; if (run >= 5) return true; }
      else if (list[i] !== list[i - 1]) run = 1;
    }
    return false;
  }
  const suitCount = [0, 0, 0, 0];
  for (const s of suits) suitCount[s]++;
  const flush = suitCount.some(n => n >= 5);
  const st = straight(uniq) || straight(wheelSet);
  if (flush && st) return 8;
  if (counts[0] === 4) return 7;
  if (counts[0] === 3 && counts[1] >= 2) return 6;
  if (flush) return 5;
  if (st) return 4;
  if (counts[0] === 3) return 3;
  if (counts[0] === 2 && counts[1] >= 2) return 2;
  if (counts[0] === 2) return 1;
  return 0;
}

const CAT_BASE = [0.18, 0.38, 0.58, 0.72, 0.80, 0.86, 0.91, 0.96, 0.99];

function detectDrawClient(hole, board) {
  const result = { outs: 0, flushDraw: false, openEnded: false, gutshot: false };
  if (!board || board.length < 3 || board.length >= 5) return result;
  const all = [...hole, ...board];
  const suitCount = [0, 0, 0, 0];
  for (const c of all) suitCount[c.suit]++;
  result.flushDraw = suitCount.some(n => n === 4);
  const ranks = new Set(all.map(c => c.rank));
  if (ranks.has(14)) ranks.add(1);
  let open = false, gut = false;
  let made = false;
  const sorted = [...ranks].sort((a, b) => a - b);
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] + 1) { run++; if (run >= 5) made = true; }
    else if (sorted[i] !== sorted[i - 1]) run = 1;
  }
  if (!made) {
    for (let start = 1; start <= 10; start++) {
      const win = [start, start + 1, start + 2, start + 3, start + 4];
      const present = win.filter(r => ranks.has(r));
      if (present.length === 4) {
        const missing = win.find(r => !ranks.has(r));
        if (missing === win[0] || missing === win[4]) open = true;
        else gut = true;
      }
    }
  }
  result.openEnded = open;
  result.gutshot = gut;
  let outs = 0;
  if (result.flushDraw) outs += 9;
  if (open) outs += 8;
  else if (gut) outs += 4;
  result.outs = outs;
  return result;
}

function estimateWinPctClient(hole, board) {
  if (!hole || hole.length < 2) return 0;
  if (!board || !board.length) return preflopStrengthClient(hole);
  const cat = categoryFromCards([...hole, ...board]);
  let made = CAT_BASE[cat];
  const draw = detectDrawClient(hole, board);
  const cardsLeft = 5 - board.length;
  let improve = 0;
  if (cardsLeft > 0 && draw.outs > 0) {
    const rem = 52 - hole.length - board.length;
    improve = 1 - Math.pow(1 - Math.min(draw.outs, rem) / rem, cardsLeft);
  }
  let pct = made;
  if (made < 0.7 && improve > 0) pct = made * 0.62 + improve * 0.38;
  return Math.max(0.02, Math.min(0.97, pct));
}

function updateWinPct(ts) {
  const line = $('winpct-line');
  if (!line) return;
  const show = $('show-winpct') && $('show-winpct').checked;
  const me = ts.mySeat >= 0 ? ts.players[ts.mySeat] : null;
  const inHand = me && me.holeCards && !me.folded &&
    ts.phase !== 'idle' && ts.phase !== 'hand_over';

  if (!show || !inHand) {
    line.classList.add('hidden');
    line.textContent = '';
    return;
  }
  const pct = estimateWinPctClient(me.holeCards, ts.board || []);
  const draw = detectDrawClient(me.holeCards, ts.board || []);
  const drawNote = draw.outs > 0 && (ts.board || []).length < 5
    ? ` · draw ~${draw.outs} outs${draw.flushDraw ? ' (flush)' : draw.openEnded ? ' (open-ended)' : draw.gutshot ? ' (gutshot)' : ''}`
    : '';
  const note = (ts.board || []).length === 0
    ? ' preflop vs random'
    : ' vs random hand (estimate)';
  line.innerHTML = `Win ≈ ${Math.round(pct * 100)}%<span class="winpct-sub">approx${note}${drawNote}</span>`;
  line.classList.remove('hidden');
}

// ---------- table UI ----------
$('btn-back').onclick = () => {
  if (!ws || ws.readyState !== 1) {
    tableState = null;
    show('screen-lobby');
    toast('Disconnected — back to lobby', true);
    return;
  }
  send({ type: 'leave' });
  // if server never acks, don't strand the user on the table screen
  setTimeout(() => {
    if ($('screen-table').classList.contains('active')) {
      tableState = null;
      show('screen-lobby');
      send({ type: 'list_tables' });
    }
  }, 2000);
};

// win% checkbox (recommended for learning)
const winpctCb = $('show-winpct');
if (winpctCb) {
  const saved = localStorage.getItem('poker_show_winpct');
  winpctCb.checked = saved !== '0'; // default on
  winpctCb.addEventListener('change', () => {
    localStorage.setItem('poker_show_winpct', winpctCb.checked ? '1' : '0');
    if (tableState) updateWinPct(tableState);
  });
}

// hand rankings panel (left) — collapse/expand
const ranksPanel = $('hand-ranks');
if (ranksPanel) {
  const saved = localStorage.getItem('poker_ranks_collapsed');
  if (saved === '1') ranksPanel.classList.add('collapsed');
  $('ranks-toggle').onclick = () => {
    ranksPanel.classList.toggle('collapsed');
    localStorage.setItem(
      'poker_ranks_collapsed',
      ranksPanel.classList.contains('collapsed') ? '1' : '0'
    );
  };
}

$('btn-invite').onclick = () => {
  const u = $('invite-username').value.trim();
  if (!u) return toast('Enter a username', true);
  send({ type: 'invite', username: u });
};

// seat positions around oval (percent coordinates on felt)
const SEAT_POS = [
  { x: 50, y: 90 },  // 0 bottom
  { x: 11, y: 72 },  // 1 lower-left
  { x: 11, y: 22 },  // 2 upper-left
  { x: 50, y: 8 },   // 3 top
  { x: 89, y: 22 },  // 4 upper-right
  { x: 89, y: 72 },  // 5 lower-right
];

function renderTable() {
  if (!tableState) return;
  const ts = tableState;
  $('table-name').textContent = ts.name;
  $('table-blinds').textContent = `${ts.smallBlind}/${ts.bigBlind} NLHE`;
  $('table-handno').textContent = ts.handNumber > 0 ? `Hand #${ts.handNumber}` : 'Waiting for players…';

  // board
  const board = $('board');
  board.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    board.appendChild(ts.board && ts.board[i] ? cardEl(ts.board[i], true) : cardEl(null, true));
  }

  // pot estimate
  let pot = 0;
  for (const p of ts.players) if (p) pot += p.totalContributed || 0;
  $('pot-display').textContent = `Pot: ${pot}`;

  const phaseLabel = {
    idle: 'Waiting', preflop: 'Pre-flop', flop: 'Flop', turn: 'Turn',
    river: 'River', showdown: 'Showdown', hand_over: 'Hand complete',
  }[ts.phase] || ts.phase;
  $('street-label').textContent = phaseLabel;
  updateWinPct(ts);
  // re-apply showdown highlights after board re-render
  if (lastShowdown && (ts.phase === 'showdown' || ts.phase === 'hand_over')) {
    highlightBoard(lastShowdown);
  }

  // seats
  const seatsEl = $('seats');
  seatsEl.innerHTML = '';
  ts.players.forEach((p, i) => {
    if (!p) return;
    const pos = SEAT_POS[i % 6];
    const div = document.createElement('div');
    div.className = 'seat';
    if (p.isActing) div.classList.add('active-turn');
    if (p.username === username) div.classList.add('me');
    if (p.folded && ts.phase !== 'idle' && ts.phase !== 'hand_over') div.classList.add('folded');
    div.style.left = pos.x + '%';
    div.style.top = pos.y + '%';

    const cards = document.createElement('div');
    cards.className = 'cards';
    if (p.holeCards) {
      p.holeCards.forEach(c => cards.appendChild(cardEl(c)));
    } else if (p.inHand || (ts.phase !== 'idle' && !p.folded && ts.handNumber > 0)) {
      cards.appendChild(backCardEl());
      cards.appendChild(backCardEl());
    }

    div.innerHTML = `
      <div class="name">${p.isBot ? '🤖 ' : ''}${esc(p.username)}${p.isButton ? '<span class="button-chip">D</span>' : ''}</div>
      <div class="stack">${p.stack.toLocaleString()}</div>
      <div class="status">${statusText(p)}</div>
    `;
    div.appendChild(cards);
    if (p.totalContributed > 0 && !p.folded && ts.phase !== 'idle' && ts.phase !== 'hand_over') {
      const bet = document.createElement('div');
      bet.className = 'bet-chip';
      bet.textContent = p.totalContributed;
      div.appendChild(bet);
    }
    seatsEl.appendChild(div);
  });

  renderActions();
}

function statusText(p) {
  if (p.folded) return 'folded';
  if (p.allIn) return 'ALL-IN';
  if (p.isActing) return p.isBot ? 'thinking… 🤖' : 'thinking…';
  if (p.lastAction) return p.lastAction.replace('_', ' ');
  if (p.sittingOut) return 'sitting out';
  if (!p.connected && !p.isBot) return 'offline';
  if (p.persona && p.isBot) return p.persona;
  return '';
}

function myPlayer() {
  if (!tableState) return null;
  return tableState.players[tableState.mySeat] || null;
}

function renderActions() {
  const ts = tableState;
  const me = myPlayer();
  const bar = $('main-actions');
  const betCtrl = $('bet-controls');
  const myTurn = me && ts && me.isActing &&
    ts.phase !== 'idle' && ts.phase !== 'hand_over' && ts.phase !== 'showdown';

  const ids = ['btn-fold', 'btn-check', 'btn-call', 'btn-raise', 'btn-allin'];
  ids.forEach(id => { $(id).disabled = true; });
  betCtrl.classList.add('hidden');
  if (!myTurn) return;

  const toCall = ts.currentBet - (me.streetContrib || 0);
  const bbOption = toCall <= 0 && ts.currentBet > 0;
  const canCheck = toCall <= 0;
  const stack = me.stack;

  $('btn-fold').disabled = false;
  $('btn-check').disabled = !canCheck;
  $('btn-call').disabled = toCall <= 0 || stack <= 0;
  $('btn-call').textContent = toCall <= 0 ? 'Call' : `Call ${Math.min(toCall, stack)}`;
  // can raise into empty street (bet) or over current bet / BB option
  $('btn-raise').disabled = stack <= Math.max(0, toCall);
  $('btn-allin').disabled = stack <= 0;

  $('btn-fold').onclick = () => send({ type: 'action', action: 'fold' });
  $('btn-check').onclick = () => send({ type: 'action', action: 'check' });
  $('btn-call').onclick = () => send({ type: 'action', action: 'call' });
  $('btn-allin').onclick = () => send({ type: 'action', action: 'allin' });
  $('btn-raise').onclick = () => {
    betCtrl.classList.remove('hidden');
    setupBetSlider(toCall, stack);
  };
}

function potEstimate() {
  let pot = 0;
  for (const p of tableState.players) if (p) pot += p.totalContributed || 0;
  return pot;
}

function setupBetSlider(toCall, stack) {
  const ts = tableState;
  const me = myPlayer();
  // BB option: toCall===0 but currentBet>0 → still a raise over the blind
  const bbOption = toCall <= 0 && ts.currentBet > 0;
  const isRaise = toCall > 0 || bbOption;
  const minRaiseTo = isRaise ? ts.currentBet + ts.minRaise : ts.bigBlind;
  const maxTo = me.streetContrib + stack;
  const slider = $('bet-slider');
  const input = $('bet-input');
  betMode = isRaise ? 'raise' : 'bet';

  slider.min = Math.min(minRaiseTo, maxTo);
  slider.max = maxTo;
  slider.value = Math.min(Math.max(minRaiseTo, slider.min), maxTo);
  input.min = slider.min;
  input.max = maxTo;
  input.value = slider.value;
  $('btn-bet-confirm').textContent = isRaise ? 'Raise' : 'Bet';

  slider.oninput = () => { input.value = slider.value; };
  input.oninput = () => { slider.value = input.value; };

  document.querySelectorAll('[data-bet]').forEach(b => {
    b.onclick = () => {
      const kind = b.dataset.bet;
      const pot = potEstimate();
      let v;
      if (kind === 'min') v = Number(slider.min);
      else if (kind === 'max') v = Number(slider.max);
      else if (kind === 'half') v = me.streetContrib + Math.floor((pot + toCall) / 2);
      else v = me.streetContrib + Math.floor(pot + toCall);
      v = Math.max(Number(slider.min), Math.min(Number(slider.max), v));
      slider.value = v; input.value = v;
    };
  });
}

$('btn-bet-confirm').onclick = () => {
  const amount = Math.floor(Number($('bet-input').value));
  if (!Number.isFinite(amount)) return toast('Invalid amount', true);
  send({ type: 'action', action: betMode, amount });
  $('bet-controls').classList.add('hidden');
};

// ---------- stats modal ----------
function renderStats(stats, hands) {
  const body = $('stats-body');
  body.innerHTML = `
    <div class="stats-grid">
      <div class="stat-cell"><div class="val">${stats.handsPlayed}</div><div class="lbl">Hands</div></div>
      <div class="stat-cell"><div class="val">${stats.handsWon}</div><div class="lbl">Won</div></div>
      <div class="stat-cell"><div class="val">${stats.vpip}%</div><div class="lbl">VPIP</div></div>
      <div class="stat-cell"><div class="val">${stats.pfr}%</div><div class="lbl">PFR</div></div>
      <div class="stat-cell"><div class="val">${stats.aggression}</div><div class="lbl">Aggr/hand</div></div>
      <div class="stat-cell"><div class="val">${stats.foldRate}%</div><div class="lbl">Fold rate</div></div>
      <div class="stat-cell"><div class="val">${stats.avgContrib}</div><div class="lbl">Avg contrib</div></div>
      <div class="stat-cell"><div class="val">${stats.biggestPot.toLocaleString()}</div><div class="lbl">Biggest pot</div></div>
      <div class="stat-cell"><div class="val">${stats.chipsWon.toLocaleString()}</div><div class="lbl">Net chips</div></div>
    </div>
    <p style="color:var(--muted);font-size:12px">Aggregated from per-hand summaries — one compact row per hand you play.</p>
  `;
  const recent = $('recent-hands');
  recent.innerHTML = (hands || []).map(h => `
    <div class="hand-row">
      <span>#${h.handNumber} · ${h.cards.map(c => RANKS[c.rank] + SUITS[c.suit]).join(' ')}</span>
      <span class="${h.won > 0 ? 'win' : 'lose'}">${h.won > 0 ? '+' + h.won : h.result}</span>
    </div>
  `).join('') || '<p class="lose">No hands yet.</p>';
  $('stats-modal').classList.remove('hidden');
}

// ---------- boot ----------
async function enterApp() {
  try {
    ensureSessionStart();
    await connectWS();
    show('screen-lobby');
  } catch (e) {
    toast('Could not connect to server', true);
    localStorage.removeItem('poker_token');
    token = null;
    show('screen-auth');
  }
}

(async function boot() {
  if (token) {
    try {
      const me = await api('/api/me');
      username = me.username;
      setChips(me.chips);
      if (me.topUp > 0) showTopUp(me.topUp);
      await enterApp();
      return;
    } catch {
      localStorage.removeItem('poker_token');
      token = null;
    }
  }
  show('screen-auth');
})();
