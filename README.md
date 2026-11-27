# Dead Chips Anonymous

Ad-supported Texas Hold'em for small instances/containers. **No email, no recovery** — players pick a username and password and save them themselves. Forgetting the password means creating a new username.

## Quick start (localhost)

```bash
npm install
npm start
# open http://localhost:3000
```

Open two browser windows (or one normal + one private window) to play against yourself. Use **Create private table** + **Invite** by username, or **Quick seat** to auto-fill.

## Tests

```bash
npm test          # unit: evaluator, side pots, betting rules, chip conservation
npm run test:e2e  # integration: server + 2 WebSocket clients play a full hand
```

(E2E requires the server already running on :3000.)

## Features

- **Texas Hold'em** NLHE: blinds, betting rounds, min-raise, all-in **side pots**, showdown, split pots (odd chip after button), heads-up button=SB, 30s auto check/fold
- **Accounts**: username + scrypt-hashed password, 30-day session token in `localStorage`. No email anywhere. Bust → automatic 5,000 chip top-up
- **Tables**: 6-max, unlimited tables, random fill (Quick seat) or invite friend by username (10-min code)
- **Privacy-lite stats**: one compact row per hand you play + long-term aggregates (VPIP, PFR, aggression, fold rate) — not a full action stream
- **Ads**: placeholder banner/rectangle slots (top, bottom, side) ready to swap for a real network
- **Graphics**: pure CSS cards (no image assets)
- **Storage**: single SQLite file at `data/poker.db` (WAL mode)
- **Stack**: Node 18+, `ws` + `better-sqlite3` only

## Config

| Env var | Default | Purpose |
|--------|---------|---------|
| `PORT` | `3000` | HTTP/WS port |
| `POKER_DATA_DIR` | `server/../data` | SQLite directory |

## Architecture

```
server/
  index.js       HTTP static + REST auth + WebSocket routing
  db.js          SQLite schema, auth, chips, hand history, stats
  lobby.js       unlimited tables, matchmaking, invites
  poker/
    deck.js      crypto Fisher–Yates shuffle
    evaluator.js 7-card → best-5 hand score
    pots.js      side-pot builder
    table.js     hand state machine (blinds → streets → showdown)
public/
  index.html app.js style.css   lobby + table UI, no framework
```

## Deploy notes

- Run behind a reverse proxy that supports WebSocket upgrade (nginx `proxy_set_header Upgrade`).
- One process is enough for hundreds of casual tables; the bottleneck is usually WS fan-out, not poker math.
- Back up `data/poker.db` (+ `-wal`/`-shm`) to preserve accounts and balances.
