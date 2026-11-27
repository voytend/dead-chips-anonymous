'use strict';
// E2E: two clients play a hand over WebSocket. Run: node test/e2e.js
const WebSocket = require('ws');
const http = require('http');

const BASE = 'http://localhost:3000';
const WS_URL = 'ws://localhost:3000';

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function client(name) {
  const c = { name, ws: null, token: null, state: null, events: [], waiters: [], seen: new Map() };
  c.connect = () => new Promise((resolve, reject) => {
    c.ws = new WebSocket(WS_URL);
    c.ws.on('open', () => resolve());
    c.ws.on('error', reject);
    c.ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      // latch latest of each type so waiters registered late still see it
      c.seen.set(msg.type, msg);
      if (msg.type === 'table_state') c.state = msg;
      if (msg.type === 'event') c.events.push(msg.event);
      if (msg.type === 'joined') c.state = msg.chips;
      c.waiters = c.waiters.filter(w => {
        if (w.pred(msg)) { w.resolve(msg); return false; }
        return true;
      });
    });
  });
  c.send = obj => c.ws.send(JSON.stringify(obj));
  c.waitFor = (pred, ms = 8000) => new Promise((resolve, reject) => {
    // if a already-seen message matches, resolve immediately
    for (const msg of c.seen.values()) {
      if (pred(msg)) { resolve(msg); return; }
    }
    // also scan recent events for event-type preds
    for (const ev of c.events) {
      if (pred({ type: 'event', event: ev })) { resolve({ type: 'event', event: ev }); return; }
    }
    const t = setTimeout(() => reject(new Error(c.name + ' timeout waiting')), ms);
    c.waiters.push({
      pred,
      resolve: m => { clearTimeout(t); resolve(m); },
    });
  });
  c.action = (name, amount) => c.send({ type: 'action', action: name, amount });
  return c;
}

async function main() {
  const alice = client('alice');
  const bob = client('bob');
  const suffix = Date.now().toString(36).slice(-5);

  const registerOrLogin = async (username, password) => {
    let r = await post('/api/register', { username, password });
    if (!r.body.ok && /taken/i.test(r.body.error || '')) {
      r = await post('/api/login', { username, password });
    }
    return r;
  };

  const ra = await registerOrLogin('alice_' + suffix, 'pass123');
  const rb = await registerOrLogin('bob_' + suffix, 'pass123');
  if (!ra.body.ok) throw new Error('alice register: ' + JSON.stringify(ra.body));
  if (!rb.body.ok) throw new Error('bob register: ' + JSON.stringify(rb.body));
  alice.token = ra.body.token;
  bob.token = rb.body.token;
  alice.username = 'alice_' + suffix;
  bob.username = 'bob_' + suffix;
  console.log('✓ both registered');

  await alice.connect();
  await bob.connect();
  alice.send({ type: 'auth', token: alice.token });
  bob.send({ type: 'auth', token: bob.token });
  await alice.waitFor(m => m.type === 'authed');
  await bob.waitFor(m => m.type === 'authed');
  console.log('✓ both authenticated');

  // alice creates private table
  alice.send({ type: 'join', create: true, name: 'E2E Table', smallBlind: 10, bigBlind: 20 });
  const joinedA = await alice.waitFor(m => m.type === 'joined');
  console.log('✓ alice created table', joinedA.tableId);

  // invite bob
  alice.send({ type: 'invite', username: bob.username });
  const inv = await alice.waitFor(m => m.type === 'invite_sent');
  console.log('✓ invite sent', inv.code);

  bob.send({ type: 'accept_invite', code: inv.code });
  const joinedB = await bob.waitFor(m => m.type === 'joined');
  console.log('✓ bob joined table', joinedB.tableId);

  // wait for hand start (3s timer)
  console.log('  waiting for hand to deal…');
  await alice.waitFor(m => m.type === 'event' && m.event && m.event.type === 'hand_start', 10000);
  console.log('✓ hand started');

  // poll until preflop action available (state may have arrived with hand_start)
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const st = alice.state;
    if (st && st.phase === 'preflop' && st.actionSeat >= 0) break;
    await new Promise(r => setTimeout(r, 100));
  }
  if (!alice.state || alice.state.phase !== 'preflop' || alice.state.actionSeat < 0) {
    console.error('✗ no preflop action; state=', alice.state && {
      phase: alice.state.phase, actionSeat: alice.state.actionSeat,
    });
    process.exit(1);
  }
  console.log('✓ preflop action available, actor seat =', alice.state.actionSeat);

  // play out: both check/call until hand over
  let steps = 0;
  while (steps++ < 100) {
    const st = alice.state;
    if (!st || st.phase === 'hand_over' || st.phase === 'idle') break;

    // whoever is acting
    const actorSeat = st.actionSeat;
    if (actorSeat < 0) {
      await new Promise(r => setTimeout(r, 100));
      continue;
    }
    const actor = st.players[actorSeat];
    if (!actor) { await new Promise(r => setTimeout(r, 100)); continue; }

    const clientRef = actor.username === alice.username ? alice : bob;
    const me = clientRef.state.players[clientRef.state.mySeat];
    const toCall = clientRef.state.currentBet - (me ? (me.streetContrib || 0) : 0);

    if (toCall > 0) clientRef.action('call');
    else clientRef.action('check');

    // wait for state change
    await new Promise(r => setTimeout(r, 150));
    // refresh: wait for any new table_state
    await Promise.race([
      clientRef.waitFor(m => m.type === 'table_state', 3000).catch(() => {}),
      new Promise(r => setTimeout(r, 300)),
    ]);
  }

  // wait for hand_result
  const result = await alice.waitFor(m =>
    m.type === 'event' && m.event && m.event.type === 'hand_result', 15000
  ).catch(e => null);

  if (result) {
    console.log('✓ hand completed:', JSON.stringify(result.event).slice(0, 200));
  } else {
    // maybe already in events
    const hr = alice.events.find(e => e.type === 'hand_result');
    if (hr) console.log('✓ hand completed (from buffer):', JSON.stringify(hr).slice(0, 200));
    else {
      console.error('✗ no hand_result; phase=', alice.state && alice.state.phase, 'actionSeat=', alice.state && alice.state.actionSeat);
      console.error('events:', alice.events.map(e => e.type));
      process.exit(1);
    }
  }

  // verify stats recorded
  const stats = await post('/api/stats', { token: alice.token });
  console.log('✓ alice stats:', JSON.stringify(stats.body.stats));
  if (stats.body.stats.handsPlayed < 1) {
    console.error('✗ expected handsPlayed >= 1');
    process.exit(1);
  }

  // leave table
  alice.send({ type: 'leave' });
  await alice.waitFor(m => m.type === 'left', 5000).catch(() => {});
  console.log('✓ alice left table');

  console.log('\nE2E PASSED');
  process.exit(0);
}

main().catch(e => {
  console.error('E2E FAILED:', e);
  process.exit(1);
});
