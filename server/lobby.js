'use strict';
const { PokerTable } = require('./poker/table');

// Manages unlimited tables + invite/random-fill matchmaking.
class Lobby {
  constructor(onTableEvent) {
    this.tables = new Map();       // id -> PokerTable
    this.userTable = new Map();    // username -> tableId
    this.onTableEvent = onTableEvent || (() => {});
    this.nextId = 1;
    this.invites = new Map();      // inviteCode -> { tableId, from, to, createdAt }
  }

  createTable(opts = {}) {
    const id = String(this.nextId++);
    const table = new PokerTable({
      id,
      name: opts.name || `Table #${id}`,
      smallBlind: opts.smallBlind || 10,
      bigBlind: opts.bigBlind || 20,
      maxPlayers: opts.maxPlayers || 6,
      onEvent: (ev) => this.onTableEvent(id, ev),
    });
    this.tables.set(id, table);
    return table;
  }

  getTable(id) {
    return this.tables.get(id) || null;
  }

  tableFor(username) {
    const id = this.userTable.get(username);
    return id ? this.tables.get(id) || null : null;
  }

  listTables() {
    const out = [];
    for (const t of this.tables.values()) {
      out.push({
        id: t.id,
        name: t.name,
        players: t.connectedCount(),
        humans: t.humanCount(),
        bots: t.botCount(),
        maxPlayers: t.maxPlayers,
        smallBlind: t.smallBlind,
        bigBlind: t.bigBlind,
        inHand: t.phase !== 'idle' && t.phase !== 'hand_over',
        phase: t.phase,
      });
    }
    return out;
  }

  // Join: existing table by id, auto-match, create, or create with bots.
  join(username, { tableId, create, smallBlind, bigBlind, name, bots } = {}) {
    // leave current first
    if (this.userTable.has(username)) this.leave(username);

    let table = null;
    if (tableId) {
      table = this.tables.get(String(tableId));
      if (!table) return { ok: false, error: 'Table not found' };
    } else if (create) {
      table = this.createTable({ name, smallBlind, bigBlind });
      if (bots && bots > 0) {
        // sit human first so seat 0 is usually them, then fill bots
        // (we sit after create below — fill after sit)
      }
    } else {
      // random fill: find a table with a free seat and matching stakes (default 10/20)
      const sb = smallBlind || 10;
      const bb = bigBlind || 20;
      for (const t of this.tables.values()) {
        if (t.smallBlind === sb && t.bigBlind === bb && !t.isFull() && t.findSeat(username) < 0) {
          // prefer tables with humans, not pure-bot tables
          if (t.humanCount() >= 1 || t.botCount() === 0) {
            table = t;
            break;
          }
        }
      }
      if (!table) table = this.createTable({ smallBlind: sb, bigBlind: bb });
    }

    const chips = this.chipsForJoin(username);
    const res = table.sit(username, chips);
    if (!res.ok) return res;
    this.userTable.set(username, table.id);

    // add bots if requested (or solo table that's empty of bots)
    if (bots && bots > 0) {
      table.fillBots(bots);
    }

    return { ok: true, tableId: table.id, seat: res.seat };
  }

  // injected by server: how many chips player brings to table
  chipsForJoin(username) {
    return this._bringIn ? this._bringIn(username) : (this.DEFAULT_BUY_IN || 10000);
  }

  leave(username) {
    const id = this.userTable.get(username);
    if (!id) return { ok: false, error: 'Not in a table' };
    const table = this.tables.get(id);
    this.userTable.delete(username);
    if (table) {
      const r = table.leave(username);
      const inLiveHand = table.phase !== 'idle' && table.phase !== 'hand_over' && table.phase !== 'showdown';
      if (table.humanCount() === 0) {
        if (inLiveHand && r && r.deferred) {
          // wait for hand to finish — finishHand clears bots + emits empty
          table._emptySince = Date.now();
        } else {
          for (let i = 0; i < table.seats.length; i++) {
            if (table.seats[i] && table.seats[i].isBot) table.seats[i] = null;
          }
          this.tables.delete(id);
          for (const [u, t] of this.userTable) if (t === id) this.userTable.delete(u);
        }
      } else if (table.occupiedSeats().length === 0 && table.phase === 'idle') {
        this.tables.delete(id);
      } else if (table.occupiedSeats().length === 0) {
        table._emptySince = Date.now();
      }
    }
    return { ok: true };
  }

  // invite friend by username → returns invite code
  invite(from, to, tableId) {
    const id = tableId || this.userTable.get(from);
    if (!id || !this.tables.has(id)) return { ok: false, error: 'You are not at a table' };
    if (from === to) return { ok: false, error: 'Cannot invite yourself' };
    const code = Math.random().toString(36).slice(2, 10);
    this.invites.set(code, { tableId: id, from, to, createdAt: Date.now() });
    // prune old invites
    for (const [k, v] of this.invites) {
      if (Date.now() - v.createdAt > 10 * 60 * 1000) this.invites.delete(k);
    }
    return { ok: true, code, tableId: id };
  }

  // check if username has a pending invite
  pendingInvite(username) {
    for (const [code, inv] of this.invites) {
      if (inv.to === username && Date.now() - inv.createdAt < 10 * 60 * 1000) {
        return { code, from: inv.from, tableId: inv.tableId };
      }
    }
    return null;
  }

  acceptInvite(username, code) {
    const inv = this.invites.get(code);
    if (!inv) return { ok: false, error: 'Invite expired or not found' };
    if (inv.to !== username) return { ok: false, error: 'Invite is not for you' };
    if (Date.now() - inv.createdAt > 10 * 60 * 1000) {
      this.invites.delete(code);
      return { ok: false, error: 'Invite expired' };
    }
    this.invites.delete(code);
    return this.join(username, { tableId: inv.tableId });
  }

  // called when a hand completes — prune empty tables, persist is server's job
  onHandComplete(tableId) {
    const table = this.tables.get(tableId);
    if (!table) return;
    if (table.occupiedSeats().length === 0) {
      this.tables.delete(tableId);
      for (const [u, t] of this.userTable) if (t === tableId) this.userTable.delete(u);
    }
  }

  disconnect(username) {
    const table = this.tableFor(username);
    if (table) table.setConnected(username, false);
  }

  reconnect(username, tableId) {
    const table = this.tables.get(String(tableId));
    if (!table) return { ok: false, error: 'Table not found' };
    const seat = table.findSeat(username);
    if (seat < 0) return { ok: false, error: 'Not at this table' };
    // if they were marked as userTable elsewhere, fix
    this.userTable.set(username, table.id);
    table.setConnected(username, true);
    return { ok: true, tableId: table.id, seat };
  }
}

module.exports = { Lobby };
