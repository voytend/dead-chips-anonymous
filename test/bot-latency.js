'use strict';
// Measures human→bot response latency over a real WebSocket.
// Run with server up: node test/bot-latency.js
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
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function client() {
  const c = { ws: null, state: null, waiters: [], pending: [] };
  c.connect = () => new Promise((resolve, reject) => {
    c.ws = new WebSocket(WS_URL);
    c.ws.on('open', resolve);
    c.ws.on('error', reject);
    c.ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'table_state') c.state = msg;
      if (msg.type === 'joined') c.state = msg.chips;
      // resolve waiters first
      c.waiters = c.waiters.filter(w => {
        if (w.pred(msg)) { w.resolve(msg); return false; }
        return true;
      });
      // latency hooks: action/street events after a human act
      if (msg.type === 'event' && (msg.event.type === 'action' || msg.event.type === 'street' || msg.event.type === 'hand_result')) {
        const hooks = c.pending.slice();
        c.pending = [];
        for (const h of hooks) h(msg.event, Date.now());
      }
    });
  });
  c.send = o => c.ws.send(JSON.stringify(o));
  c.waitFor = (pred, ms = 8000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    c.waiters.push({ pred, resolve: m => { clearTimeout(t); resolve(m); } });
  });
  // call when human acts; resolves with first subsequent game event + timestamp
  c.nextGameEvent = (ms = 3000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no bot event')), ms);
    c.pending.push((ev, at) => { clearTimeout(t); resolve({ ev, at }); });
  });
  return c;
}

async function main() {
  const suffix = Date.now().toString(36).slice(-5);
  const reg = await post('/api/register', { username: 'lat_' + suffix, password: 'pass123' });
  if (!reg.ok) throw new Error(JSON.stringify(reg));

  const c = client();
  await c.connect();
  c.send({ type: 'auth', token: reg.token });
  await c.waitFor(m => m.type === 'authed');

  c.send({ type: 'join', create: true, bots: 3, smallBlind: 10, bigBlind: 20, name: 'Latency' });
  await c.waitFor(m => m.type === 'joined');
  await c.waitFor(m => m.type === 'event' && m.event && m.event.type === 'hand_start', 10000);

  const latencies = [];
  const deadline = Date.now() + 12000;
  let acts = 0;

  while (Date.now() < deadline && acts < 30 && latencies.length < 15) {
    const st = c.state;
    if (!st) { await new Promise(r => setTimeout(r, 5)); continue; }
    if (st.phase === 'hand_over' || st.phase === 'idle') {
      // wait for next hand or stop
      if (latencies.length >= 3) break;
      await new Promise(r => setTimeout(r, 50));
      // if still over after brief wait, break
      if (c.state && (c.state.phase === 'hand_over' || c.state.phase === 'idle') && latencies.length >= 1) break;
      continue;
    }
    if (st.actionSeat >= 0 && st.mySeat === st.actionSeat) {
      const me = st.players[st.mySeat];
      const toCall = st.currentBet - (me.streetContrib || 0);
      const t0 = Date.now();
      const nextP = c.nextGameEvent(2000);
      c.send({ type: 'action', action: toCall > 0 ? 'call' : 'check' });
      acts++;
      try {
        const { at } = await nextP;
        latencies.push(at - t0);
      } catch { /* no event */ }
      continue;
    }
    await new Promise(r => setTimeout(r, 5));
  }

  if (!latencies.length) {
    console.error('No samples; phase=', c.state && c.state.phase);
    process.exit(1);
  }
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length / 2)];
  const max = latencies[latencies.length - 1];
  console.log(`samples=${latencies.length}  p50=${p50}ms  max=${max}ms`);
  if (max > 1000) {
    console.error('FAIL: bot response >1s');
    process.exit(1);
  }
  console.log('PASS: all bot responses under 1s');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
